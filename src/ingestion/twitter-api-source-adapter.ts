import type { TwitterApiIoUserAdapterConfig } from '../config';
import type { IngestionBatch, SourceAdapter, SourceAdapterContext, SourceDefinition } from '../domain/ingestion';
import { assertHttpUrl } from '../utils/http-url';
import { boundedInteger, isRecord, requiredString } from '../utils/text';
import type { TwitterApiIoCheckpointStore } from './twitter-api-checkpoint';
import { fetchTwitterApiIoBatch, nextCursorCheckpointProgress } from './twitterapi-io';

export const TWITTER_API_IO_USER_ADAPTER_KEY = 'twitterapi-io.user-timeline';
const TWITTER_API_IO_TWEET_READ_USD_MICROS = 150;

export class TwitterApiIoUserSourceAdapter implements SourceAdapter<TwitterApiIoUserAdapterConfig> {
	readonly key = TWITTER_API_IO_USER_ADAPTER_KEY;
	constructor(
		private readonly checkpoints: TwitterApiIoCheckpointStore,
		private readonly fetchBatch: typeof fetchTwitterApiIoBatch = fetchTwitterApiIoBatch,
	) {}

	decodeConfig(config: unknown): TwitterApiIoUserAdapterConfig { return decodeTwitterApiIoUserAdapterConfig(config); }

	async load(source: SourceDefinition<TwitterApiIoUserAdapterConfig>, context: SourceAdapterContext): Promise<IngestionBatch> {
		const checkpointKey = twitterApiStateKey(source.config);
		const checkpoint = await this.checkpoints.getOrCreate({
			identityNamespace: source.identityNamespace, checkpointKey,
			fallbackInitializedAt: source.config.initializationAt ?? Math.max(0, context.scheduledAt - source.pollEveryMinutes * 60),
			overlapSeconds: 60, bootstrapUserName: source.config.bootstrapUserName ?? null,
		});
		const apiBatch = await this.fetchBatch(source.config, context.options, {
			cursor: checkpoint.nextCursor, minimumPublishedAt: checkpoint.initializedAt, stopAtExternalId: checkpoint.highWaterExternalId,
		});
		const progress = nextCursorCheckpointProgress(checkpoint, apiBatch, 'TwitterAPI.io');

		return {
			items: apiBatch.items.filter((item) => item.publishedAt !== null && item.publishedAt >= checkpoint.initializedAt),
			itemLimit: context.options.maxItemsPerSource,
			checkpoint: { commit: (updatedAt) => this.checkpoints.commit(source.identityNamespace, checkpointKey, checkpoint, progress, updatedAt) },
			telemetry: {
				provider: 'twitterapi-io', paginationComplete: apiBatch.completed, paginationStopReason: apiBatch.stopReason,
				...(apiBatch.requestCount !== undefined ? {
					usage: [{ operationKey: 'tweet.timeline.read', providerKey: 'twitterapi_io', requestCount: apiBatch.requestCount, resourceCount: apiBatch.resourceCount ?? 0, billableUnitCount: apiBatch.billableUnitCount ?? 0, unitPriceUsdMicros: TWITTER_API_IO_TWEET_READ_USD_MICROS }],
				} : {}),
				...(checkpoint.lastSuccessfulPollAt === null ? { initialization: { historyBoundaryAt: checkpoint.initializedAt, bootstrapHighWater: checkpoint.highWaterExternalId } } : {}),
			},
		};
	}
}

export function decodeTwitterApiIoUserAdapterConfig(config: unknown): TwitterApiIoUserAdapterConfig {
	if (!isRecord(config)) throw new Error('TwitterAPI.io adapter config must be an object');
	const endpoint = requiredString(config.endpoint, 'endpoint', 'TwitterAPI.io adapter');
	assertHttpUrl(endpoint, 'TwitterAPI.io adapter endpoint');
	const apiKey = requiredString(config.apiKey, 'apiKey', 'TwitterAPI.io adapter');
	const userId = config.userId === null ? null : requiredString(config.userId, 'userId', 'TwitterAPI.io adapter');
	const userName = config.userName === null ? null : requiredString(config.userName, 'userName', 'TwitterAPI.io adapter');
	if (!userId && !userName) throw new Error('TwitterAPI.io adapter requires userId or userName');
	if (typeof config.includeReplies !== 'boolean') throw new Error('TwitterAPI.io adapter includeReplies must be boolean');
	return {
		endpoint, apiKey, userId, userName, includeReplies: config.includeReplies,
		maxPages: boundedInteger(config.maxPages, 'maxPages', 1, 5, 'TwitterAPI.io adapter'),
		providerStateKey: config.providerStateKey === undefined ? undefined : requiredString(config.providerStateKey, 'providerStateKey', 'TwitterAPI.io adapter'),
		initializationAt: config.initializationAt === undefined ? undefined : boundedInteger(config.initializationAt, 'initializationAt', 0, Number.MAX_SAFE_INTEGER, 'TwitterAPI.io adapter'),
		bootstrapUserName: config.bootstrapUserName === undefined ? undefined : requiredString(config.bootstrapUserName, 'bootstrapUserName', 'TwitterAPI.io adapter'),
	};
}

export function twitterApiStateKey(source: TwitterApiIoUserAdapterConfig): string {
	if (source.providerStateKey) return source.providerStateKey;
	if (source.userId) return `twitterapi-io:user-id:${source.userId}`;
	if (source.userName) return `twitterapi-io:user-name:${source.userName.toLowerCase()}`;
	throw new Error('TwitterAPI.io source requires userId or userName');
}
