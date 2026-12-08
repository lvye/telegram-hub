import type { XOfficialUserAdapterConfig } from '../config';
import {
	parseRetryAfter,
	SourceHttpError,
	type CanonicalItem,
	type IngestionBatch,
	type IngestionOptions,
	type ProviderUsage,
	type SourceAdapter,
	type SourceAdapterContext,
	type SourceDefinition,
} from '../domain/ingestion';
import { assertHttpUrl, readBodyWithLimit, safeHttpUrl } from '../utils/http-url';
import { boundedInteger, isRecord, requiredString, stringValue, tryParseJsonObject, twitterHandle } from '../utils/text';
import type { SourceProviderMetadataStore, TwitterApiIoCheckpointStore } from './twitter-api-checkpoint';
import { nextCursorCheckpointProgress } from './twitterapi-io';

export const X_OFFICIAL_USER_ADAPTER_KEY = 'x.user-timeline';
interface XOfficialPost { attachments?: unknown; created_at?: unknown; id?: unknown; note_tweet?: unknown; text?: unknown; }

interface XOfficialBatch {
	completed: boolean; items: CanonicalItem[]; newestExternalId: string | null; nextCursor: string | null;
	requestCount: number; resourceCount: number; stopReason: 'end' | 'page-budget';
}

export class XOfficialApiError extends SourceHttpError {
	constructor(message: string, status: number, retryAfterSeconds: number | null) {
		super(message, status, retryAfterSeconds);
		this.name = 'XOfficialApiError';
	}
}

export class XOfficialUserSourceAdapter implements SourceAdapter<XOfficialUserAdapterConfig> {
	readonly key = X_OFFICIAL_USER_ADAPTER_KEY;
	constructor(
		private readonly checkpoints: TwitterApiIoCheckpointStore,
		private readonly metadata: SourceProviderMetadataStore,
		private readonly resolveUserId: typeof fetchXOfficialUserId = fetchXOfficialUserId,
		private readonly fetchBatch: typeof fetchXOfficialBatch = fetchXOfficialBatch,
	) {}

	decodeConfig(config: unknown): XOfficialUserAdapterConfig { return decodeXOfficialUserAdapterConfig(config); }

	async load(source: SourceDefinition<XOfficialUserAdapterConfig>, context: SourceAdapterContext): Promise<IngestionBatch> {
		const checkpoint = await this.checkpoints.getOrCreate({
			identityNamespace: source.identityNamespace, checkpointKey: source.config.providerStateKey,
			fallbackInitializedAt: source.config.initializationAt, overlapSeconds: 60, bootstrapUserName: source.config.userName,
		});
		const metadata = checkpoint.metadata ?? await this.metadata.getMetadata(source.sourceId);
		let userId = source.config.userId ?? stringValue(metadata.xOfficialUserId);
		const usage: ProviderUsage[] = [];
		if (!userId) {
			userId = await this.resolveUserId(source.config, context.options);
			await this.metadata.mergeMetadata(source.sourceId, { xOfficialUserId: userId }, context.scheduledAt);
			usage.push({ operationKey: 'user.lookup.read', providerKey: 'x', requestCount: 1, resourceCount: 1, billableUnitCount: 1, unitPriceUsdMicros: 10_000 });
		}
		const apiBatch = await this.fetchBatch(source.config, userId, context.options, {
			cursor: checkpoint.nextCursor, minimumPublishedAt: checkpoint.initializedAt, sinceExternalId: checkpoint.highWaterExternalId,
		});
		usage.push({
			operationKey: 'post.timeline.read', providerKey: 'x', requestCount: apiBatch.requestCount,
			resourceCount: apiBatch.resourceCount, billableUnitCount: apiBatch.resourceCount, unitPriceUsdMicros: 5_000,
		});
		const progress = nextCursorCheckpointProgress(checkpoint, apiBatch, 'X timeline');

		return {
			items: apiBatch.items.filter((item) => item.publishedAt !== null && item.publishedAt >= checkpoint.initializedAt),
			itemLimit: context.options.maxItemsPerSource,
			checkpoint: { commit: (updatedAt) => this.checkpoints.commit(source.identityNamespace, source.config.providerStateKey, checkpoint, progress, updatedAt) },
			telemetry: {
				provider: 'x', paginationComplete: apiBatch.completed, paginationStopReason: apiBatch.stopReason, usage,
				...(checkpoint.lastSuccessfulPollAt === null ? { initialization: { historyBoundaryAt: checkpoint.initializedAt, userName: source.config.userName } } : {}),
			},
		};
	}
}

