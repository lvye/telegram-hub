import { parseDocument } from 'htmlparser2';
import { hasChildren, isTag, type ChildNode } from 'domhandler';
import type { TwitterApiIoSearchAdapterConfig, TwitterApiIoUserAdapterConfig } from '../config';
import { parseRetryAfter, SourceHttpError, type CanonicalItem, type IngestionOptions } from '../domain/ingestion';
import { canonicalTwitterIdentity, readBodyWithLimit, safeHttpUrl, tweetSnowflake } from '../utils/http-url';
import { errorMessage, isRecord, stringValue, tryParseJsonObject } from '../utils/text';
import type { TwitterApiIoCheckpoint, TwitterApiIoCheckpointProgress } from './twitter-api-checkpoint';

interface TwitterApiIoAuthor { id?: unknown; name?: unknown; userName?: unknown; }

export interface TwitterApiIoTweet {
	author?: TwitterApiIoAuthor | null; createdAt?: unknown; entities?: unknown; extended_entities?: unknown;
	extendedEntities?: unknown; id?: unknown; isReply?: unknown; media?: unknown; text?: unknown; url?: unknown;
}

interface TweetPhoto { imageUrl: string; shortUrls: string[]; }
interface TwitterApiIoPage { has_next_page: boolean; next_cursor: string; tweets: TwitterApiIoTweet[]; }
interface PhotoFetchBudget { remaining: number; }

export interface TwitterApiIoFetchRequest { cursor: string | null; minimumPublishedAt: number; stopAtExternalId: string | null; }
export interface TwitterApiIoSearchRequest { cursor: string | null; minimumPublishedAt: number; scheduledAt: number; }

export interface TwitterApiIoBatch {
	completed: boolean; items: CanonicalItem[]; newestExternalId: string | null; nextCursor: string | null;
	requestCount?: number; resourceCount?: number; billableUnitCount?: number;
	stopReason: 'cutover' | 'end' | 'high-water' | 'page-budget';
}

export interface TwitterApiIoSearchBatch {
	completed: boolean; items: CanonicalItem[]; newestExternalId: string | null; nextCursor: string | null;
	requestCount: number; resourceCount: number; billableUnitCount: number; stopReason: 'end' | 'page-budget';
}

const TWITTER_HOSTS = new Set(['twitter.com', 'www.twitter.com', 'x.com', 'www.x.com']);

export class TwitterApiIoError extends SourceHttpError {
	constructor(message: string, status: number, retryAfterSeconds: number | null) {
		super(message, status, retryAfterSeconds);
		this.name = 'TwitterApiIoError';
	}
}

export function nextCursorCheckpointProgress(
	checkpoint: TwitterApiIoCheckpoint,
	batch: { completed: boolean; newestExternalId: string | null; nextCursor: string | null },
	label: string,
): TwitterApiIoCheckpointProgress {
	const pendingHighWater = checkpoint.pendingHighWaterExternalId ?? batch.newestExternalId ?? checkpoint.highWaterExternalId;
	if (!batch.completed) {
		if (!batch.nextCursor || !pendingHighWater) throw new Error(`${label} pagination cannot continue without a cursor and high-water`);
		return { highWaterExternalId: checkpoint.highWaterExternalId, nextCursor: batch.nextCursor, pendingHighWaterExternalId: pendingHighWater };
	}
	return { highWaterExternalId: pendingHighWater, nextCursor: null, pendingHighWaterExternalId: null };
}

