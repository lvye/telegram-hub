import type { TwitterApiIoSearchAdapterConfig } from '../config';
import type { IngestionBatch, SourceAdapter, SourceAdapterContext, SourceDefinition } from '../domain/ingestion';
import { assertHttpUrl } from '../utils/http-url';
import { boundedInteger, isRecord, requiredString, twitterHandle } from '../utils/text';
import type { TwitterApiIoCheckpointStore } from './twitter-api-checkpoint';
import { fetchTwitterApiIoSearchBatch, nextCursorCheckpointProgress } from './twitterapi-io';

export const TWITTER_API_IO_SEARCH_ADAPTER_KEY = 'twitterapi-io.search';
const TWITTER_API_IO_TWEET_READ_USD_MICROS = 150;

export class TwitterApiIoSearchSourceAdapter implements SourceAdapter<TwitterApiIoSearchAdapterConfig> {
	readonly key = TWITTER_API_IO_SEARCH_ADAPTER_KEY;
	constructor(
		private readonly checkpoints: TwitterApiIoCheckpointStore,
		private readonly fetchBatch: typeof fetchTwitterApiIoSearchBatch = fetchTwitterApiIoSearchBatch,
	) {}

	decodeConfig(config: unknown): TwitterApiIoSearchAdapterConfig { return decodeTwitterApiIoSearchAdapterConfig(config); }

	async load(source: SourceDefinition<TwitterApiIoSearchAdapterConfig>, context: SourceAdapterContext): Promise<IngestionBatch> {
		const checkpoint = await this.checkpoints.getOrCreate({
			identityNamespace: source.identityNamespace, checkpointKey: source.config.providerStateKey,
			fallbackInitializedAt: source.config.initializationAt, overlapSeconds: source.config.overlapSeconds, bootstrapUserName: null,
		});
		const windowEndMatch = checkpoint.highWaterExternalId?.match(/^twitter-search-time:(\d+)$/u)?.[1];
		const committedWindowEnd = windowEndMatch && Number.isSafeInteger(Number(windowEndMatch)) ? Number(windowEndMatch) : null;
		const minimumPublishedAt = checkpoint.nextCursor
			? checkpoint.initializedAt
			: Math.max(checkpoint.initializedAt, (committedWindowEnd ?? checkpoint.initializedAt) - source.config.overlapSeconds);

		const apiBatch = await this.fetchBatch(source.config, context.options, { cursor: checkpoint.nextCursor, minimumPublishedAt, scheduledAt: context.scheduledAt });
		const progress = nextCursorCheckpointProgress(checkpoint, apiBatch, 'TwitterAPI.io search');

		return {
			items: apiBatch.items.filter((item) => item.publishedAt !== null && item.publishedAt >= checkpoint.initializedAt),
			itemLimit: context.options.maxItemsPerSource,
			checkpoint: { commit: (updatedAt) => this.checkpoints.commit(source.identityNamespace, source.config.providerStateKey, checkpoint, progress, updatedAt) },
			telemetry: {
				provider: 'twitterapi-io', paginationComplete: apiBatch.completed, paginationStopReason: apiBatch.stopReason,
				usage: [{ operationKey: 'tweet.search.read', providerKey: 'twitterapi_io', requestCount: apiBatch.requestCount, resourceCount: apiBatch.resourceCount, billableUnitCount: apiBatch.billableUnitCount, unitPriceUsdMicros: TWITTER_API_IO_TWEET_READ_USD_MICROS }],
				...(checkpoint.lastSuccessfulPollAt === null ? { initialization: { historyBoundaryAt: checkpoint.initializedAt, handles: source.config.handles } } : {}),
			},
		};
	}
}

export function decodeTwitterApiIoSearchAdapterConfig(config: unknown): TwitterApiIoSearchAdapterConfig {
	if (!isRecord(config)) throw new Error('TwitterAPI.io search config must be an object');
	const endpoint = requiredString(config.endpoint, 'endpoint', 'TwitterAPI.io search');
	assertHttpUrl(endpoint, 'TwitterAPI.io search endpoint', true);
	const apiKey = requiredString(config.apiKey, 'apiKey', 'TwitterAPI.io search');
	if (!Array.isArray(config.handles) || config.handles.length < 1 || config.handles.length > 20) {
		throw new Error('TwitterAPI.io search handles must contain 1 to 20 accounts');
	}
	const handles = config.handles.map((v) => twitterHandle(v, 'TwitterAPI.io search', 'handle'));
	if (new Set(handles.map((h) => h.toLowerCase())).size !== handles.length) throw new Error('TwitterAPI.io search handles must be unique');
	if (typeof config.includeReplies !== 'boolean') throw new Error('TwitterAPI.io search includeReplies must be boolean');
	return {
		apiKey, endpoint, handles, includeReplies: config.includeReplies,
		initializationAt: boundedInteger(config.initializationAt, 'initializationAt', 0, Number.MAX_SAFE_INTEGER, 'TwitterAPI.io search'),
		maxPages: boundedInteger(config.maxPages, 'maxPages', 1, 5, 'TwitterAPI.io search'),
		overlapSeconds: boundedInteger(config.overlapSeconds, 'overlapSeconds', 0, 3_600, 'TwitterAPI.io search'),
		providerStateKey: requiredString(config.providerStateKey, 'providerStateKey', 'TwitterAPI.io search'),
	};
}
