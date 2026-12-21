import {
	resolveDestinationConfig,
	type AppConfig,
	type NitterUserAdapterConfig,
	type RssSourceAdapterConfig,
	type SocialDataSearchAdapterConfig,
	type TwitterApiIoSearchAdapterConfig,
	type TwitterApiIoUserAdapterConfig,
	type XOfficialUserAdapterConfig,
} from '../config';
import type { SourceCatalog, SourceDefinition, SourceRouteDefinition, SourceRouteFilter } from '../domain/ingestion';
import { boundedInteger, jsonObject, requiredString, stringValue } from '../utils/text';
import { NITTER_USER_ADAPTER_KEY } from './nitter-source-adapter';
import { RSS_SOURCE_ADAPTER_KEY } from './rss-source-adapter';
import { SOCIALDATA_SEARCH_ADAPTER_KEY } from './socialdata-search-source-adapter';
import { TWITTER_API_IO_USER_ADAPTER_KEY } from './twitter-api-source-adapter';
import { TWITTER_API_IO_SEARCH_ADAPTER_KEY } from './twitterapi-io-search-source-adapter';
import { X_OFFICIAL_USER_ADAPTER_KEY } from './x-official-source-adapter';

interface ConnectorRow {
	source_id: string; adapter_key: string; identity_namespace: string; destination_key: string;
	destination_config_json: string; destination_secret_ref: string | null; route_filter_json: string;
	poll_interval_seconds: number; provider_key: string; config_json: string; initialized_at: number;
}

const CATALOG_SELECT = `
	SELECT connectors.connector_key AS source_id, connectors.adapter_key, sources.identity_namespace,
		destinations.destination_key, destinations.config_json AS destination_config_json,
		destinations.secret_ref AS destination_secret_ref, routes.filter_json AS route_filter_json,
		connectors.poll_interval_seconds, connectors.provider_key, connectors.config_json,
		COALESCE(checkpoints.initialized_at, sources.created_at) AS initialized_at
	FROM source_connectors AS connectors JOIN sources ON sources.id = connectors.source_id
	JOIN source_routes AS routes ON routes.source_id = sources.id JOIN destinations ON destinations.id = routes.destination_id
	LEFT JOIN source_connector_checkpoints AS checkpoints ON checkpoints.connector_id = connectors.id
	WHERE connectors.status = 'active' AND sources.status = 'active' AND routes.status = 'active' AND destinations.status = 'active'`;

export class D1SourceCatalog implements SourceCatalog {
	constructor(private readonly db: D1Database, private readonly config: AppConfig, private readonly env: Partial<Record<string, unknown>> = {}) {}

	async get(sourceId: string): Promise<SourceDefinition | null> {
		const res = await this.db.prepare(`${CATALOG_SELECT} AND connectors.connector_key = ? ORDER BY destinations.destination_key`).bind(sourceId).all<ConnectorRow>();
		return res.results.length === 0 ? null : this.sourceDefinition(res.results);
	}

	async list(): Promise<SourceDefinition[]> {
		const res = await this.db.prepare(`${CATALOG_SELECT} ORDER BY connectors.connector_key, destinations.destination_key`).all<ConnectorRow>();
		const grouped = new Map<string, ConnectorRow[]>();
		for (const row of res.results) {
			const group = grouped.get(row.source_id) ?? [];
			group.push(row);
			grouped.set(row.source_id, group);
		}
		return [...grouped.values()].map((rows) => this.sourceDefinition(rows));
	}