export async function fetchTwitterApiIoBatch(
	source: TwitterApiIoUserAdapterConfig, options: IngestionOptions, request: TwitterApiIoFetchRequest,
): Promise<TwitterApiIoBatch> {
	const items: CanonicalItem[] = [];
	const photoBudget: PhotoFetchBudget = { remaining: 3 };
	const seenCursors = new Set<string>([request.cursor ?? '']);
	let cursor = request.cursor ?? '';
	let newestExternalId: string | null = null;
	let nextCursor: string | null = null;
	let requestCount = 0;
	let resourceCount = 0;
	let billableUnitCount = 0;

	for (let pageNumber = 0; pageNumber < source.maxPages; pageNumber += 1) {
		const url = new URL(source.endpoint);
		if (source.userId) url.searchParams.set('userId', source.userId);
		else if (source.userName) url.searchParams.set('userName', source.userName);
		else throw new Error('TwitterAPI.io source requires userId or userName');
		url.searchParams.set('cursor', cursor);
		url.searchParams.set('includeReplies', String(source.includeReplies));

		const page = await fetchTwitterApiIoPage(url, source.apiKey, options, 'TwitterAPI.io request', 'TwitterAPI.io');
		requestCount += 1; resourceCount += page.tweets.length; billableUnitCount += Math.max(1, page.tweets.length);
		if (request.cursor === null && pageNumber === 0) newestExternalId = maxPageExternalId(page.tweets);

		for (let idx = 0; idx < page.tweets.length; idx += 1) {
			const tweet = page.tweets[idx]!;
			const tweetId = stringValue(tweet.id);
			const pinned = pageNumber === 0 && idx === 0 && isPinnedOlderFirstTweet(page.tweets);
			if (tweetId && `twitter:${tweetId}` === request.stopAtExternalId) {
				if (pinned) continue;
				return { completed: true, items, newestExternalId, nextCursor: null, requestCount, resourceCount, billableUnitCount, stopReason: 'high-water' };
			}
			const publishedAt = parsedTweetTime(tweet.createdAt);
			if (publishedAt !== null && publishedAt < request.minimumPublishedAt) {
				if (pinned) continue;
				return { completed: true, items, newestExternalId, nextCursor: null, requestCount, resourceCount, billableUnitCount, stopReason: 'cutover' };
			}
			if (pinned && request.stopAtExternalId && tweetId && tweetSnowflake(tweetId) <= tweetSnowflake(request.stopAtExternalId)) continue;
			items.push(...await normalizeTweet(tweet, source.userName, options, photoBudget));
		}

		if (!page.has_next_page) return { completed: true, items, newestExternalId, nextCursor: null, requestCount, resourceCount, billableUnitCount, stopReason: 'end' };
		if (!page.next_cursor) throw new Error('TwitterAPI.io indicated another page without a cursor');
		if (seenCursors.has(page.next_cursor)) throw new Error('TwitterAPI.io returned a repeated pagination cursor');
		seenCursors.add(page.next_cursor);
		cursor = page.next_cursor;
		nextCursor = page.next_cursor;
		if (items.length > 0 && items.length + 20 > options.maxItemsPerSource) break;
	}
	return { completed: false, items, newestExternalId, nextCursor, requestCount, resourceCount, billableUnitCount, stopReason: 'page-budget' };
}

