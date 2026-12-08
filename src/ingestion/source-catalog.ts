import {
	resolveDestinationConfig,
	type AppConfig,
	type NitterUserAdapterConfig,
	type RssSourceAdapterConfig,
	type TwitterApiIoSearchAdapterConfig,
	type TwitterApiIoUserAdapterConfig,
	type XOfficialUserAdapterConfig,
} from '../config';
import type {
	SourceCatalog,
	SourceDefinition,
	SourceRouteDefinition,
	SourceRouteFilter,
} from '../domain/ingestion';
import { NITTER_USER_ADAPTER_KEY } from './nitter-source-adapter';
import { RSS_SOURCE_ADAPTER_KEY } from './rss-source-adapter';
import { TWITTER_API_IO_USER_ADAPTER_KEY } from './twitter-api-source-adapter';
import { TWITTER_API_IO_SEARCH_ADAPTER_KEY } from './twitterapi-io-search-source-adapter';
import { X_OFFICIAL_USER_ADAPTER_KEY } from './x-official-source-adapter';

interface ConnectorRow {
	source_id: string;
	adapter_key: string;
	identity_namespace: string;
	destination_key: string;
	destination_config_json: string;
	destination_secret_ref: string | null;
	route_filter_json: string;
	poll_interval_seconds: number;
	provider_key: string;
	config_json: string;
	initialized_at: number;
}

export class D1SourceCatalog implements SourceCatalog {
	constructor(
		private readonly db: D1Database,
		private readonly config: AppConfig,
		private readonly env: Partial<Record<string, unknown>> = {},
	) {}

	async get(sourceId: string): Promise<SourceDefinition | null> {
		const result = await this.db.prepare(`${sourceCatalogSelect()}
				AND connectors.connector_key = ?
			ORDER BY destinations.destination_key
		`).bind(sourceId).all<ConnectorRow>();
		if (result.results.length === 0) return null;
		return this.sourceDefinition(result.results);
	}

	async list(): Promise<SourceDefinition[]> {
		const result = await this.db.prepare(`${sourceCatalogSelect()}
			ORDER BY connectors.connector_key, destinations.destination_key
		`).all<ConnectorRow>();

		const grouped = new Map<string, ConnectorRow[]>();
		for (const row of result.results) {
			const group = grouped.get(row.source_id) ?? [];
			group.push(row);
			grouped.set(row.source_id, group);
		}
		return [...grouped.values()].map((rows) => this.sourceDefinition(rows));
	}

