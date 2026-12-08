export type ParserName = 'it-home' | 'twitter';

export interface ParsedFeedItem {
	guid: string;
	title: string;
	description: string;
	formattedDescription?: string;
	link: string;
	pubDate: string | null;
	author?: string;
	image?: string | null;
	imageCandidates?: string[];
}

export interface CanonicalItem {
	externalId: string;
	identityAliases?: string[];
	title: string | null;
	description: string | null;
	link: string | null;
	author: string | null;
	imageUrl: string | null;
	publishedAt: number | null;
	metadata?: Record<string, unknown>;
}

export interface SourceRouteFilter { includeKeywords?: string[]; excludeKeywords?: string[]; excludeRetweets?: boolean; }
export interface SourceRouteDefinition { destinationKey: string; filter?: SourceRouteFilter; destinationConfigured?: boolean; }

export interface SourceDefinition<TConfig = unknown> {
	sourceId: string;
	adapterKey: string;
	identityNamespace: string;
	destinationKey: string;
	routes?: SourceRouteDefinition[];
	pollEveryMinutes: number;
	maxPollEveryMinutes?: number;
	config: TConfig;
}

export interface SourceCatalog {
	get(sourceId: string): Promise<SourceDefinition | null>;
	list(): Promise<SourceDefinition[]>;
}

export interface IngestionJob { version: 1; sourceId: string; queueToken: string; scheduledAt: number; }
export interface SourceAdapterContext { options: IngestionOptions; runId: string; scheduledAt: number; }
export interface IngestionCheckpointCommit { commit(updatedAt: number): Promise<void>; }

export interface IngestionOptions {
	feedTimeoutMs: number;
	maxFeedBytes: number;
	maxCandidatesPerSource: number;
	maxIdentityAliasesPerSource: number;
	maxItemsPerSource: number;
}

export interface ProviderUsage {
	operationKey: string;
	providerKey: string;
	requestCount: number;
	resourceCount: number;
	billableUnitCount: number;
	unitPriceUsdMicros: number;
}

export interface IngestionTelemetry {
	provider: string;
	paginationComplete?: boolean;
	paginationStopReason?: string;
	initialization?: Record<string, unknown>;
	usage?: ProviderUsage[];
}

export interface IngestionBatch {
	items: CanonicalItem[];
	itemLimit: number;
	checkpoint: IngestionCheckpointCommit | null;
	telemetry: IngestionTelemetry;
}

export interface SourceAdapter<TConfig = unknown> {
	readonly key: string;
	decodeConfig(config: unknown): TConfig;
	load(source: SourceDefinition<TConfig>, context: SourceAdapterContext): Promise<IngestionBatch>;
}

export class SourceHttpError extends Error {
	constructor(message: string, readonly status: number, readonly retryAfterSeconds: number | null) {
		super(message);
		this.name = 'SourceHttpError';
	}
}

export function parseRetryAfter(value: string | null, now = Date.now()): number | null {
	if (!value) return null;
	const seconds = Number(value);
	if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds);
	const retryAt = Date.parse(value);
	return Number.isFinite(retryAt) ? Math.max(0, Math.ceil((retryAt - now) / 1_000)) : null;
}

export class SourceIngestionLimitError extends Error {
	constructor(readonly code: 'SOURCE_CANDIDATE_LIMIT_EXCEEDED' | 'SOURCE_IDENTITY_ALIAS_LIMIT_EXCEEDED', message: string) {
		super(message);
		this.name = 'SourceIngestionLimitError';
	}
	static candidates(sourceId: string, count: number, limit: number): SourceIngestionLimitError {
		return new SourceIngestionLimitError('SOURCE_CANDIDATE_LIMIT_EXCEEDED', `Source ${sourceId} returned ${count} candidates; limit is ${limit}`);
	}
	static aliases(sourceId: string, count: number, limit: number): SourceIngestionLimitError {
		return new SourceIngestionLimitError('SOURCE_IDENTITY_ALIAS_LIMIT_EXCEEDED', `Source ${sourceId} returned ${count} identity aliases; limit is ${limit}`);
	}
}