export function decodeXOfficialUserAdapterConfig(config: unknown): XOfficialUserAdapterConfig {
	if (!isRecord(config)) throw new Error('X official adapter config must be an object');
	const endpoint = requiredString(config.endpoint, 'endpoint', 'X official adapter');
	assertHttpUrl(endpoint, 'X official adapter endpoint', true);
	const userName = twitterHandle(config.userName, 'X official adapter');
	if (typeof config.includeReplies !== 'boolean') throw new Error('X official adapter includeReplies must be boolean');
	return {
		bearerToken: requiredString(config.bearerToken, 'bearerToken', 'X official adapter'), endpoint, includeReplies: config.includeReplies,
		initializationAt: boundedInteger(config.initializationAt, 'initializationAt', 0, Number.MAX_SAFE_INTEGER, 'X official adapter'),
		maxPages: boundedInteger(config.maxPages, 'maxPages', 1, 5, 'X official adapter'),
		providerStateKey: requiredString(config.providerStateKey, 'providerStateKey', 'X official adapter'),
		userId: stringValue(config.userId), userName,
	};
}

export async function fetchXOfficialUserId(source: XOfficialUserAdapterConfig, options: IngestionOptions): Promise<string> {
	const payload = await fetchXJson(xApiUrl(source.endpoint, `users/by/username/${encodeURIComponent(source.userName)}`), source.bearerToken, options);
	const userId = stringValue(isRecord(payload.data) ? payload.data.id : null);
	if (!userId) throw new Error(`X user lookup returned no ID for @${source.userName}`);
	return userId;
}

export async function fetchXOfficialBatch(
	source: XOfficialUserAdapterConfig, userId: string, options: IngestionOptions,
	request: { cursor: string | null; minimumPublishedAt?: number; sinceExternalId: string | null },
): Promise<XOfficialBatch> {
	const items: CanonicalItem[] = [];
	const media = new Map<string, string>();
	const sinceId = request.sinceExternalId?.match(/^twitter:(\d+)$/u)?.[1] ?? null;
	const startTime = !sinceId && (request.minimumPublishedAt ?? 0) > 0 ? new Date(request.minimumPublishedAt! * 1_000).toISOString() : null;
	let cursor = request.cursor;
	let newestExternalId: string | null = null;
	let requestCount = 0;
	let resourceCount = 0;

	for (let pageNumber = 0; pageNumber < source.maxPages; pageNumber += 1) {
		const remaining = Math.max(0, options.maxItemsPerSource - items.length);
		const url = xApiUrl(source.endpoint, `users/${encodeURIComponent(userId)}/tweets`);
		url.searchParams.set('max_results', String(Math.min(100, Math.max(5, remaining || options.maxItemsPerSource))));
		url.searchParams.set('tweet.fields', 'attachments,created_at,note_tweet');
		url.searchParams.set('expansions', 'attachments.media_keys');
		url.searchParams.set('media.fields', 'media_key,preview_image_url,type,url');
		if (!source.includeReplies) url.searchParams.set('exclude', 'replies');
		if (sinceId) url.searchParams.set('since_id', sinceId);
		else if (startTime) url.searchParams.set('start_time', startTime);
		if (cursor) url.searchParams.set('pagination_token', cursor);

		const payload = await fetchXJson(url, source.bearerToken, options);
		const posts = Array.isArray(payload.data) ? payload.data.filter(isRecord) : [];
		requestCount += 1; resourceCount += posts.length;
		for (const entry of isRecord(payload.includes) && Array.isArray(payload.includes.media) ? payload.includes.media.filter(isRecord) : []) {
			const key = stringValue(entry.media_key);
			const imageUrl = safeHttpUrl(entry.url, true) ?? safeHttpUrl(entry.preview_image_url, true);
			if (key && imageUrl) media.set(key, imageUrl);
		}
		if (pageNumber === 0 && request.cursor === null) {
			const newestId = posts.map((p) => stringValue(p.id)).find(Boolean);
			newestExternalId = newestId ? `twitter:${newestId}` : null;
		}
		items.push(...posts.flatMap((post) => normalizeXPost(post, source.userName, media)));

		const nextToken = stringValue(isRecord(payload.meta) ? payload.meta.next_token : null);
		if (!nextToken) return { completed: true, items, newestExternalId, nextCursor: null, requestCount, resourceCount, stopReason: 'end' };
		if (nextToken === cursor) throw new Error('X timeline returned a repeated pagination token');
		cursor = nextToken;
		if (items.length >= options.maxItemsPerSource) break;
	}
	return { completed: false, items, newestExternalId, nextCursor: cursor, requestCount, resourceCount, stopReason: 'page-budget' };
}

