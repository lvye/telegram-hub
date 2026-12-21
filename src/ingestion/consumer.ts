import { normalizeDestinationKey, type AppConfig } from '../config';
import { SourceHttpError, SourceIngestionLimitError, type IngestionJob, type SourceDefinition } from '../domain/ingestion';
import { D1SourceCheckpointStore, DeliveryRepository, type IngestionRepository } from '../persistence/delivery-repository';
import { SourceRuntimeStateRepository } from '../persistence/source-runtime-state-repository';
import { clampDelay, errorMessage, isRecord, stringValue, unixNow } from '../utils/text';
import { IngestionService } from './ingestion-service';
import { NitterUserSourceAdapter } from './nitter-source-adapter';
import { fetchNitterRssOverTls } from './nitter-tls-client';
import { RssSourceAdapter } from './rss-source-adapter';
import { SocialDataSearchSourceAdapter } from './socialdata-search-source-adapter';
import { SourceAdapterRegistry, validateSourceDefinition } from './source-adapter-registry';
import { D1SourceCatalog } from './source-catalog';
import { TwitterApiIoUserSourceAdapter } from './twitter-api-source-adapter';
import { TwitterApiIoSearchSourceAdapter } from './twitterapi-io-search-source-adapter';
import { XOfficialUserSourceAdapter } from './x-official-source-adapter';

const QUEUE_SEND_LIMIT = 100;
const MAX_DISPATCH_BATCHES = 5;

export async function dispatchDueSources(env: Env, config: AppConfig, scheduledTime = Date.now()): Promise<number> {
	const scheduledAt = Math.floor(scheduledTime / 1_000);
	const runtime = new SourceRuntimeStateRepository(env.DB);
	let totalDispatched = 0;

	for (let batchIndex = 0; batchIndex < MAX_DISPATCH_BATCHES; batchIndex += 1) {
		const claims = await runtime.claimDueSources(scheduledAt, config.ingestion.queueClaimSeconds, QUEUE_SEND_LIMIT);
		if (claims.length === 0) break;
		const jobs: IngestionJob[] = claims.map(({ sourceId, queueToken }) => ({ version: 1, sourceId, queueToken, scheduledAt }));
		try {
			await env.INGESTION_QUEUE.sendBatch(jobs.map((body) => ({ body })));
		} catch (error) {
			await Promise.allSettled(jobs.map((job) => runtime.releaseQueueClaim(job.sourceId, job.queueToken, scheduledAt)));
			throw error;
		}
		totalDispatched += jobs.length;
		if (claims.length < QUEUE_SEND_LIMIT) break;
	}
	if (totalDispatched > 0) console.info({ event: 'source_jobs_dispatched', count: totalDispatched, scheduledAt });
	return totalDispatched;
}

export async function syncSourceRuntime(env: Env, scheduledTime = Date.now()): Promise<number> {
	return new SourceRuntimeStateRepository(env.DB).syncActiveSources(Math.floor(scheduledTime / 1_000));
}

export async function recoverSourceRuntime(env: Env, config: AppConfig, scheduledTime = Date.now()): Promise<number> {
	const scheduledAt = Math.floor(scheduledTime / 1_000);
	const count = await new SourceRuntimeStateRepository(env.DB).recoverEligibleSources(scheduledAt, config.ingestion.deadRecoverySeconds, config.ingestion.blockedRecoverySeconds);
	if (count > 0) console.info({ event: 'source_runtime_recovered', count, scheduledAt });
	return count;
}

export function validateRuntimeTopology(config: AppConfig, sources: SourceDefinition[]): void {
	const destinationKeys = new Set<string>();
	for (const d of config.destinations) {
		if (!d.destinationKey.trim()) throw new Error('Destination key must not be empty');
		const key = normalizeDestinationKey(d.destinationKey);
		if (destinationKeys.has(key)) throw new Error(`Duplicate destination ${d.destinationKey}`);
		destinationKeys.add(key);
	}
	const sourceIds = new Set<string>();
	for (const source of sources) {
		validateSourceDefinition(source);
		if (sourceIds.has(source.sourceId)) throw new Error(`Duplicate source ${source.sourceId}`);
		sourceIds.add(source.sourceId);
		for (const route of source.routes ?? [{ destinationKey: source.destinationKey }]) {
			if (!route.destinationConfigured && !destinationKeys.has(normalizeDestinationKey(route.destinationKey))) {
				throw new Error(`Unknown destination ${route.destinationKey} for source ${source.sourceId}`);
			}
		}
	}
}

