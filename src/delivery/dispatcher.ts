import type { AppConfig } from '../config';
import type { DeliveryJob } from '../domain/delivery';
import { DeliveryRepository } from '../persistence/delivery-repository';

const QUEUE_SEND_LIMIT = 100;
const MAX_DISPATCH_BATCHES = 5;

export async function sweepReadyDeliveries(
	env: Env,
	config: AppConfig,
	scheduledTime = Date.now(),
): Promise<number> {
	const scheduledAt = Math.floor(scheduledTime / 1_000);
	const repository = new DeliveryRepository(env.DB);
	const recovered = await repository.recoverStaleDeliveries(scheduledAt);
	if (recovered > 0) {
		console.info({
			event: 'stale_deliveries_recovered',
			count: recovered,
			scheduledAt,
		});
	}
	return dispatchReadyDeliveries(env, config, scheduledAt);
}

export async function dispatchReadyDeliveries(
	env: Env,
	config: AppConfig,
	now?: number,
): Promise<number> {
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
				await env.TELEGRAM_DELIVERY_QUEUE.sendBatch(chunk.map((deliveryId) => ({
					body: { version: 1, deliveryId } satisfies DeliveryJob,
				})));
				offset += chunk.length;
			}
		} catch (error) {
			try {
				await repository.releaseDispatchClaims(claimed.slice(offset), now);
			} catch (releaseError) {
				// Unreleased claims stay 'queued' until the stale-queue recovery sweep.
				console.error({
					event: 'delivery_dispatch_release_failed',
					count: claimed.length - offset,
					error: releaseError instanceof Error ? releaseError.message : String(releaseError),
				});
			}
			throw error;
		}

		totalDispatched += claimed.length;
		if (claimed.length < batchSize) break;
	}

	if (totalDispatched > 0) {
		console.info({
			event: 'deliveries_dispatched',
			count: totalDispatched,
		});
	}

	return totalDispatched;
}
