import { env } from 'cloudflare:workers';
import {
	createExecutionContext,
	createMessageBatch,
	getQueueResult,
} from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getConfig } from '../src/config';
import type { DeliveryJob } from '../src/domain/delivery';
import type { CanonicalItem } from '../src/domain/ingestion';
import { DeliveryRepository } from '../src/persistence/delivery-repository';
import worker from '../src/worker';
import { resetDatabase, seedDefaultTopology, seedDestination } from './d1-fixtures';

const ITEM: CanonicalItem = {
	externalId: 'queue-item',
	title: 'Queue item',
	description: 'Queue description',
	link: 'https://example.com/queue-item',
	author: null,
	imageUrl: null,
	publishedAt: 1_700_000_000,
};

describe('delivery queue consumer', () => {
	const repository = new DeliveryRepository(env.DB);

	beforeEach(async () => {
		await resetDatabase(env.DB);
		await seedDefaultTopology(env.DB, getConfig(env), 1_700_000_000);
	});

	it('marks a successful Telegram delivery sent and explicitly acks', async () => {
		const deliveryId = await seedDelivery(repository);
		vi.mocked(globalThis.fetch).mockResolvedValue(Response.json({
			ok: true,
			result: { message_id: 123 },
		}));

		const { result } = await dispatch(deliveryId);
		const row = await env.DB.prepare(`
			SELECT state AS status, provider_message_id
			FROM message_deliveries
			WHERE id = ?
		`).bind(deliveryId).first<{ status: string; provider_message_id: string | null }>();

		expect(result.explicitAcks).toEqual(['queue-message-1']);
		expect(result.retryMessages).toEqual([]);
		expect(row).toEqual({ status: 'sent', provider_message_id: '123' });
	});

	it('pins the Telegram link preview to the original article URL', async () => {
		const deliveryId = await seedDelivery(repository, {
			...ITEM,
			externalId: 'article-with-related-link',
			description: '正文内的相关链接：https://wrong.example/related',
			link: 'https://www.ithome.com/0/999/001.htm',
		});
		vi.mocked(globalThis.fetch).mockResolvedValue(Response.json({
			ok: true,
			result: { message_id: 124 },
		}));

		await dispatch(deliveryId);

		const [, init] = vi.mocked(globalThis.fetch).mock.calls[0];
		expect(JSON.parse(String(init?.body))).toMatchObject({
			chat_id: 'test-it-home-chat',
			link_preview_options: {
				url: 'https://www.ithome.com/0/999/001.htm',
			},
		});
	});

	it('uses Telegram retry_after for a delayed queue retry', async () => {
		const deliveryId = await seedDelivery(repository);
		vi.mocked(globalThis.fetch).mockResolvedValue(Response.json({
			ok: false,
			error_code: 429,
			description: 'Too Many Requests',
			parameters: { retry_after: 7 },
		}, { status: 429 }));

		const { result, retry } = await dispatch(deliveryId);

		expect(result.explicitAcks).toEqual([]);
		expect(result.retryMessages).toEqual([{ msgId: 'queue-message-1' }]);
		expect(retry).toHaveBeenCalledWith({ delaySeconds: 7 });
		await expect(repository.getState(deliveryId)).resolves.toMatchObject({ status: 'queued' });

		// At-least-once delivery may surface a duplicate job before the delayed
		// retry. available_at must prevent it from bypassing Telegram backoff.
		await dispatch(deliveryId);
		expect(globalThis.fetch).toHaveBeenCalledTimes(1);
	});

	it('records a permanent Telegram error as dead and acks the poison message', async () => {
		const deliveryId = await seedDelivery(repository);
		vi.mocked(globalThis.fetch).mockResolvedValue(Response.json({
			ok: false,
			error_code: 400,
			description: 'Bad Request',
		}, { status: 400 }));

		const { result } = await dispatch(deliveryId);

		expect(result.explicitAcks).toEqual(['queue-message-1']);
		await expect(repository.getState(deliveryId)).resolves.toMatchObject({ status: 'dead' });
	});

	it('marks an unknown destination dead without calling Telegram', async () => {
		await seedDestination(env.DB, 'telegram:MISSING', 1_700_000_000);
		await repository.upsertItems('rss:unknown', 'telegram:MISSING', [{
			...ITEM,
			externalId: 'unknown-destination-item',
		}]);
		const [deliveryId] = await repository.claimDispatchable();

		const { result } = await dispatch(deliveryId);

		expect(result.explicitAcks).toEqual(['queue-message-1']);
		expect(globalThis.fetch).not.toHaveBeenCalled();
		const row = await env.DB.prepare(`
			SELECT state AS status, last_error_code
			FROM message_deliveries
			WHERE id = ?
		`).bind(deliveryId).first<{
			last_error_code: string | null;
			status: string;
		}>();
		expect(row).toEqual({ status: 'dead', last_error_code: 'UNKNOWN_DESTINATION' });
	});

	it('acks a duplicate queue message without sending Telegram twice', async () => {
		const deliveryId = await seedDelivery(repository);
		const lease = await repository.acquireLease(deliveryId, 'pre-sent-lease');
		expect(lease).not.toBeNull();
		await repository.markSent(deliveryId, 'pre-sent-lease', '456');

		const { result } = await dispatch(deliveryId);

		expect(result.explicitAcks).toEqual(['queue-message-1']);
		expect(globalThis.fetch).not.toHaveBeenCalled();
	});

	it('recovers a non-exhausted native dead-letter message for redispatch', async () => {
		const deliveryId = await seedDelivery(repository);

		const { result } = await dispatch(deliveryId, 'telegram-delivery-dlq');

		expect(result.explicitAcks).toEqual(['queue-message-1']);
		await expect(repository.getState(deliveryId)).resolves.toMatchObject({ status: 'retry' });
		expect(globalThis.fetch).not.toHaveBeenCalled();
	});

	it('marks an application-exhausted dead-letter delivery dead', async () => {
		const deliveryId = await seedDelivery(repository);
		await env.DB.prepare(`
			UPDATE message_deliveries
			SET attempt_count = 5
			WHERE id = ?
		`).bind(deliveryId).run();

		const { result } = await dispatch(deliveryId, 'telegram-delivery-dlq');

		expect(result.explicitAcks).toEqual(['queue-message-1']);
		await expect(repository.getState(deliveryId)).resolves.toMatchObject({ status: 'dead' });
		expect(globalThis.fetch).not.toHaveBeenCalled();
	});

	it('does not let a stale dead-letter copy clear an active delivery lease', async () => {
		const deliveryId = await seedDelivery(repository);
		const lease = await repository.acquireLease(deliveryId, 'active-lease');
		expect(lease).not.toBeNull();

		const { result, retry } = await dispatch(deliveryId, 'telegram-delivery-dlq');

		expect(result.explicitAcks).toEqual([]);
		expect(result.retryMessages).toEqual([{ msgId: 'queue-message-1' }]);
		expect(retry).toHaveBeenCalledWith({ delaySeconds: expect.any(Number) });
		await expect(repository.getState(deliveryId)).resolves.toMatchObject({
			status: 'sending',
			leaseExpiresAt: expect.any(Number),
		});
		expect(globalThis.fetch).not.toHaveBeenCalled();
	});

	it('delivers through the configured producer-to-consumer binding', async () => {
		const deliveryId = await seedDelivery(repository);
		// The native queue consumer runs in a distinct request context. Construct
		// the response when fetch is invoked so its body stream belongs to that
		// consumer context rather than to this test's context.
		vi.mocked(globalThis.fetch).mockImplementation(async () => Response.json({
			ok: true,
			result: { message_id: 789 },
		}));

		await env.TELEGRAM_DELIVERY_QUEUE.send({ version: 1, deliveryId });

		await vi.waitFor(async () => {
			await expect(repository.getState(deliveryId)).resolves.toMatchObject({ status: 'sent' });
		}, { timeout: 2_000, interval: 20 });
		expect(globalThis.fetch).toHaveBeenCalledTimes(1);
	});

	it('delivers to a D1-configured destination with messageThreadId and runs distinct chats concurrently', async () => {
		await env.DB.prepare(`
			INSERT INTO destinations (
				destination_key, provider_key, adapter_key, status,
				config_json, created_at, updated_at
			) VALUES ('telegram:ai-topic', 'telegram', 'telegram.bot', 'active', ?, 1700000000, 1700000000)
		`).bind(JSON.stringify({
			chatId: '-100777888',
			messageThreadId: 42,
			messageFormat: 'twitter',
		})).run();
		await repository.upsertItems('rss:it-home', 'telegram:IT_HOME', [
			{ ...ITEM, externalId: 'slow-chat-item' },
		]);
		await repository.upsertItems('twitter:status', 'telegram:ai-topic', [
			{ ...ITEM, externalId: 'fast-topic-item', author: '@OpenAI' },
		]);
		const [slowId, fastId] = await repository.claimDispatchable();

		const callOrder: string[] = [];
		let releaseSlow!: () => void;
		const slowGate = new Promise<void>((resolve) => {
			releaseSlow = resolve;
		});
		vi.mocked(globalThis.fetch).mockImplementation(async (_input, init) => {
			const payload = JSON.parse(String(init?.body)) as { chat_id: string; message_thread_id?: number };
			callOrder.push(`start:${payload.chat_id}:${payload.message_thread_id ?? 'none'}`);
			if (payload.chat_id === 'test-it-home-chat') {
				await slowGate;
			} else {
				releaseSlow();
			}
			callOrder.push(`done:${payload.chat_id}`);
			return Response.json({ ok: true, result: { message_id: 321 } });
		});

		const batch = createMessageBatch<DeliveryJob>('telegram-delivery', [
			{
				id: 'msg-slow',
				timestamp: new Date('2026-07-10T00:00:00Z'),
				attempts: 1,
				body: { version: 1, deliveryId: slowId },
			},
			{
				id: 'msg-fast',
				timestamp: new Date('2026-07-10T00:00:00Z'),
				attempts: 1,
				body: { version: 1, deliveryId: fastId },
			},
		]);
		const ctx = createExecutionContext();
		await worker.queue(batch, env);
		const result = await getQueueResult(batch, ctx);

		expect(result.explicitAcks.sort()).toEqual(['msg-fast', 'msg-slow']);
		// Fast chat finished and released slowGate without being head-of-line blocked by slow chat.
		expect(callOrder[0]).toBe('start:test-it-home-chat:none');
		expect(callOrder[1]).toBe('start:-100777888:42');
		expect(callOrder[2]).toBe('done:-100777888');
		expect(callOrder[3]).toBe('done:test-it-home-chat');
	});
});

async function seedDelivery(
	repository: DeliveryRepository,
	item: CanonicalItem = ITEM,
): Promise<number> {
	await repository.upsertItems('rss:it-home', 'telegram:IT_HOME', [item]);
	const [deliveryId] = await repository.claimDispatchable();
	return deliveryId;
}

async function dispatch(deliveryId: number, queueName = 'telegram-delivery') {
	const batch = createMessageBatch<DeliveryJob>(queueName, [
		{
			id: 'queue-message-1',
			timestamp: new Date('2026-07-10T00:00:00Z'),
			attempts: 1,
			body: { version: 1, deliveryId },
		},
	]);
	const ctx = createExecutionContext();
	const retry = vi.spyOn(batch.messages[0], 'retry');

	await worker.queue(batch, env);
	return {
		result: await getQueueResult(batch, ctx),
		retry,
	};
}