export function defaultSourceAdapterRegistry(repository: IngestionRepository): SourceAdapterRegistry {
	const checkpoints = new D1SourceCheckpointStore(repository);
	return new SourceAdapterRegistry()
		.register(new RssSourceAdapter(repository))
		.register(new NitterUserSourceAdapter(checkpoints, fetchNitterRssOverTls, repository))
		.register(new SocialDataSearchSourceAdapter(checkpoints))
		.register(new TwitterApiIoUserSourceAdapter(checkpoints))
		.register(new TwitterApiIoSearchSourceAdapter(checkpoints))
		.register(new XOfficialUserSourceAdapter(checkpoints, checkpoints));
}

export async function consumeIngestionBatch(batch: MessageBatch<IngestionJob>, env: Env, config: AppConfig): Promise<number> {
	const deliveryRepository = new DeliveryRepository(env.DB);
	const runtime = new SourceRuntimeStateRepository(env.DB);
	const catalog = new D1SourceCatalog(env.DB, config, env as unknown as Partial<Record<string, unknown>>);
	const service = new IngestionService(deliveryRepository, defaultSourceAdapterRegistry(deliveryRepository));
	let readyDeliveries = 0;

	for (const message of batch.messages) {
		if (!isIngestionJob(message.body)) { console.error({ event: 'invalid_ingestion_job', queueMessageId: message.id }); message.ack(); continue; }
		const job = message.body;
		const source = await catalog.get(job.sourceId);
		validateRuntimeTopology(config, source ? [source] : []);
		if (!source) {
			console.warn({ event: 'stale_ingestion_job_source_missing', sourceId: job.sourceId });
			await runtime.releaseQueueClaim(job.sourceId, job.queueToken, unixNow());
			message.ack();
			continue;
		}
		const now = unixNow();
		const leaseToken = `${job.queueToken}:${crypto.randomUUID()}`;
		if (!await runtime.acquireQueuedLease(job.sourceId, job.queueToken, leaseToken, now, config.ingestion.leaseSeconds)) {
			await handleUnavailableJob(message, runtime, job, now);
			continue;
		}
		try {
			const result = await service.ingest(source, config.ingestion, now, job.queueToken);
			const basePollSeconds = source.pollEveryMinutes * 60;
			const maxPollSeconds = (source.maxPollEveryMinutes ?? source.pollEveryMinutes) * 60;
			const hadActivity = result.discovered > 0 || result.routedExisting > 0 || result.paginationComplete === false;
			const anchorAt = job.scheduledAt > 0 && now >= job.scheduledAt && now - job.scheduledAt < basePollSeconds ? job.scheduledAt : now;
			const nextRunAt = Math.max(now, anchorAt + basePollSeconds);
			if (!await runtime.markSucceeded(job.sourceId, leaseToken, nextRunAt, now, { anchorAt, hadActivity, basePollSeconds, maxPollSeconds })) {
				throw new Error(`Lost source runtime lease for ${job.sourceId}`);
			}
			readyDeliveries += result.deliveriesCreated;
			if (result.discovered > 0) console.info({ event: 'source_job_succeeded', sourceId: job.sourceId, discovered: result.discovered, queueMessageId: message.id });
			message.ack();
		} catch (error) {
			await handleIngestionFailure(message, runtime, job, leaseToken, error, now, config.ingestion.queueClaimSeconds);
		}
	}
	return readyDeliveries;
}

