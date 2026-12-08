import { normalizeDestinationKey, resolveDestinationConfig, type AppConfig, type DeliveryDestinationConfig } from '../config';
import type { DeliveryJob, DeliveryLease } from '../domain/delivery';
import { DeliveryRepository } from '../persistence/delivery-repository';
import { clampDelay, errorMessage, isRecord, requiredString, unixNow } from '../utils/text';
import { PermanentDeliveryError, RetryableDeliveryError, TelegramClient } from './telegram-client';
import { formatTelegramMessage } from './telegram-formatter';

const QUEUE_SEND_LIMIT = 100;
const MAX_DISPATCH_BATCHES = 5;

interface LeasedDeliveryMessage { lease: DeliveryLease; message: Message<DeliveryJob>; }

export async function sweepReadyDeliveries(env: Env, config: AppConfig, scheduledTime = Date.now()): Promise<number> {
	const scheduledAt = Math.floor(scheduledTime / 1_000);
	const recovered = await new DeliveryRepository(env.DB).recoverStaleDeliveries(scheduledAt);
	if (recovered > 0) console.info({ event: 'stale_deliveries_recovered', count: recovered, scheduledAt });
	return dispatchReadyDeliveries(env, config, scheduledAt);
}

export async function dispatchReadyDeliveries(env: Env, config: AppConfig, now?: number): Promise<number> {
	const repository = new DeliveryRepository(env.DB);
	const batchSize = Math.max(1, config.delivery.dispatchBatchSize);
	let totalDispatched = 0;

	for (let batchIndex = 0; batchIndex < MAX_DISPATCH_BATCHES; batchIndex += 1) {
		const claimed = await repository.claimDispatchable(now, batchSize);
		if (claimed.length === 0) break;
		let offset = 0;
		try {
			while (offset < claimed.length) {
				const chunk = claimed.slice(offset, offset + QUEUE_SEND_LIMIT);
				await env.TELEGRAM_DELIVERY_QUEUE.sendBatch(chunk.map((deliveryId) => ({ body: { version: 1, deliveryId } satisfies DeliveryJob })));
				offset += chunk.length;
			}
		} catch (error) {
			try {
				await repository.releaseDispatchClaims(claimed.slice(offset), now);
			} catch (releaseError) {
				console.error({ event: 'delivery_dispatch_release_failed', count: claimed.length - offset, error: errorMessage(releaseError) });
			}
			throw error;
		}
		totalDispatched += claimed.length;
		if (claimed.length < batchSize) break;
	}
	if (totalDispatched > 0) console.info({ event: 'deliveries_dispatched', count: totalDispatched });
	return totalDispatched;
}

export async function consumeDeliveryBatch(batch: MessageBatch<DeliveryJob>, env: Env, config: AppConfig): Promise<void> {
	const repository = new DeliveryRepository(env.DB);
	const telegram = new TelegramClient(requiredString(env.TELEGRAM_BOT_TOKEN, 'TELEGRAM_BOT_TOKEN', 'Missing required binding:'), config.telegram.requestTimeoutMs);
	const envRecord = env as unknown as Partial<Record<string, unknown>>;

	if (batch.messages.length <= 1) {
		for (const message of batch.messages) {
			const leased = await acquireDeliveryMessage(message, config, repository);
			if (leased) await deliverLeasedMessage(message, leased.lease, config, envRecord, repository, telegram);
		}
		return;
	}

	const acquired = await Promise.all(batch.messages.map((message) => acquireDeliveryMessage(message, config, repository)));
	const byDestination = new Map<string, LeasedDeliveryMessage[]>();
	for (const leased of acquired) {
		if (!leased) continue;
		const key = normalizeDestinationKey(leased.lease.destinationKey);
		const group = byDestination.get(key) ?? [];
		group.push(leased);
		byDestination.set(key, group);
	}
	await Promise.all([...byDestination.values()].map(async (group) => {
		for (const { lease, message } of group) await deliverLeasedMessage(message, lease, config, envRecord, repository, telegram);
	}));
}

export async function consumeDeadLetterBatch(batch: MessageBatch<DeliveryJob>, env: Env, config: AppConfig): Promise<void> {
	const repository = new DeliveryRepository(env.DB);
	for (const message of batch.messages) {
		if (!isDeliveryJob(message.body)) {
			console.error({ event: 'invalid_dead_letter_job', queueMessageId: message.id });
			message.ack();
			continue;
		}
		const now = unixNow();
		const reconciled = await repository.reconcileDeadLetter(message.body.deliveryId, config.delivery.maxAttempts, now);
		if (!reconciled) {
			const state = await repository.getState(message.body.deliveryId);
			if (state?.status === 'sending' && state.leaseExpiresAt && state.leaseExpiresAt > now) {
				const delaySeconds = clampDelay(state.leaseExpiresAt - now);
				console.warn({ event: 'dead_letter_waiting_for_active_lease', deliveryId: message.body.deliveryId, queueMessageId: message.id, delaySeconds });
				message.retry({ delaySeconds });
				continue;
			}
			message.ack();
			continue;
		}
		console.error({ event: 'delivery_reconciled_from_dlq', deliveryId: message.body.deliveryId, queueMessageId: message.id, outcome: reconciled });
		message.ack();
	}
}