function normalizeXPost(post: XOfficialPost, userName: string, media: Map<string, string>): CanonicalItem[] {
	const id = stringValue(post.id);
	const ts = stringValue(post.created_at) ? Date.parse(stringValue(post.created_at)!) : Number.NaN;
	if (!id || !Number.isFinite(ts)) return [];
	const externalId = `twitter:${id}`;
	const link = `https://x.com/${encodeURIComponent(userName)}/status/${id}`;
	const mediaKeys = isRecord(post.attachments) ? post.attachments.media_keys : null;
	const imageUrl = Array.isArray(mediaKeys) ? mediaKeys.map((k) => (typeof k === 'string' ? media.get(k) : null)).find(Boolean) ?? null : null;
	return [{
		externalId, identityAliases: [externalId, link],
		title: stringValue(isRecord(post.note_tweet) ? post.note_tweet.text : null) ?? stringValue(post.text),
		description: null, link, author: `@${userName}`, imageUrl, publishedAt: Math.floor(ts / 1_000),
		metadata: { parser: 'twitter', provider: 'x' },
	}];
}

async function fetchXJson(url: URL, bearerToken: string, options: IngestionOptions): Promise<Record<string, unknown>> {
	const response = await fetch(url, { headers: { accept: 'application/json', authorization: `Bearer ${bearerToken}` }, signal: AbortSignal.timeout(options.feedTimeoutMs) });
	const payload = tryParseJsonObject(await readBodyWithLimit(response, options.maxFeedBytes, 'X API response'));
	if (!response.ok) throw new XOfficialApiError(`X API request failed with HTTP ${response.status}${errorSuffix(payload)}`, response.status, parseRetryAfter(response.headers.get('retry-after')));
	if (!payload) throw new Error('X API returned invalid JSON');
	if (!payload.data && Array.isArray(payload.errors) && payload.errors.length > 0) throw new Error(`X API returned an application error${errorSuffix(payload)}`);
	return payload;
}

function xApiUrl(endpoint: string, path: string): URL {
	const base = new URL(endpoint);
	if (!base.pathname.endsWith('/')) base.pathname += '/';
	return new URL(path, base);
}

function errorSuffix(v: Record<string, unknown> | null): string {
	if (!v) return '';
	const firstError = Array.isArray(v.errors) && isRecord(v.errors[0]) ? v.errors[0] : null;
	const msg = stringValue(v.detail) ?? stringValue(v.title) ?? stringValue(v.message) ?? stringValue(firstError?.detail) ?? stringValue(firstError?.title);
	return msg ? `: ${msg.slice(0, 300)}` : '';
}