export async function fetchTwitterApiIoSearchBatch(
	source: TwitterApiIoSearchAdapterConfig, options: IngestionOptions, request: TwitterApiIoSearchRequest,
): Promise<TwitterApiIoSearchBatch> {
	const cont = decodeSearchCursor(request.cursor);
	const startAt = cont?.startAt ?? request.minimumPublishedAt;
	const endAt = cont?.endAt ?? Math.max(startAt + 1, request.scheduledAt);
	const newestExternalId = request.cursor === null ? `twitter-search-time:${endAt}` : null;
	const items: CanonicalItem[] = [];
	const photoBudget: PhotoFetchBudget = { remaining: 3 };
	let cursor = cont?.token ?? '';
	const seenCursors = new Set<string>([cursor]);
	let requestCount = 0;
	let resourceCount = 0;
	let billableUnitCount = 0;
	const query = [`(${source.handles.map((h) => `from:${h}`).join(' OR ')})`, source.includeReplies ? '' : '-filter:replies', `since_time:${Math.max(0, startAt)}`, `until_time:${Math.max(startAt + 1, endAt)}`].filter(Boolean).join(' ');

	for (let pageNumber = 0; pageNumber < source.maxPages; pageNumber += 1) {
		const url = new URL(source.endpoint);
		url.searchParams.set('query', query);
		url.searchParams.set('queryType', 'Latest');
		url.searchParams.set('cursor', cursor);
		const page = await fetchTwitterApiIoPage(url, source.apiKey, options, 'TwitterAPI.io search', 'TwitterAPI.io search');
		requestCount += 1; resourceCount += page.tweets.length; billableUnitCount += Math.max(1, page.tweets.length);
		for (const tweet of page.tweets) {
			if (tweetMatchesSearchSource(tweet, source)) items.push(...await normalizeTweet(tweet, null, options, photoBudget));
		}
		if (!page.has_next_page) return { completed: true, items, newestExternalId, nextCursor: null, requestCount, resourceCount, billableUnitCount, stopReason: 'end' };
		if (!page.next_cursor) throw new Error('TwitterAPI.io search indicated another page without a cursor');
		if (seenCursors.has(page.next_cursor)) throw new Error('TwitterAPI.io search returned a repeated pagination cursor');
		seenCursors.add(page.next_cursor);
		cursor = page.next_cursor;
		if (items.length > 0 && items.length + 20 > options.maxItemsPerSource) break;
	}
	return { completed: false, items, newestExternalId, nextCursor: JSON.stringify({ endAt, startAt, token: cursor }), requestCount, resourceCount, billableUnitCount, stopReason: 'page-budget' };
}

function maxPageExternalId(tweets: TwitterApiIoTweet[]): string | null {
	let bestId: string | null = null;
	let bestSnow = -1n;
	for (const tweet of tweets) {
		const id = stringValue(tweet.id);
		if (!id) continue;
		const snow = tweetSnowflake(id);
		if (bestId === null || snow > bestSnow) { bestId = id; bestSnow = snow; }
	}
	return bestId ? `twitter:${bestId}` : null;
}

function isPinnedOlderFirstTweet(tweets: TwitterApiIoTweet[]): boolean {
	if (tweets.length < 2) return false;
	const a = tweetSnowflake(stringValue(tweets[0]?.id));
	const b = tweetSnowflake(stringValue(tweets[1]?.id));
	if (a >= 0n && b >= 0n) return b > a;
	const t0 = parsedTweetTime(tweets[0]?.createdAt);
	const t1 = parsedTweetTime(tweets[1]?.createdAt);
	return t0 !== null && t1 !== null && t1 > t0;
}

async function fetchTwitterApiIoPage(url: URL, apiKey: string, options: IngestionOptions, reqLabel: string, provLabel: string): Promise<TwitterApiIoPage> {
	const response = await fetch(url, { headers: { accept: 'application/json', 'X-API-Key': apiKey }, signal: AbortSignal.timeout(options.feedTimeoutMs) });
	const payload = tryParseJsonObject(await readBodyWithLimit(response, options.maxFeedBytes, `${provLabel} response`));
	if (!response.ok) throw new TwitterApiIoError(`${reqLabel} failed with HTTP ${response.status}${errorSuffix(payload ?? {})}`, response.status, parseRetryAfter(response.headers.get('retry-after')));
	if (!payload) throw new Error(`${provLabel} returned invalid JSON`);
	const body = (isRecord(payload.data) ? payload.data : null) ?? payload;
	if (payload.status === 'error' || body.status === 'error') {
		throw new TwitterApiIoError(`${provLabel} returned an application error${errorSuffix(body) || errorSuffix(payload)}`, response.status, null);
	}
	if (!Array.isArray(body.tweets)) throw new Error(`${provLabel} response is missing tweets`);
	return { tweets: body.tweets.filter(isRecord), has_next_page: body.has_next_page === true, next_cursor: stringValue(body.next_cursor) ?? '' };
}

