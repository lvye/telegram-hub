export interface TwitterApiIoCheckpoint {
	highWaterExternalId: string | null;
	initializedAt: number;
	lastSuccessfulPollAt: number | null;
	metadata?: Record<string, unknown>;
	nextCursor: string | null;
	pendingHighWaterExternalId: string | null;
}

export interface TwitterApiIoCheckpointProgress {
	highWaterExternalId: string | null;
	nextCursor: string | null;
	pendingHighWaterExternalId: string | null;
}

export interface TwitterApiIoCheckpointRequest {
	identityNamespace: string;
	checkpointKey: string;
	fallbackInitializedAt: number;
	overlapSeconds: number;
	bootstrapUserName: string | null;
}

export interface TwitterApiIoCheckpointStore {
	getOrCreate(request: TwitterApiIoCheckpointRequest): Promise<TwitterApiIoCheckpoint>;
	commit(ns: string, key: string, previous: TwitterApiIoCheckpoint, progress: TwitterApiIoCheckpointProgress, updatedAt: number): Promise<void>;
}

export interface SourceProviderMetadataStore {
	getMetadata(sourceId: string): Promise<Record<string, unknown>>;
	mergeMetadata(sourceId: string, metadata: Record<string, unknown>, updatedAt: number): Promise<void>;
}

export interface SourceHttpCacheEntry { etag: string | null; lastModified: string | null; }
export interface SourceHttpCacheStore {
	getSourceHttpCache(sourceId: string): Promise<SourceHttpCacheEntry>;
	setSourceHttpCache(sourceId: string, entry: SourceHttpCacheEntry, updatedAt?: number): Promise<void>;
}

export const EMPTY_SOURCE_HTTP_CACHE_ENTRY: SourceHttpCacheEntry = { etag: null, lastModified: null };