async function acquireDeliveryMessage(message: Message<DeliveryJob>, config: AppConfig, repository: DeliveryRepository): Promise<LeasedDeliveryMessage | null> {
	if (!isDeliveryJob(message.body)) {
		console.error({ event: 'invalid_delivery_job', queueMessageId: message.id });
		message.ack();
		return null;
	}
	const now = unixNow();
	const lease = await repository.acquireLease(message.body.deliveryId, crypto.randomUUID(), now, config.delivery.leaseSeconds, config.delivery.maxAttempts);
	if (!lease) { await handleUnavailableDelivery(message, config, repository, now); return null; }
	return { lease, message };
}

async function deliverLeasedMessage(
	message: Message<DeliveryJob>, lease: DeliveryLease, config: AppConfig,
	env: Partial<Record<string, unknown>>, repository: DeliveryRepository, telegram: TelegramClient,
): Promise<void> {
	try {
		const result = await deliver(lease, config, env, telegram);
		if (!await repository.markSent(lease.deliveryId, lease.leaseToken, result.messageId)) {
			throw new RetryableDeliveryError('Lost the delivery lease before marking sent', 'LEASE_LOST');
		}
		message.ack();
	} catch (error) {
		await handleDeliveryFailure(message, config, repository, lease, error);
	}
}

async function deliver(lease: DeliveryLease, config: AppConfig, env: Partial<Record<string, unknown>>, telegram: TelegramClient): Promise<{ messageId: string | null }> {
	let destination: DeliveryDestinationConfig | null;
	try {
		destination = resolveDestinationConfig(config, env, { destinationKey: lease.destinationKey, configJson: lease.destinationConfigJson, secretRef: lease.destinationSecretRef });
	} catch (error) {
		throw new PermanentDeliveryError(errorMessage(error), 'INVALID_DESTINATION_CONFIG');
	}
	if (!destination) throw new PermanentDeliveryError(`Unknown destination: ${lease.destinationKey}`, 'UNKNOWN_DESTINATION');
	const message = formatTelegramMessage(lease, destination);
	if (!message) throw new PermanentDeliveryError('Telegram message is empty', 'EMPTY_MESSAGE');
	const threadId = destination.messageThreadId ?? null;
	if (lease.imageUrl) {
		try {
			return await telegram.sendPhoto(destination.chatId, lease.imageUrl, message, destination.parseMode, threadId);
		} catch (error) {
			if (!(error instanceof PermanentDeliveryError)) throw error;
			console.warn({ event: 'telegram_photo_fallback', deliveryId: lease.deliveryId, error: error.message });
		}
	}
	return telegram.sendMessage(destination.chatId, message, destination.parseMode, lease.link, threadId);
}

async function handleUnavailableDelivery(message: Message<DeliveryJob>, config: AppConfig, repository: DeliveryRepository, now: number): Promise<void> {
	const state = await repository.getState(message.body.deliveryId);
	if (!state || ['blocked', 'dead', 'sent'].includes(state.status)) { message.ack(); return; }
	const notBefore = Math.max(state.availableAt, state.leaseExpiresAt ?? 0);
	if (notBefore > now) { message.retry({ delaySeconds: clampDelay(notBefore - now) }); return; }
	if (state.attemptCount >= config.delivery.maxAttempts) {
		const marked = await repository.markDeadIfExhausted(message.body.deliveryId, config.delivery.maxAttempts, 'DELIVERY_ATTEMPTS_EXHAUSTED', 'Delivery attempts exhausted before a new lease could be acquired', now);
		if (marked) message.ack();
		else message.retry({ delaySeconds: 30 });
		return;
	}
	message.retry({ delaySeconds: 30 });
}

async function handleDeliveryFailure(message: Message<DeliveryJob>, config: AppConfig, repository: DeliveryRepository, lease: DeliveryLease, error: unknown): Promise<void> {
	const text = errorMessage(error);
	const errorCode = error instanceof RetryableDeliveryError || error instanceof PermanentDeliveryError ? error.code : 'UNEXPECTED_DELIVERY_ERROR';
	const exhausted = lease.attemptCount >= config.delivery.maxAttempts;
	if (error instanceof PermanentDeliveryError || exhausted) {
		if (!await repository.markDead(lease.deliveryId, lease.leaseToken, exhausted ? 'DELIVERY_ATTEMPTS_EXHAUSTED' : errorCode, text)) {
			throw new Error('Failed to mark delivery as dead');
		}
		console.error({ event: 'telegram_delivery_dead', deliveryId: lease.deliveryId, sourceKey: lease.sourceKey, externalId: lease.externalId, attempt: lease.attemptCount, errorCode, error: text });
		message.ack();
		return;
	}
	const requestedDelay = error instanceof RetryableDeliveryError ? error.retryAfterSeconds : undefined;
	const delaySeconds = clampDelay(requestedDelay ?? 30 * 2 ** Math.max(0, lease.attemptCount - 1));
	if (!await repository.releaseForQueueRetry(lease.deliveryId, lease.leaseToken, unixNow() + delaySeconds, errorCode, text)) {
		throw new Error('Failed to release delivery lease for retry');
	}
	console.error({ event: 'telegram_delivery_retry', deliveryId: lease.deliveryId, sourceKey: lease.sourceKey, externalId: lease.externalId, attempt: lease.attemptCount, delaySeconds, errorCode, error: text });
	message.retry({ delaySeconds });
}

function isDeliveryJob(v: unknown): v is DeliveryJob {
	return isRecord(v) && v.version === 1 && Number.isSafeInteger(v.deliveryId) && Number(v.deliveryId) > 0;
}