async function normalizeTweet(tweet: TwitterApiIoTweet, fallbackUser: string | null, options: IngestionOptions, photoBudget: PhotoFetchBudget): Promise<CanonicalItem[]> {
	const id = stringValue(tweet.id);
	if (!id) { console.warn({ event: 'twitterapi_io_tweet_skipped', reason: 'missing_id' }); return []; }
	const publishedAt = parsedTweetTime(tweet.createdAt);
	if (publishedAt === null) { console.warn({ event: 'twitterapi_io_tweet_skipped', reason: 'invalid_created_at', tweetId: id }); return []; }

	const author = isRecord(tweet.author) ? (tweet.author as TwitterApiIoAuthor) : null;
	const userName = normalizedUserName(author?.userName) ?? fallbackUser;
	const rawLink = safeHttpUrl(tweet.url, true) ?? (userName ? `https://x.com/${encodeURIComponent(userName)}/status/${id}` : `https://x.com/i/web/status/${id}`);
	const link = canonicalTwitterIdentity(rawLink)?.link ?? rawLink;
	const externalId = `twitter:${id}`;
	const photo = extractTweetPhoto(tweet) ?? await fetchTweetPhotoPage(tweet, id, options, photoBudget);
	const text = stringValue(tweet.text);
	const name = stringValue(author?.name);
	const handle = normalizedUserName(author?.userName);
	return [{
		externalId, identityAliases: [...new Set([externalId, rawLink, link])],
		title: photo ? withoutMediaShortUrls(text, photo.shortUrls) : text, description: null, link,
		author: name && handle ? `${name} (@${handle})` : handle ? `@${handle}` : (name ?? 'Unknown User'),
		imageUrl: photo?.imageUrl ?? null, publishedAt, metadata: { provider: 'twitterapi-io', parser: 'twitter' },
	}];
}

function tweetMatchesSearchSource(tweet: TwitterApiIoTweet, source: TwitterApiIoSearchAdapterConfig): boolean {
	const userName = normalizedUserName(isRecord(tweet.author) ? tweet.author.userName : null)?.toLowerCase();
	return Boolean(userName && source.handles.some((h) => h.toLowerCase() === userName) && (source.includeReplies || tweet.isReply !== true));
}

function decodeSearchCursor(value: string | null): { endAt: number; startAt: number; token: string } | null {
	if (value === null) return null;
	const p = tryParseJsonObject(value);
	const token = stringValue(p?.token);
	const startAt = typeof p?.startAt === 'number' && Number.isSafeInteger(p.startAt) && p.startAt >= 0 ? p.startAt : null;
	const endAt = typeof p?.endAt === 'number' && Number.isSafeInteger(p.endAt) && p.endAt >= 0 ? p.endAt : null;
	if (!token || startAt === null || endAt === null || endAt <= startAt) throw new Error('TwitterAPI.io search checkpoint cursor is invalid');
	return { endAt, startAt, token };
}