	private sourceDefinition(rows: ConnectorRow[]): SourceDefinition {
		const row = rows[0]!;
		const prefix = `Connector ${row.source_id}`;
		if (row.poll_interval_seconds % 60 !== 0) throw new Error(`${prefix} poll interval must use whole minutes`);
		const stored = jsonObject(row.config_json, `connector ${row.source_id} config_json`);
		const maxPollRaw = stored.maxPollIntervalSeconds ?? stored.max_poll_interval_seconds;
		const maxPollEveryMinutes = maxPollRaw === undefined || maxPollRaw === null ? null : parseMaxPollMinutes(maxPollRaw, row.poll_interval_seconds, prefix);
		const routes: SourceRouteDefinition[] = rows.map((r) => {
			const filter = parseRouteFilter(r.route_filter_json, prefix);
			const destinationConfigured = resolveDestinationConfig(this.config, this.env, {
				destinationKey: r.destination_key, configJson: r.destination_config_json, secretRef: r.destination_secret_ref,
			}) !== null;
			return { destinationKey: r.destination_key, ...(filter ? { filter } : {}), destinationConfigured };
		});
		const base = {
			sourceId: row.source_id, adapterKey: row.adapter_key, identityNamespace: row.identity_namespace,
			destinationKey: routes[0]!.destinationKey, routes, pollEveryMinutes: row.poll_interval_seconds / 60,
			...(maxPollEveryMinutes !== null ? { maxPollEveryMinutes } : {}),
		};

		if (row.adapter_key === RSS_SOURCE_ADAPTER_KEY) {
			const rawBypass = stored.bypassCdnCache ?? stored.bypass_cdn_cache;
			const bypassCdnCache = rawBypass === undefined || rawBypass === null ? undefined : requiredBool(rawBypass, 'bypassCdnCache', prefix);
			return { ...base, config: { url: requiredString(stored.url, 'url', prefix), parser: requiredString(stored.parser, 'parser', prefix), identityStrategy: requiredString(stored.identityStrategy, 'identityStrategy', prefix), ...(bypassCdnCache !== undefined ? { bypassCdnCache } : {}) } as RssSourceAdapterConfig };
		}
		if (row.adapter_key === NITTER_USER_ADAPTER_KEY) {
			const userName = requiredString(stored.userName, 'userName', prefix);
			const baseUrl = new URL(requiredString(stored.baseUrl, 'baseUrl', prefix));
			if (!baseUrl.pathname.endsWith('/')) baseUrl.pathname += '/';
			return { ...base, config: { feedUrl: new URL(`${encodeURIComponent(userName)}/rss`, baseUrl).toString(), userName, includeReplies: Boolean(stored.includeReplies), providerStateKey: row.source_id, initializationAt: row.initialized_at } satisfies NitterUserAdapterConfig };
		}
		if (row.adapter_key === TWITTER_API_IO_USER_ADAPTER_KEY) {
			if (!this.config.twitterApiIo.apiKey) throw new Error(`${prefix} requires TWITTERAPI_IO_API_KEY`);
			return { ...base, config: { apiKey: this.config.twitterApiIo.apiKey, bootstrapUserName: stringValue(stored.userName) ?? undefined, endpoint: requiredString(stored.endpoint, 'endpoint', prefix), includeReplies: Boolean(stored.includeReplies), initializationAt: row.initialized_at, maxPages: boundedInteger(stored.maxPages, 'maxPages', 1, Number.MAX_SAFE_INTEGER, prefix), providerStateKey: row.source_id, userId: stringValue(stored.userId), userName: stringValue(stored.userName) } satisfies TwitterApiIoUserAdapterConfig };
		}
		if (row.adapter_key === SOCIALDATA_SEARCH_ADAPTER_KEY) {
			if (!this.config.socialData.apiKey) throw new Error(`${prefix} requires SOCIALDATA_API_KEY`);
			if (!Array.isArray(stored.handles) || stored.handles.length === 0) throw new Error(`${prefix} handles must be a non-empty string array`);
			return { ...base, config: { apiKey: this.config.socialData.apiKey, endpoint: requiredString(stored.endpoint, 'endpoint', prefix), handles: stored.handles.map((h) => requiredString(h, 'handles', prefix)), includeReplies: requiredBool(stored.includeReplies, 'includeReplies', prefix), initializationAt: row.initialized_at, maxPages: boundedInteger(stored.maxPages, 'maxPages', 1, Number.MAX_SAFE_INTEGER, prefix), overlapSeconds: boundedInteger(stored.overlapSeconds, 'overlapSeconds', 0, Number.MAX_SAFE_INTEGER, prefix), providerStateKey: row.source_id } satisfies SocialDataSearchAdapterConfig };
		}
		if (row.adapter_key === TWITTER_API_IO_SEARCH_ADAPTER_KEY) {
			if (!this.config.twitterApiIo.apiKey) throw new Error(`${prefix} requires TWITTERAPI_IO_API_KEY`);
			if (!Array.isArray(stored.handles) || stored.handles.length === 0) throw new Error(`${prefix} handles must be a non-empty string array`);
			return { ...base, config: { apiKey: this.config.twitterApiIo.apiKey, endpoint: requiredString(stored.endpoint, 'endpoint', prefix), handles: stored.handles.map((h) => requiredString(h, 'handles', prefix)), includeReplies: requiredBool(stored.includeReplies, 'includeReplies', prefix), initializationAt: row.initialized_at, maxPages: boundedInteger(stored.maxPages, 'maxPages', 1, Number.MAX_SAFE_INTEGER, prefix), overlapSeconds: boundedInteger(stored.overlapSeconds, 'overlapSeconds', 0, Number.MAX_SAFE_INTEGER, prefix), providerStateKey: row.source_id } satisfies TwitterApiIoSearchAdapterConfig };
		}
		if (row.adapter_key === X_OFFICIAL_USER_ADAPTER_KEY) {
			if (!this.config.xOfficial.bearerToken) throw new Error(`${prefix} requires X_API_BEARER_TOKEN`);
			return { ...base, config: { bearerToken: this.config.xOfficial.bearerToken, endpoint: requiredString(stored.endpoint, 'endpoint', prefix), includeReplies: requiredBool(stored.includeReplies, 'includeReplies', prefix), initializationAt: row.initialized_at, maxPages: boundedInteger(stored.maxPages, 'maxPages', 1, Number.MAX_SAFE_INTEGER, prefix), providerStateKey: row.source_id, userId: stringValue(stored.userId), userName: requiredString(stored.userName, 'userName', prefix) } satisfies XOfficialUserAdapterConfig };
		}
		throw new Error(`Unsupported v2 connector ${row.source_id}: ${row.provider_key}/${row.adapter_key}`);
	}
}

