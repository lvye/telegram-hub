import type { RssSourceAdapterConfig } from '../config';
import {
	parseRetryAfter,
	SourceHttpError,
	type CanonicalItem,
	type IngestionBatch,
	type IngestionOptions,
	type ParsedFeedItem,
	type ParserName,
	type SourceAdapter,
	type SourceAdapterContext,
	type SourceDefinition,
} from '../domain/ingestion';
import { itHomeParser } from '../parsers/it-home';
import { twitterParser } from '../parsers/twitter';
import { assertHttpUrl, canonicalTwitterIdentity, readBodyWithLimit } from '../utils/http-url';
import { TEXT_ENCODER, isRecord, requiredString, stringValue } from '../utils/text';
import type { SourceHttpCacheEntry, SourceHttpCacheStore } from './twitter-api-checkpoint';

export const RSS_SOURCE_ADAPTER_KEY = 'rss';
const PARSERS: Record<ParserName, (content: string) => ParsedFeedItem[]> = { 'it-home': itHomeParser, twitter: twitterParser };

export interface RssLoadRequestOptions { fetchImpl?: typeof fetch; headers?: HeadersInit; conditional?: SourceHttpCacheEntry; }
export interface RssFeedSnapshot { notModified: boolean; items: CanonicalItem[]; validators: SourceHttpCacheEntry; }

export class RssSourceAdapter implements SourceAdapter<RssSourceAdapterConfig> {
	readonly key = RSS_SOURCE_ADAPTER_KEY;
	constructor(private readonly httpCache: SourceHttpCacheStore) {}

	decodeConfig(config: unknown): RssSourceAdapterConfig { return decodeRssSourceAdapterConfig(config); }

	async load(source: SourceDefinition<RssSourceAdapterConfig>, context: SourceAdapterContext): Promise<IngestionBatch> {
		const cached = await this.httpCache.getSourceHttpCache(source.sourceId);
		const snapshot = await loadRssFeed(source.config, source.identityNamespace, context.options, { conditional: cached });
		if (snapshot.notModified) return { items: [], itemLimit: context.options.maxItemsPerSource, checkpoint: null, telemetry: { provider: 'rss' } };
		const changed = snapshot.validators.etag !== cached.etag || snapshot.validators.lastModified !== cached.lastModified;
		return {
			items: snapshot.items,
			itemLimit: context.options.maxItemsPerSource,
			checkpoint: changed ? { commit: (now) => this.httpCache.setSourceHttpCache(source.sourceId, snapshot.validators, now) } : null,
			telemetry: { provider: 'rss' },
		};
	}
}

export function decodeRssSourceAdapterConfig(config: unknown): RssSourceAdapterConfig {
	if (!isRecord(config)) throw new Error('RSS adapter config must be an object');
	const url = requiredString(config.url, 'url', 'RSS adapter');
	assertHttpUrl(url, 'RSS adapter url');
	if (config.parser !== 'it-home' && config.parser !== 'twitter') throw new Error('RSS adapter parser is invalid');
	if (config.identityStrategy !== 'external-id' && config.identityStrategy !== 'twitter-status-url') {
		throw new Error('RSS adapter identityStrategy is invalid');
	}
	if (config.bypassCdnCache !== undefined && typeof config.bypassCdnCache !== 'boolean') {
		throw new Error('RSS adapter bypassCdnCache must be boolean');
	}
	return {
		url, parser: config.parser, identityStrategy: config.identityStrategy,
		...(config.bypassCdnCache !== undefined ? { bypassCdnCache: config.bypassCdnCache } : {}),
	};
}

export async function loadRssCanonicalItems(
	config: RssSourceAdapterConfig, identityNamespace: string, options: IngestionOptions, requestOptions: RssLoadRequestOptions = {},
): Promise<CanonicalItem[]> {
	return (await loadRssFeed(config, identityNamespace, options, requestOptions)).items;
}