	private sourceDefinition(rows: ConnectorRow[]): SourceDefinition {
		const row = rows[0]!;
		if (row.poll_interval_seconds % 60 !== 0) {
			throw new Error(`Connector ${row.source_id} poll interval must use whole minutes`);
		}
		const stored = jsonObject(row.config_json, `connector ${row.source_id}`);
		const maxPollEveryMinutes = parseMaxPollMinutes(
			stored.maxPollIntervalSeconds ?? stored.max_poll_interval_seconds,
			row.poll_interval_seconds,
			row.source_id,
		);
		const routes: SourceRouteDefinition[] = rows.map((routeRow) => {
			const filter = parseRouteFilter(routeRow.route_filter_json, row.source_id);
			const destinationConfigured = resolveDestinationConfig(this.config, this.env, {
				destinationKey: routeRow.destination_key,
				configJson: routeRow.destination_config_json,
				secretRef: routeRow.destination_secret_ref,
			}) !== null;
			return {
				destinationKey: routeRow.destination_key,
				...(filter ? { filter } : {}),
				destinationConfigured,
			};
		});
		const base = {
			sourceId: row.source_id,
			adapterKey: row.adapter_key,
			identityNamespace: row.identity_namespace,
			destinationKey: routes[0]!.destinationKey,
			routes,
			pollEveryMinutes: row.poll_interval_seconds / 60,
			...(maxPollEveryMinutes !== null ? { maxPollEveryMinutes } : {}),
		};

		if (row.adapter_key === RSS_SOURCE_ADAPTER_KEY) {
			return {
				...base,
				config: {
					url: requiredString(stored.url, 'url', row.source_id),
					parser: requiredString(stored.parser, 'parser', row.source_id),
					identityStrategy: requiredString(
						stored.identityStrategy,
						'identityStrategy',
						row.source_id,
					),
				} as RssSourceAdapterConfig,
			};
		}
		if (row.adapter_key === NITTER_USER_ADAPTER_KEY) {
			const userName = requiredString(stored.userName, 'userName', row.source_id);
			const baseUrl = requiredString(stored.baseUrl, 'baseUrl', row.source_id);
			return {
				...base,
				config: {
					feedUrl: nitterFeedUrl(baseUrl, userName),
					userName,
					includeReplies: Boolean(stored.includeReplies),
					providerStateKey: row.source_id,
					initializationAt: row.initialized_at,
				} satisfies NitterUserAdapterConfig,
			};
		}
		if (row.adapter_key === TWITTER_API_IO_USER_ADAPTER_KEY) {
			if (!this.config.twitterApiIo.apiKey) {
				throw new Error(`Connector ${row.source_id} requires TWITTERAPI_IO_API_KEY`);
			}
			return {
				...base,
				config: {
					apiKey: this.config.twitterApiIo.apiKey,
					bootstrapUserName: optionalString(stored.userName) ?? undefined,
					endpoint: requiredString(stored.endpoint, 'endpoint', row.source_id),
					includeReplies: Boolean(stored.includeReplies),
					initializationAt: row.initialized_at,
					maxPages: requiredInteger(stored.maxPages, 'maxPages', row.source_id),
					providerStateKey: row.source_id,
					userId: optionalString(stored.userId),
					userName: optionalString(stored.userName),
				} satisfies TwitterApiIoUserAdapterConfig,
			};
		}
		if (row.adapter_key === TWITTER_API_IO_SEARCH_ADAPTER_KEY) {
			if (!this.config.twitterApiIo.apiKey) {
				throw new Error(`Connector ${row.source_id} requires TWITTERAPI_IO_API_KEY`);
			}
			return {
				...base,
				config: {
					apiKey: this.config.twitterApiIo.apiKey,
					endpoint: requiredString(stored.endpoint, 'endpoint', row.source_id),
					handles: requiredStringArray(stored.handles, 'handles', row.source_id),
					includeReplies: requiredBoolean(
						stored.includeReplies,
						'includeReplies',
						row.source_id,
					),
					initializationAt: row.initialized_at,
					maxPages: requiredInteger(stored.maxPages, 'maxPages', row.source_id),
					overlapSeconds: requiredNonNegativeInteger(
						stored.overlapSeconds,
						'overlapSeconds',
						row.source_id,
					),
					providerStateKey: row.source_id,
				} satisfies TwitterApiIoSearchAdapterConfig,
			};
		}
		if (row.adapter_key === X_OFFICIAL_USER_ADAPTER_KEY) {
			if (!this.config.xOfficial.bearerToken) {
				throw new Error(`Connector ${row.source_id} requires X_API_BEARER_TOKEN`);
			}
			return {
				...base,
				config: {
					bearerToken: this.config.xOfficial.bearerToken,
					endpoint: requiredString(stored.endpoint, 'endpoint', row.source_id),
					includeReplies: requiredBoolean(
						stored.includeReplies,
						'includeReplies',
						row.source_id,
					),
					initializationAt: row.initialized_at,
					maxPages: requiredInteger(stored.maxPages, 'maxPages', row.source_id),
					providerStateKey: row.source_id,
					userId: optionalString(stored.userId),
					userName: requiredString(stored.userName, 'userName', row.source_id),
				} satisfies XOfficialUserAdapterConfig,
			};
		}
		throw new Error(
			`Unsupported v2 connector ${row.source_id}: ${row.provider_key}/${row.adapter_key}`,
		);
	}
}

function sourceCatalogSelect(): string {
	return `
		SELECT
			connectors.connector_key AS source_id,
			connectors.adapter_key,
			sources.identity_namespace,
			destinations.destination_key,
			destinations.config_json AS destination_config_json,
			destinations.secret_ref AS destination_secret_ref,
			routes.filter_json AS route_filter_json,
			connectors.poll_interval_seconds,
			connectors.provider_key,
			connectors.config_json,
			COALESCE(checkpoints.initialized_at, sources.created_at) AS initialized_at
		FROM source_connectors AS connectors
		JOIN sources ON sources.id = connectors.source_id
		JOIN source_routes AS routes ON routes.source_id = sources.id
		JOIN destinations ON destinations.id = routes.destination_id
		LEFT JOIN source_connector_checkpoints AS checkpoints
			ON checkpoints.connector_id = connectors.id
		WHERE connectors.status = 'active'
			AND sources.status = 'active'
			AND routes.status = 'active'
			AND destinations.status = 'active'
	`;
}

