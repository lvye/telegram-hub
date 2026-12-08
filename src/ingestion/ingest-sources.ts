import { normalizeDestinationKey, type AppConfig } from '../config';
import type { SourceDefinition } from '../domain/ingestion';
import type { IngestionRepository } from '../persistence/ingestion-repository';
import { D1SourceCheckpointStore } from '../persistence/source-checkpoint-store';
import { NitterUserSourceAdapter } from './nitter-source-adapter';
import { fetchNitterRssOverTls } from './nitter-tls-client';
import { RssSourceAdapter } from './rss-source-adapter';
import {
	SourceAdapterRegistry,
	validateSourceDefinition,
} from './source-adapter-registry';
import { TwitterApiIoUserSourceAdapter } from './twitter-api-source-adapter';
import { TwitterApiIoSearchSourceAdapter } from './twitterapi-io-search-source-adapter';
import { XOfficialUserSourceAdapter } from './x-official-source-adapter';

export function validateRuntimeTopology(
	config: AppConfig,
	sources: SourceDefinition[],
): void {
	const destinationKeys = new Set<string>();
	for (const destination of config.destinations) {
		if (!destination.destinationKey.trim()) {
			throw new Error('Destination key must not be empty');
		}
		if (destinationKeys.has(normalizeDestinationKey(destination.destinationKey))) {
			throw new Error(`Duplicate destination ${destination.destinationKey}`);
		}
		destinationKeys.add(normalizeDestinationKey(destination.destinationKey));
	}

	const sourceIds = new Set<string>();
	for (const source of sources) {
		validateSourceDefinition(source);
		if (sourceIds.has(source.sourceId)) {
			throw new Error(`Duplicate source ${source.sourceId}`);
		}
		sourceIds.add(source.sourceId);
		const routes = source.routes ?? [{ destinationKey: source.destinationKey }];
		for (const route of routes) {
			const configured = route.destinationConfigured
				|| destinationKeys.has(normalizeDestinationKey(route.destinationKey));
			if (!configured) {
				throw new Error(
					`Unknown destination ${route.destinationKey} for source ${source.sourceId}`,
				);
			}
		}
	}
}

export function defaultSourceAdapterRegistry(
	repository: IngestionRepository,
): SourceAdapterRegistry {
	const checkpoints = new D1SourceCheckpointStore(repository);
	return new SourceAdapterRegistry()
		.register(new RssSourceAdapter(repository))
		.register(new NitterUserSourceAdapter(checkpoints, fetchNitterRssOverTls, repository))
		.register(new TwitterApiIoUserSourceAdapter(checkpoints))
		.register(new TwitterApiIoSearchSourceAdapter(checkpoints))
		.register(new XOfficialUserSourceAdapter(checkpoints, checkpoints));
}