export async function loadRssFeed(
	config: RssSourceAdapterConfig, identityNamespace: string, options: IngestionOptions, requestOptions: RssLoadRequestOptions = {},
): Promise<RssFeedSnapshot> {
	const headers = new Headers(requestOptions.headers);
	headers.set('accept', 'application/atom+xml, application/rss+xml, application/xml, text/xml');
	if (requestOptions.conditional?.etag) headers.set('if-none-match', requestOptions.conditional.etag);
	if (requestOptions.conditional?.lastModified) headers.set('if-modified-since', requestOptions.conditional.lastModified);

	const bypassCache = config.bypassCdnCache ?? isItHomeHost(config.url);
	if (bypassCache) {
		headers.set('cache-control', 'no-cache');
		headers.set('pragma', 'no-cache');
	}
	const doFetch = requestOptions.fetchImpl ?? fetch;
	const baseInit: RequestInit = {
		headers,
		signal: AbortSignal.timeout(options.feedTimeoutMs),
		...(bypassCache ? { cache: 'no-store', cf: { cacheEverything: false, cacheTtl: 0 } } : {}),
	};
	let response = await doFetch(config.url, bypassCache ? { ...baseInit, method: 'POST' } : baseInit);
	if (bypassCache && (response.status === 400 || response.status === 403 || response.status === 405 || response.status === 501)) {
		await response.body?.cancel();
		response = await doFetch(config.url, { ...baseInit, signal: AbortSignal.timeout(options.feedTimeoutMs) });
	}
	if (response.status === 304) {
		await response.body?.cancel();
		return { notModified: true, items: [], validators: requestOptions.conditional ?? { etag: null, lastModified: null } };
	}
	if (!response.ok) {
		const retryAfterSeconds = parseRetryAfter(response.headers.get('retry-after'));
		await response.body?.cancel();
		throw new SourceHttpError(`RSS fetch failed with HTTP ${response.status}`, response.status, retryAfterSeconds);
	}
	const parsed = PARSERS[config.parser](await readBodyWithLimit(response, options.maxFeedBytes, 'RSS feed'));
	return {
		notModified: false,
		items: await Promise.all(parsed.map((item) => normalizeRssItem(item, identityNamespace, config))),
		validators: { etag: response.headers.get('etag'), lastModified: response.headers.get('last-modified') },
	};
}

function isItHomeHost(rawUrl: string): boolean {
	try {
		const host = new URL(rawUrl).hostname.toLowerCase();
		return host === 'ithome.com' || host.endsWith('.ithome.com');
	} catch {
		return false;
	}
}

async function normalizeRssItem(item: ParsedFeedItem, identityNamespace: string, config: Pick<RssSourceAdapterConfig, 'identityStrategy' | 'parser'>): Promise<CanonicalItem> {
	const title = stringValue(item.title);
	const description = stringValue(item.description);
	const formattedDescription = stringValue(item.formattedDescription);
	const rawLink = stringValue(item.link);
	const twitterIdentity = config.identityStrategy === 'twitter-status-url' ? canonicalTwitterIdentity(rawLink) : null;
	const link = twitterIdentity?.link ?? rawLink;
	const ts = typeof item.pubDate === 'string' && item.pubDate.trim() ? Date.parse(item.pubDate) : Number.NaN;
	const publishedAt = Number.isFinite(ts) ? Math.floor(ts / 1_000) : null;
	const externalId = stringValue(item.guid) ?? link ?? await fallbackExternalId(identityNamespace, title, description, publishedAt);
	return {
		externalId,
		identityAliases: config.identityStrategy === 'twitter-status-url'
			? [...new Set([externalId, ...(rawLink ? [rawLink] : []), ...(link ? [link] : []), ...(twitterIdentity ? [twitterIdentity.externalId] : [])])]
			: [externalId],
		title, description, link, author: stringValue(item.author), imageUrl: stringValue(item.image), publishedAt,
		metadata: { provider: 'rss', parser: config.parser, ...(formattedDescription ? { descriptionFormat: 'telegram-html-v1', telegramHtmlDescription: formattedDescription } : {}) },
	};
}

async function fallbackExternalId(ns: string, title: string | null, description: string | null, publishedAt: number | null): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', TEXT_ENCODER.encode(JSON.stringify([ns, title, description, publishedAt])));
	return `urn:telegram-hub:sha256:${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}
