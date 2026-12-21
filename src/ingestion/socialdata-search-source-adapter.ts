import type { SocialDataSearchAdapterConfig } from '../config';
import {
	parseRetryAfter,
	SourceHttpError,
	type CanonicalItem,
	type IngestionBatch,
	type IngestionOptions,
	type SourceAdapter,
	type SourceAdapterContext,
	type SourceDefinition,
} from '../domain/ingestion';
import { assertHttpUrl, readBodyWithLimit, safeHttpUrl } from '../utils/http-url';
import { boundedInteger, isRecord, requiredString, stringValue, tryParseJsonObject, twitterHandle } from '../utils/text';
import type { TwitterApiIoCheckpointStore } from './twitter-api-checkpoint';
import { nextCursorCheckpointProgress, withoutMediaShortUrls } from './twitterapi-io';

export const SOCIALDATA_SEARCH_ADAPTER_KEY = 'socialdata.search';
const SOCIALDATA_TWEET_READ_USD_MICROS = 200;

interface SocialDataUser {
	id_str?: unknown;
	name?: unknown;
	screen_name?: unknown;
}

export interface SocialDataTweet {
	created_at?: unknown;
	entities?: unknown;
	extended_entities?: unknown;
	full_text?: unknown;
	id?: unknown;
	id_str?: unknown;
	in_reply_to_screen_name?: unknown;
	in_reply_to_status_id_str?: unknown;
	in_reply_to_user_id_str?: unknown;
	retweeted_status?: unknown;
	text?: unknown;
	truncated?: unknown;
	tweet_created_at?: unknown;
	user?: SocialDataUser | null;
}

interface SocialDataPage {
	nextCursor: string | null;
	tweets: SocialDataTweet[];
}

export interface SocialDataSearchRequest {
	cursor: string | null;
	minimumPublishedAt: number;
	scheduledAt: number;
}

export interface SocialDataSearchBatch {
	billableUnitCount: number;
	completed: boolean;
	items: CanonicalItem[];
	newestExternalId: string | null;
	nextCursor: string | null;
	requestCount: number;
	resourceCount: number;
	stopReason: 'end' | 'page-budget';
}

export class SocialDataApiError extends SourceHttpError {
	constructor(message: string, status: number, retryAfterSeconds: number | null) {
		super(message, status, retryAfterSeconds);
		this.name = 'SocialDataApiError';
	}
}

export class SocialDataSearchSourceAdapter implements SourceAdapter<SocialDataSearchAdapterConfig> {
	readonly key = SOCIALDATA_SEARCH_ADAPTER_KEY;
	constructor(
		private readonly checkpoints: TwitterApiIoCheckpointStore,
		private readonly fetchBatch: typeof fetchSocialDataSearchBatch = fetchSocialDataSearchBatch,
	) {}

	decodeConfig(config: unknown): SocialDataSearchAdapterConfig { return decodeSocialDataSearchAdapterConfig(config); }

	async load(source: SourceDefinition<SocialDataSearchAdapterConfig>, context: SourceAdapterContext): Promise<IngestionBatch> {
		const checkpoint = await this.checkpoints.getOrCreate({
			identityNamespace: source.identityNamespace, checkpointKey: source.config.providerStateKey,
			fallbackInitializedAt: source.config.initializationAt, overlapSeconds: source.config.overlapSeconds, bootstrapUserName: null,
		});
		const windowEndMatch = checkpoint.highWaterExternalId?.match(/^twitter-search-time:(\d+)$/u)?.[1];
		const committedWindowEnd = windowEndMatch && Number.isSafeInteger(Number(windowEndMatch)) ? Number(windowEndMatch) : null;
		const minimumPublishedAt = checkpoint.nextCursor
			? checkpoint.initializedAt
			: Math.max(checkpoint.initializedAt, (committedWindowEnd ?? checkpoint.initializedAt) - source.config.overlapSeconds);

		const apiBatch = await this.fetchBatch(source.config, context.options, {
			cursor: checkpoint.nextCursor, minimumPublishedAt, scheduledAt: context.scheduledAt,
		});
		const progress = nextCursorCheckpointProgress(checkpoint, apiBatch, 'SocialData search');

		return {
			items: apiBatch.items.filter((item) => item.publishedAt !== null && item.publishedAt >= checkpoint.initializedAt),
			itemLimit: context.options.maxItemsPerSource,
			checkpoint: { commit: (updatedAt) => this.checkpoints.commit(source.identityNamespace, source.config.providerStateKey, checkpoint, progress, updatedAt) },
			telemetry: {
				provider: 'socialdata', paginationComplete: apiBatch.completed, paginationStopReason: apiBatch.stopReason,
				usage: [{
					operationKey: 'tweet.search.read', providerKey: 'socialdata',
					requestCount: apiBatch.requestCount, resourceCount: apiBatch.resourceCount,
					billableUnitCount: apiBatch.billableUnitCount, unitPriceUsdMicros: SOCIALDATA_TWEET_READ_USD_MICROS,
				}],
				...(checkpoint.lastSuccessfulPollAt === null ? { initialization: { historyBoundaryAt: checkpoint.initializedAt, handles: source.config.handles } } : {}),
			},
		};
	}
}