async function fetchTweetPhotoPage(tweet: TwitterApiIoTweet, tweetId: string, options: IngestionOptions, photoBudget: PhotoFetchBudget): Promise<TweetPhoto | null> {
	if (photoBudget.remaining <= 0) return null;
	const timeoutMs = Math.min(options.feedTimeoutMs, 2_500);
	for (const entity of objectList(isRecord(tweet.entities) ? tweet.entities.urls : null)) {
		if (photoBudget.remaining <= 0) break;
		const pageUrl = firstMatchingUrl([entity.expanded_url, entity.expandedUrl, entity.unwound_url, entity.unwoundUrl], (u) => TWITTER_HOSTS.has(u.hostname.toLowerCase()) && /^\/[^/]+\/status\/\d+\/photo\/\d+\/?$/u.test(u.pathname));
		if (!pageUrl) continue;
		photoBudget.remaining -= 1;
		try {
			const response = await fetch(pageUrl, { headers: { accept: 'text/html,application/xhtml+xml' }, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
			if (!response.ok) { await response.body?.cancel(); console.warn({ event: 'twitter_photo_page_unavailable', tweetId, status: response.status }); continue; }
			const imageUrl = openGraphTweetImage(await readBodyWithLimit(response, options.maxFeedBytes, 'TwitterAPI.io photo page'));
			if (imageUrl) return { imageUrl, shortUrls: [stringValue(entity.url)].filter((v): v is string => v !== null) };
		} catch (error) {
			console.warn({ event: 'twitter_photo_page_unavailable', tweetId, error: errorMessage(error) });
		}
	}
	return null;
}

function openGraphTweetImage(html: string): string | null {
	const stack: ChildNode[] = [...parseDocument(html, { decodeEntities: true, lowerCaseAttributeNames: true, lowerCaseTags: true }).children].reverse();
	while (stack.length > 0) {
		const node = stack.pop()!;
		if (isTag(node) && node.name === 'meta' && ['og:image', 'twitter:image'].includes((node.attribs.property ?? node.attribs.name ?? '').toLowerCase())) {
			const imageUrl = firstMatchingUrl([node.attribs.content], (u) => u.hostname.toLowerCase() === 'pbs.twimg.com' && u.pathname.startsWith('/media/'));
			if (imageUrl) return imageUrl;
		}
		if (hasChildren(node)) stack.push(...[...node.children].reverse());
	}
	return null;
}

function extractTweetPhoto(tweet: TwitterApiIoTweet): TweetPhoto | null {
	for (const c of [isRecord(tweet.extendedEntities) ? tweet.extendedEntities.media : null, isRecord(tweet.extended_entities) ? tweet.extended_entities.media : null, isRecord(tweet.entities) ? tweet.entities.media : null, tweet.media]) {
		for (const m of objectList(c)) {
			const type = stringValue(m.type)?.toLowerCase();
			if (type && !['photo', 'video', 'animated_gif'].includes(type)) continue;
			const imageUrl = firstMatchingUrl([m.media_url_https, m.mediaUrlHttps, m.preview_image_url, m.previewImageUrl, m.media_url, m.mediaUrl], () => true);
			if (imageUrl) return { imageUrl, shortUrls: [stringValue(m.url)].filter((v): v is string => v !== null) };
		}
	}
	for (const e of objectList(isRecord(tweet.entities) ? tweet.entities.urls : null)) {
		const imageUrl = firstMatchingUrl([e.expanded_url, e.expandedUrl, e.unwound_url, e.unwoundUrl], (u) => {
			const fmt = u.searchParams.get('format')?.toLowerCase();
			return (u.hostname.toLowerCase() === 'pbs.twimg.com' && u.pathname.startsWith('/media/'))
				|| /\.(?:gif|jpe?g|png|webp)$/iu.test(u.pathname) || Boolean(fmt && ['gif', 'jpeg', 'jpg', 'png', 'webp'].includes(fmt));
		});
		if (imageUrl) return { imageUrl, shortUrls: [stringValue(e.url)].filter((v): v is string => v !== null) };
	}
	return null;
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

export function withoutMediaShortUrls(text: string | null, shortUrls: string[]): string | null {
	if (!text) return null;
	let result = text;
	for (const shortUrl of new Set(shortUrls)) {
		const parsed = safeHttpUrl(shortUrl, true);
		if (parsed && new URL(parsed).protocol === 'https:' && new URL(parsed).hostname.toLowerCase() === 't.co') result = result.replaceAll(shortUrl, '');
	}
	return result.replace(/[ \t]+\n/gu, '\n').replace(/\n[ \t]+/gu, '\n').replace(/[ \t]{2,}/gu, ' ').replace(/\n{3,}/gu, '\n\n').trim() || text;
}

function objectList(v: unknown): Array<Record<string, unknown>> { return Array.isArray(v) ? v.filter(isRecord) : isRecord(v) ? [v] : []; }
function errorSuffix(v: Record<string, unknown>): string {
	const msg = stringValue(v.message) ?? stringValue(v.msg) ?? stringValue(v.detail) ?? stringValue(v.error);
	return msg ? `: ${msg.slice(0, 300)}` : '';
}
function parsedTweetTime(v: unknown): number | null {
	const ts = stringValue(v) ? Date.parse(stringValue(v)!) : Number.NaN;
	return Number.isFinite(ts) ? Math.floor(ts / 1_000) : null;
}
function normalizedUserName(v: unknown): string | null { return stringValue(v)?.replace(/^@/u, '') || null; }
