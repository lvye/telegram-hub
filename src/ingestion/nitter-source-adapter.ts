import type { NitterUserAdapterConfig } from '../config';
import type { CanonicalItem, IngestionBatch, SourceAdapter, SourceAdapterContext, SourceDefinition } from '../domain/ingestion';
import { assertHttpUrl, tweetSnowflake } from '../utils/http-url';
import { boundedInteger, isRecord, requiredString } from '../utils/text';
import { fetchNitterRssOverTls, type NitterRssTransport } from './nitter-tls-client';
import { loadRssFeed } from './rss-source-adapter';
import {
	EMPTY_SOURCE_HTTP_CACHE_ENTRY,
	type SourceHttpCacheStore,
	type TwitterApiIoCheckpoint,
	type TwitterApiIoCheckpointProgress,
	type TwitterApiIoCheckpointStore,
} from './twitter-api-checkpoint';

export const NITTER_USER_ADAPTER_KEY = 'nitter.user-timeline';
const NITTER_USER_AGENT = 'Mozilla/5.0 (compatible; TelegramHub/1.0; +https://github.com/lvye/telegram-hub)';

export class NitterUserSourceAdapter implements SourceAdapter<NitterUserAdapterConfig> {
	readonly key = NITTER_USER_ADAPTER_KEY;
	constructor(
		private readonly checkpoints: TwitterApiIoCheckpointStore,
		private readonly transport: NitterRssTransport = fetchNitterRssOverTls,
		private readonly httpCache?: SourceHttpCacheStore,
	) {}

	decodeConfig(config: unknown): NitterUserAdapterConfig { return decodeNitterUserAdapterConfig(config); }

	async load(source: SourceDefinition<NitterUserAdapterConfig>, context: SourceAdapterContext): Promise<IngestionBatch> {
		const [checkpoint, cached] = await Promise.all([
			this.checkpoints.getOrCreate({
				identityNamespace: source.identityNamespace, checkpointKey: source.config.providerStateKey,
				fallbackInitializedAt: source.config.initializationAt, overlapSeconds: 60, bootstrapUserName: source.config.userName,
			}),
			this.httpCache ? this.httpCache.getSourceHttpCache(source.sourceId) : Promise.resolve(EMPTY_SOURCE_HTTP_CACHE_ENTRY),
		]);
		const snapshot = await loadRssFeed(
			{ url: source.config.feedUrl, parser: 'twitter', identityStrategy: 'twitter-status-url' },
			source.identityNamespace,
			context.options,
			{
				conditional: cached,
				fetchImpl: (input, init) => this.transport(input, init, context.options.feedTimeoutMs, context.options.maxFeedBytes),
				headers: { 'user-agent': NITTER_USER_AGENT },
			},
		);
		if (snapshot.notModified) return { items: [], itemLimit: context.options.maxItemsPerSource, checkpoint: null, telemetry: { provider: 'nitter' } };

		const normalized = snapshot.items.map((item) => normalizeNitterItem(item, source.config.userName));
		const progress: TwitterApiIoCheckpointProgress = { highWaterExternalId: newestHighWater(normalized, checkpoint), nextCursor: null, pendingHighWaterExternalId: null };
		const validatorsChanged = Boolean(this.httpCache) && (snapshot.validators.etag !== cached.etag || snapshot.validators.lastModified !== cached.lastModified);

		return {
			items: normalized.filter((item) => item.publishedAt !== null && item.publishedAt >= checkpoint.initializedAt && (source.config.includeReplies || !/^R to @[^:]+:/u.test(item.title ?? ''))),
			itemLimit: context.options.maxItemsPerSource,
			checkpoint: {
				commit: async (updatedAt) => {
					await this.checkpoints.commit(source.identityNamespace, source.config.providerStateKey, checkpoint, progress, updatedAt);
					if (validatorsChanged && this.httpCache) await this.httpCache.setSourceHttpCache(source.sourceId, snapshot.validators, updatedAt);
				},
			},
			telemetry: {
				provider: 'nitter',
				...(checkpoint.lastSuccessfulPollAt === null ? { initialization: { historyBoundaryAt: checkpoint.initializedAt, bootstrapHighWater: checkpoint.highWaterExternalId } } : {}),
			},
		};
	}
}

export function decodeNitterUserAdapterConfig(config: unknown): NitterUserAdapterConfig {
	if (!isRecord(config)) throw new Error('Nitter adapter config must be an object');
	const feedUrl = requiredString(config.feedUrl, 'feedUrl', 'Nitter adapter');
	assertHttpUrl(feedUrl, 'Nitter adapter feedUrl');
	const userName = requiredString(config.userName, 'userName', 'Nitter adapter').replace(/^@/u, '');
	if (!userName || userName.includes('/')) throw new Error('Nitter adapter userName must be a Twitter handle');
	if (typeof config.includeReplies !== 'boolean') throw new Error('Nitter adapter includeReplies must be boolean');
	return {
		feedUrl, userName, includeReplies: config.includeReplies,
		providerStateKey: requiredString(config.providerStateKey, 'providerStateKey', 'Nitter adapter'),
		initializationAt: boundedInteger(config.initializationAt, 'initializationAt', 0, Number.MAX_SAFE_INTEGER, 'Nitter adapter'),
	};
}

function normalizeNitterItem(item: CanonicalItem, subscribedUserName: string): CanonicalItem {
	const parsed = parseNitterStatusRef(item);
	if (!parsed) return { ...item, metadata: { ...item.metadata, provider: 'nitter' } };
	const rawLink = item.link;
	const authorHandle = parsed.handle ?? subscribedUserName;
	const link = `https://x.com/${encodeURIComponent(authorHandle)}/status/${parsed.statusId}`;
	const externalId = `twitter:${parsed.statusId}`;
	const isRetweet = authorHandle.toLowerCase() !== subscribedUserName.toLowerCase() || /^RT by @[^:]+:/u.test(item.title ?? '');
	return {
		...item, externalId, link,
		identityAliases: [...new Set([item.externalId, ...(item.identityAliases ?? []), ...(rawLink ? [rawLink] : []), link, externalId])],
		metadata: { ...item.metadata, provider: 'nitter', ...(isRetweet ? { isRetweet: true } : {}) },
	};
}

function parseNitterStatusRef(item: CanonicalItem): { handle: string | null; statusId: string } | null {
	if (item.link) {
		try {
			const pathname = new URL(item.link).pathname;
			const hm = pathname.match(/^\/([^/]+)\/status\/(\d+)/u);
			if (hm) return { handle: hm[1]!.toLowerCase() === 'i' ? null : hm[1]!, statusId: hm[2]! };
			const sm = pathname.match(/\/status\/(\d+)/u);
			if (sm) return { handle: null, statusId: sm[1]! };
		} catch { /* fall back to GUID */ }
	}
	const gm = item.externalId.match(/^(?:twitter:)?(\d+)$/u);
	return gm ? { handle: null, statusId: gm[1]! } : null;
}

function newestHighWater(items: CanonicalItem[], checkpoint: TwitterApiIoCheckpoint): string | null {
	const candidates = [checkpoint.highWaterExternalId, ...items.flatMap((i) => (i.identityAliases ?? []).filter((a) => /^twitter:\d+$/u.test(a)))].filter((v): v is string => v !== null);
	return candidates.reduce<string | null>((best, cur) => (!best || tweetSnowflake(cur) > tweetSnowflake(best) ? cur : best), null);
}