function parseMaxPollMinutes(
	value: unknown,
	basePollSeconds: number,
	sourceId: string,
): number | null {
	if (value === undefined || value === null) return null;
	const seconds = requiredInteger(value, 'maxPollIntervalSeconds', sourceId);
	if (seconds % 60 !== 0) {
		throw new Error(`Connector ${sourceId} maxPollIntervalSeconds must use whole minutes`);
	}
	if (seconds < basePollSeconds) {
		throw new Error(`Connector ${sourceId} maxPollIntervalSeconds must be >= poll_interval_seconds`);
	}
	return seconds / 60;
}

function parseRouteFilter(raw: string, sourceId: string): SourceRouteFilter | null {
	const parsed = jsonObject(raw, `connector ${sourceId} route filter`);
	const includeRaw = parsed.includeKeywords ?? parsed.include_keywords;
	const excludeRaw = parsed.excludeKeywords ?? parsed.exclude_keywords;
	const excludeRetweetsRaw = parsed.excludeRetweets ?? parsed.exclude_retweets;

	const includeKeywords = includeRaw !== undefined
		? optionalKeywordList(includeRaw, 'includeKeywords', sourceId)
		: undefined;
	const excludeKeywords = excludeRaw !== undefined
		? optionalKeywordList(excludeRaw, 'excludeKeywords', sourceId)
		: undefined;
	let excludeRetweets: boolean | undefined;
	if (excludeRetweetsRaw !== undefined) {
		if (typeof excludeRetweetsRaw !== 'boolean') {
			throw new Error(`Connector ${sourceId} route filter excludeRetweets must be boolean`);
		}
		excludeRetweets = excludeRetweetsRaw;
	}

	if (!includeKeywords && !excludeKeywords && excludeRetweets === undefined) {
		return null;
	}
	return {
		...(includeKeywords ? { includeKeywords } : {}),
		...(excludeKeywords ? { excludeKeywords } : {}),
		...(excludeRetweets !== undefined ? { excludeRetweets } : {}),
	};
}

function optionalKeywordList(
	value: unknown,
	name: string,
	sourceId: string,
): string[] | undefined {
	if (!Array.isArray(value)) {
		throw new Error(`Connector ${sourceId} route filter ${name} must be a string array`);
	}
	const normalized = value.map((entry) => requiredString(entry, name, sourceId));
	return normalized.length > 0 ? normalized : undefined;
}

function nitterFeedUrl(baseUrl: string, userName: string): string {
	const base = new URL(baseUrl);
	if (!base.pathname.endsWith('/')) base.pathname += '/';
	return new URL(`${encodeURIComponent(userName)}/rss`, base).toString();
}

function jsonObject(value: string, name: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(value);
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error(`${name} config_json must be an object`);
	}
	return parsed as Record<string, unknown>;
}

function requiredString(value: unknown, name: string, sourceId: string): string {
	if (typeof value !== 'string' || !value.trim()) {
		throw new Error(`Connector ${sourceId} ${name} must be a non-empty string`);
	}
	return value.trim();
}

function optionalString(value: unknown): string | null {
	return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function requiredInteger(value: unknown, name: string, sourceId: string): number {
	if (!Number.isInteger(value) || Number(value) <= 0) {
		throw new Error(`Connector ${sourceId} ${name} must be a positive integer`);
	}
	return Number(value);
}

function requiredNonNegativeInteger(
	value: unknown,
	name: string,
	sourceId: string,
): number {
	if (!Number.isInteger(value) || Number(value) < 0) {
		throw new Error(`Connector ${sourceId} ${name} must be a non-negative integer`);
	}
	return Number(value);
}

function requiredBoolean(value: unknown, name: string, sourceId: string): boolean {
	if (typeof value !== 'boolean') {
		throw new Error(`Connector ${sourceId} ${name} must be boolean`);
	}
	return value;
}

function requiredStringArray(value: unknown, name: string, sourceId: string): string[] {
	if (!Array.isArray(value) || value.length === 0) {
		throw new Error(`Connector ${sourceId} ${name} must be a non-empty string array`);
	}
	return value.map((entry) => requiredString(entry, name, sourceId));
}