export async function consumeIngestionDeadLetterBatch(batch: MessageBatch<IngestionJob>, env: Env): Promise<void> {
	const runtime = new SourceRuntimeStateRepository(env.DB);
	for (const message of batch.messages) {
		if (!isIngestionJob(message.body)) { console.error({ event: 'invalid_ingestion_dead_letter_job', queueMessageId: message.id }); message.ack(); continue; }
		const now = unixNow();
		if (!await runtime.reconcileDeadLetter(message.body.sourceId, message.body.queueToken, now)) {
			const state = await runtime.get(message.body.sourceId);
			if (state?.status === 'running' && state.leaseExpiresAt && state.leaseExpiresAt > now) {
				message.retry({ delaySeconds: clampDelay(state.leaseExpiresAt - now) });
				continue;
			}
			message.ack();
			continue;
		}
		console.error({ event: 'source_reconciled_from_dlq', sourceId: message.body.sourceId, queueMessageId: message.id });
		message.ack();
	}
}

async function handleUnavailableJob(message: Message<IngestionJob>, runtime: SourceRuntimeStateRepository, job: IngestionJob, now: number): Promise<void> {
	const state = await runtime.get(job.sourceId);
	if (state?.status === 'queued' && state.queueToken === job.queueToken && state.nextPollAt > now) {
		message.retry({ delaySeconds: clampDelay(state.nextPollAt - now) });
		return;
	}
	if (state?.status === 'running' && state.leaseExpiresAt && state.leaseExpiresAt > now) {
		message.retry({ delaySeconds: clampDelay(state.leaseExpiresAt - now) });
		return;
	}
	message.ack();
}

async function handleIngestionFailure(
	message: Message<IngestionJob>, runtime: SourceRuntimeStateRepository, job: IngestionJob,
	leaseToken: string, error: unknown, now: number, claimSeconds: number,
): Promise<void> {
	const details = ingestionErrorDetails(error);
	if (details.permanent) {
		if (!await runtime.markBlocked(job.sourceId, leaseToken, details.code, details.message, now)) throw new Error(`Failed to mark source ${job.sourceId} blocked`);
		console.error({ event: 'source_job_blocked', sourceId: job.sourceId, errorCode: details.code, error: details.message });
		message.ack();
		return;
	}
	const delaySeconds = ingestionRetryDelaySeconds(message.attempts, details.retryAfterSeconds);
	const retryAt = now + delaySeconds;
	if (!await runtime.scheduleQueueRetry(job.sourceId, leaseToken, job.queueToken, retryAt, retryAt + claimSeconds, details.code, details.message, now)) {
		throw new Error(`Failed to schedule source retry for ${job.sourceId}`);
	}
	console.error({ event: 'source_job_retry', sourceId: job.sourceId, attempt: message.attempts, delaySeconds, errorCode: details.code, error: details.message });
	message.retry({ delaySeconds });
}

export function ingestionRetryDelaySeconds(attempt: number, retryAfterSeconds: number | null, random = Math.random): number {
	const exponential = Math.min(3_600, 30 * 2 ** Math.max(0, attempt - 1));
	return clampDelay(Math.max(retryAfterSeconds ?? 0, exponential + exponential * 0.25 * random()));
}

function ingestionErrorDetails(error: unknown): { code: string; message: string; permanent: boolean; retryAfterSeconds: number | null } {
	const message = errorMessage(error);
	if (error instanceof SourceIngestionLimitError) return { code: error.code, message, permanent: true, retryAfterSeconds: null };
	if (!(error instanceof SourceHttpError)) return { code: 'UNEXPECTED_INGESTION_ERROR', message, permanent: false, retryAfterSeconds: null };
	const permanent = error.status >= 400 && error.status < 500 && ![408, 425, 429].includes(error.status);
	return { code: `SOURCE_HTTP_${error.status}`, message, permanent, retryAfterSeconds: error.retryAfterSeconds };
}

function isIngestionJob(v: unknown): v is IngestionJob {
	return isRecord(v) && v.version === 1 && Boolean(stringValue(v.sourceId)) && Boolean(stringValue(v.queueToken))
		&& Number.isSafeInteger(v.scheduledAt) && Number(v.scheduledAt) >= 0;
}