export function decodeSocialDataSearchAdapterConfig(config: unknown): SocialDataSearchAdapterConfig {
	if (!isRecord(config)) throw new Error('SocialData search config must be an object');
	const endpoint = requiredString(config.endpoint, 'endpoint', 'SocialData search');
	assertHttpUrl(endpoint, 'SocialData search endpoint', true);
	const apiKey = requiredString(config.apiKey, 'apiKey', 'SocialData search');
	if (!Array.isArray(config.handles) || config.handles.length < 1 || config.handles.length > 20) {
		throw new Error('SocialData search handles must contain 1 to 20 accounts');
	}
	const handles = config.handles.map((v) => twitterHandle(v, 'SocialData search', 'handle'));
	if (new Set(handles.map((h) => h.toLowerCase())).size !== handles.length) throw new Error('SocialData search handles must be unique');
	if (typeof config.includeReplies !== 'boolean') throw new Error('SocialData search includeReplies must be boolean');
	return {
		apiKey, endpoint, handles, includeReplies: config.includeReplies,
		initializationAt: boundedInteger(config.initializationAt, 'initializationAt', 0, Number.MAX_SAFE_INTEGER, 'SocialData search'),
		maxPages: boundedInteger(config.maxPages, 'maxPages', 1, 5, 'SocialData search'),
		overlapSeconds: boundedInteger(config.overlapSeconds, 'overlapSeconds', 0, 3_600, 'SocialData search'),
		providerStateKey: requiredString(config.providerStateKey, 'providerStateKey', 'SocialData search'),
	};
}

export async function fetchSocialDataSearchBatch(
	source: SocialDataSearchAdapterConfig, options: IngestionOptions, request: SocialDataSearchRequest,
): Promise<SocialDataSearchBatch> {
	const cont = decodeSearchCursor(request.cursor);
	const startAt = cont?.startAt ?? request.minimumPublishedAt;
	const endAt = cont?.endAt ?? Math.max(startAt + 1, request.scheduledAt);
	const newestExternalId = request.cursor === null ? `twitter-search-time:${endAt}` : null;
	const items: CanonicalItem[] = [];
	let cursor = cont?.token ?? '';
	const seenCursors = new Set<string>([cursor]);
	let requestCount = 0;
	let resourceCount = 0;
	const query = [
		`(${source.handles.map((h) => `from:${h}`).join(' OR ')})`,
		source.includeReplies ? '' : '-filter:replies',
		`since_time:${Math.max(0, startAt)}`,
		`until_time:${Math.max(startAt + 1, endAt)}`,
	].filter(Boolean).join(' ');

	for (let pageNumber = 0; pageNumber < source.maxPages; pageNumber += 1) {
		const url = new URL(source.endpoint);
		url.searchParams.set('query', query);
		url.searchParams.set('type', 'Latest');
		if (cursor) url.searchParams.set('cursor', cursor);
		else url.searchParams.delete('cursor');

		const page = await fetchSocialDataPage(url, source.apiKey, options);
		requestCount += 1;
		resourceCount += page.tweets.length;
		for (const tweet of page.tweets) {
			if (tweetMatchesSearchSource(tweet, source)) items.push(...normalizeSocialDataTweet(tweet));
		}
		if (page.tweets.length === 0 || !page.nextCursor) {
			return {
				completed: true, items, newestExternalId, nextCursor: null,
				requestCount, resourceCount, billableUnitCount: resourceCount, stopReason: 'end',
			};
		}
		if (seenCursors.has(page.nextCursor)) throw new Error('SocialData search returned a repeated pagination cursor');
		seenCursors.add(page.nextCursor);
		cursor = page.nextCursor;
		if (items.length > 0 && items.length + 20 > options.maxItemsPerSource) break;
	}
	return {
		completed: false, items, newestExternalId,
		nextCursor: JSON.stringify({ endAt, startAt, token: cursor }),
		requestCount, resourceCount, billableUnitCount: resourceCount, stopReason: 'page-budget',
	};
}

