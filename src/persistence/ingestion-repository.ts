import type { CanonicalItem, ProviderUsage } from '../domain/ingestion';
import type {
	SourceCursorCheckpoint,
	SourceCursorCheckpointProgress,
} from '../ingestion/source-cursor-checkpoint';
import type { SourceHttpCacheStore } from '../ingestion/source-http-cache';

export interface ResolvedItemCandidate {
	externalId: string;
	itemId: number;
}

export interface RouteNewItemsTarget {
	destinationKey: string;
	items: CanonicalItem[];
}

export interface RouteExistingItemsTarget {
	destinationKey: string;
	candidates: ResolvedItemCandidate[];
}

export interface IngestionRepository extends SourceHttpCacheStore {
	recordProviderUsage(
		sourceId: string,
		usage: ProviderUsage[],
		now?: number,
	): Promise<void>;
	getSourceProviderMetadata(sourceId: string): Promise<Record<string, unknown>>;
	mergeSourceProviderMetadata(
		sourceId: string,
		metadata: Record<string, unknown>,
		now?: number,
	): Promise<void>;
	resolveExistingItems(
		identityNamespace: string,
		candidates: Array<Pick<CanonicalItem, 'externalId' | 'identityAliases'>>,
	): Promise<ResolvedItemCandidate[]>;
	upsertItems(
		identityNamespace: string,
		destination: string | readonly RouteNewItemsTarget[],
		items: CanonicalItem[],
		now?: number,
		sourceId?: string,
	): Promise<number>;
	observeAndEnsureDeliveries(
		destination: string | readonly RouteExistingItemsTarget[],
		candidates: ResolvedItemCandidate[],
		now?: number,
		sourceId?: string,
	): Promise<number>;
	getOrCreateSourceProviderState(
		identityNamespace: string,
		checkpointKey: string,
		fallbackInitializedAt: number,
		overlapSeconds?: number,
		bootstrapUserName?: string | null,
	): Promise<SourceCursorCheckpoint>;
	updateSourceIngestionProgress(
		identityNamespace: string,
		checkpointKey: string,
		previous: SourceCursorCheckpoint,
		progress: SourceCursorCheckpointProgress,
		now?: number,
	): Promise<void>;
}