function parseMaxPollMinutes(value: unknown, basePollSeconds: number, prefix: string): number {
	const seconds = boundedInteger(value, 'maxPollIntervalSeconds', 1, Number.MAX_SAFE_INTEGER, prefix);
	if (seconds % 60 !== 0) throw new Error(`${prefix} maxPollIntervalSeconds must use whole minutes`);
	if (seconds < basePollSeconds) throw new Error(`${prefix} maxPollIntervalSeconds must be >= poll_interval_seconds`);
	return seconds / 60;
}

function parseRouteFilter(raw: string, prefix: string): SourceRouteFilter | null {
	const parsed = jsonObject(raw, `${prefix} route filter`);
	const inc = parsed.includeKeywords ?? parsed.include_keywords;
	const exc = parsed.excludeKeywords ?? parsed.exclude_keywords;
	const noRt = parsed.excludeRetweets ?? parsed.exclude_retweets;
	const includeKeywords = inc !== undefined ? keywordList(inc, 'includeKeywords', prefix) : undefined;
	const excludeKeywords = exc !== undefined ? keywordList(exc, 'excludeKeywords', prefix) : undefined;
	if (noRt !== undefined && typeof noRt !== 'boolean') throw new Error(`${prefix} route filter excludeRetweets must be boolean`);
	if (!includeKeywords && !excludeKeywords && noRt === undefined) return null;
	return { ...(includeKeywords ? { includeKeywords } : {}), ...(excludeKeywords ? { excludeKeywords } : {}), ...(noRt !== undefined ? { excludeRetweets: noRt } : {}) };
}

function keywordList(value: unknown, name: string, prefix: string): string[] | undefined {
	if (!Array.isArray(value)) throw new Error(`${prefix} route filter ${name} must be a string array`);
	const list = value.map((v) => requiredString(v, name, prefix));
	return list.length > 0 ? list : undefined;
}

function requiredBool(value: unknown, name: string, prefix: string): boolean {
	if (typeof value !== 'boolean') throw new Error(`${prefix} ${name} must be boolean`);
	return value;
}