async function fetchSocialDataPage(url: URL, apiKey: string, options: IngestionOptions): Promise<SocialDataPage> {
	const response = await fetch(url, {
		headers: { accept: 'application/json', authorization: `Bearer ${apiKey}` },
		signal: AbortSignal.timeout(options.feedTimeoutMs),
	});
	const payload = tryParseJsonObject(await readBodyWithLimit(response, options.maxFeedBytes, 'SocialData search response'));
	if (!response.ok) {
		throw new SocialDataApiError(
			`SocialData search failed with HTTP ${response.status}${errorSuffix(payload)}`,
			response.status,
			parseRetryAfter(response.headers.get('retry-after')),
		);
	}
	if (!payload) throw new Error('SocialData search returned invalid JSON');
	if (payload.status === 'error') {
		throw new SocialDataApiError(`SocialData search returned an application error${errorSuffix(payload)}`, response.status, null);
	}
	if (!Array.isArray(payload.tweets)) throw new Error('SocialData search response is missing tweets');
	return {
		tweets: payload.tweets.filter(isRecord),
		nextCursor: stringValue(payload.next_cursor),
	};
}

function normalizeSocialDataTweet(tweet: SocialDataTweet): CanonicalItem[] {
	const id = stringValue(tweet.id_str) ?? stringValue(tweet.id);
	if (!id) { console.warn({ event: 'socialdata_tweet_skipped', reason: 'missing_id' }); return []; }
	const publishedAt = parsedTweetTime(tweet.tweet_created_at ?? tweet.created_at);
	if (publishedAt === null) { console.warn({ event: 'socialdata_tweet_skipped', reason: 'invalid_created_at', tweetId: id }); return []; }

	const user = isRecord(tweet.user) ? (tweet.user as SocialDataUser) : null;
	const handle = normalizedUserName(user?.screen_name);
	const name = stringValue(user?.name);
	const externalId = `twitter:${id}`;
	const link = handle ? `https://x.com/${encodeURIComponent(handle)}/status/${id}` : `https://x.com/i/web/status/${id}`;
	const retweeted = isRecord(tweet.retweeted_status) ? (tweet.retweeted_status as SocialDataTweet) : null;
	const rawText = extractTweetText(tweet, retweeted);
	const isRetweet = Boolean(retweeted) || /^RT @[^:]+:/u.test(rawText ?? '');
	const photo = extractTweetPhoto(tweet, retweeted);
	const cleanedText = rawText ? decodeTwitterEntities(photo ? withoutMediaShortUrls(rawText, photo.shortUrls) ?? rawText : rawText) : null;

	return [{
		externalId,
		identityAliases: [externalId, link],
		title: cleanedText,
		description: null,
		link,
		author: name && handle ? `${name} (@${handle})` : handle ? `@${handle}` : (name ?? 'Unknown User'),
		imageUrl: photo?.imageUrl ?? null,
		publishedAt,
		metadata: { parser: 'twitter', provider: 'socialdata', ...(isRetweet ? { isRetweet: true } : {}) },
	}];
}

function extractTweetText(tweet: SocialDataTweet, retweeted: SocialDataTweet | null): string | null {
	const outer = stringValue(tweet.full_text) ?? stringValue(tweet.text);
	if (!retweeted) return outer;
	const inner = stringValue(retweeted.full_text) ?? stringValue(retweeted.text);
	const rtUser = isRecord(retweeted.user) ? normalizedUserName(retweeted.user.screen_name) : null;
	if (inner && rtUser && (!outer || tweet.truncated === true || outer.endsWith('…') || outer.endsWith('...'))) {
		return `RT @${rtUser}: ${inner}`;
	}
	return outer ?? (inner && rtUser ? `RT @${rtUser}: ${inner}` : inner);
}

