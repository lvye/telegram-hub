import type {
	SourceCursorCheckpoint,
	SourceCursorCheckpointProgress,
	SourceCursorCheckpointRequest,
	SourceCursorCheckpointStore,
	SourceProviderMetadataStore,
} from '../ingestion/source-cursor-checkpoint';
import type { IngestionRepository } from './ingestion-repository';

export class D1SourceCheckpointStore implements SourceCursorCheckpointStore, SourceProviderMetadataStore {
	constructor(private readonly repository: IngestionRepository) {}

	getOrCreate(request: SourceCursorCheckpointRequest): Promise<SourceCursorCheckpoint> {
		return this.repository.getOrCreateSourceProviderState(
			request.identityNamespace,
			request.checkpointKey,
			request.fallbackInitializedAt,
			request.overlapSeconds,
			request.bootstrapUserName,
		);
	}

	commit(
		identityNamespace: string,
		checkpointKey: string,
		previous: SourceCursorCheckpoint,
		progress: SourceCursorCheckpointProgress,
		updatedAt: number,
	): Promise<void> {
		return this.repository.updateSourceIngestionProgress(
			identityNamespace,
			checkpointKey,
			previous,
			progress,
			updatedAt,
		);
	}

	getMetadata(sourceId: string): Promise<Record<string, unknown>> {
		return this.repository.getSourceProviderMetadata(sourceId);
	}

	mergeMetadata(
		sourceId: string,
		metadata: Record<string, unknown>,
		updatedAt: number,
	): Promise<void> {
		return this.repository.mergeSourceProviderMetadata(sourceId, metadata, updatedAt);
	}
}

export { D1SourceCheckpointStore as D1TwitterApiIoCheckpointStore };
