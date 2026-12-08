export interface SourceCursorCheckpoint {
	highWaterExternalId: string | null;
	initializedAt: number;
	lastSuccessfulPollAt: number | null;
	nextCursor: string | null;
	pendingHighWaterExternalId: string | null;
}

export interface SourceCursorCheckpointProgress {
	highWaterExternalId: string | null;
	nextCursor: string | null;
	pendingHighWaterExternalId: string | null;
}

export interface SourceCursorCheckpointRequest {
	identityNamespace: string;
	checkpointKey: string;
	fallbackInitializedAt: number;
	overlapSeconds: number;
	bootstrapUserName: string | null;
}

export interface SourceCursorCheckpointStore {
	getOrCreate(request: SourceCursorCheckpointRequest): Promise<SourceCursorCheckpoint>;
	commit(
		identityNamespace: string,
		checkpointKey: string,
		previous: SourceCursorCheckpoint,
		progress: SourceCursorCheckpointProgress,
		updatedAt: number,
	): Promise<void>;
}

export interface SourceProviderMetadataStore {
	getMetadata(sourceId: string): Promise<Record<string, unknown>>;
	mergeMetadata(
		sourceId: string,
		metadata: Record<string, unknown>,
		updatedAt: number,
	): Promise<void>;
}