function extractTweetPhoto(tweet: SocialDataTweet, retweeted: SocialDataTweet | null): { imageUrl: string; shortUrls: string[] } | null {
	const sources = [tweet, ...(retweeted ? [retweeted] : [])];
	for (const source of sources) {
		for (const candidate of [
			isRecord(source.extended_entities) ? source.extended_entities.media : null,
			isRecord(source.entities) ? source.entities.media : null,
		]) {
			const mediaEntries = objectList(candidate);
			const shortUrls = mediaEntries.map((m) => stringValue(m.url)).filter((v): v is string => v !== null);
			for (const m of mediaEntries) {
				const type = stringValue(m.type)?.toLowerCase();
				if (type && !['photo', 'video', 'animated_gif'].includes(type)) continue;
				const imageUrl = firstMatchingUrl([m.media_url_https, m.media_url], () => true);
				if (imageUrl) return { imageUrl, shortUrls };
			}
		}
		for (const e of objectList(isRecord(source.entities) ? source.entities.urls : null)) {
			const imageUrl = firstMatchingUrl([e.expanded_url, e.unwound_url], (u) => {
				const fmt = u.searchParams.get('format')?.toLowerCase();
				return (u.hostname.toLowerCase() === 'pbs.twimg.com' && u.pathname.startsWith('/media/'))
					|| /\.(?:gif|jpe?g|png|webp)$/iu.test(u.pathname) || Boolean(fmt && ['gif', 'jpeg', 'jpg', 'png', 'webp'].includes(fmt));
			});
			if (imageUrl) return { imageUrl, shortUrls: [stringValue(e.url)].filter((v): v is string => v !== null) };
		}
	}
	return null;
}

function tweetMatchesSearchSource(tweet: SocialDataTweet, source: SocialDataSearchAdapterConfig): boolean {
	const screenName = normalizedUserName(isRecord(tweet.user) ? tweet.user.screen_name : null)?.toLowerCase();
	if (!screenName || !source.handles.some((h) => h.toLowerCase() === screenName)) return false;
	if (!source.includeReplies && (stringValue(tweet.in_reply_to_status_id_str) || stringValue(tweet.in_reply_to_user_id_str))) return false;
	return true;
}

function decodeSearchCursor(value: string | null): { endAt: number; startAt: number; token: string } | null {
	if (value === null) return null;
	const p = tryParseJsonObject(value);
	const token = stringValue(p?.token);
	const startAt = typeof p?.startAt === 'number' && Number.isSafeInteger(p.startAt) && p.startAt >= 0 ? p.startAt : null;
	const endAt = typeof p?.endAt === 'number' && Number.isSafeInteger(p.endAt) && p.endAt >= 0 ? p.endAt : null;
	if (!token || startAt === null || endAt === null || endAt <= startAt) throw new Error('SocialData search checkpoint cursor is invalid');
	return { endAt, startAt, token };
}

function decodeTwitterEntities(text: string): string {
	return text.replace(/&(amp|lt|gt);/gu, (_, entity: string) => (entity === 'amp' ? '&' : entity === 'lt' ? '<' : '>'));
}

function firstMatchingUrl(values: unknown[], predicate: (url: URL) => boolean): string | null {
	for (const value of values) {
		const raw = safeHttpUrl(value, true);
		if (!raw) continue;
		const url = new URL(raw);
		if (!predicate(url)) continue;
		if (url.hostname.toLowerCase() === 'pbs.twimg.com') url.protocol = 'https:';
		return url.toString();
	}
	return null;
}

function objectList(v: unknown): Array<Record<string, unknown>> { return Array.isArray(v) ? v.filter(isRecord) : isRecord(v) ? [v] : []; }

function errorSuffix(v: Record<string, unknown> | null): string {
	if (!v) return '';
	const msg = stringValue(v.message) ?? stringValue(v.detail) ?? stringValue(v.error);
	return msg ? `: ${msg.slice(0, 300)}` : '';
}

function parsedTweetTime(v: unknown): number | null {
	const raw = stringValue(v);
	const ts = raw ? Date.parse(raw) : Number.NaN;
	return Number.isFinite(ts) ? Math.floor(ts / 1_000) : null;
}

function normalizedUserName(v: unknown): string | null { return stringValue(v)?.replace(/^@/u, '') || null; }
