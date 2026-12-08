import { normalizeDestinationKey } from '../config';
import type { IngestionBatch, SourceAdapter, SourceAdapterContext, SourceDefinition } from '../domain/ingestion';
import { requiredString } from '../utils/text';

export class SourceAdapterRegistry {
	private readonly adapters = new Map<string, (source: SourceDefinition, context: SourceAdapterContext) => Promise<IngestionBatch>>();

	register<TConfig>(adapter: SourceAdapter<TConfig>): this {
		if (!adapter.key.trim()) throw new Error('Source adapter key must not be empty');
		if (this.adapters.has(adapter.key)) throw new Error(`Source adapter already registered: ${adapter.key}`);
		this.adapters.set(adapter.key, (source, context) => adapter.load({ ...source, config: adapter.decodeConfig(source.config) }, context));
		return this;
	}

	async load(source: SourceDefinition, context: SourceAdapterContext): Promise<IngestionBatch> {
		validateSourceDefinition(source);
		const load = this.adapters.get(source.adapterKey);
		if (!load) throw new Error(`Unknown source adapter ${source.adapterKey} for source ${source.sourceId}`);
		return load(source, context);
	}
}

export function validateSourceDefinition(source: SourceDefinition): void {
	requiredString(source.sourceId, 'sourceId', 'Source');
	requiredString(source.adapterKey, 'adapterKey', 'Source');
	requiredString(source.identityNamespace, 'identityNamespace', 'Source');
	requiredString(source.destinationKey, 'destinationKey', 'Source');
	if (source.routes !== undefined) {
		if (source.routes.length === 0) throw new Error(`Source ${source.sourceId} routes must not be empty`);
		const seen = new Set<string>();
		for (const route of source.routes) {
			requiredString(route.destinationKey, 'route destinationKey', 'Source');
			const key = normalizeDestinationKey(route.destinationKey);
			if (seen.has(key)) throw new Error(`Duplicate route destination ${route.destinationKey} for source ${source.sourceId}`);
			seen.add(key);
		}
	}
	if (!Number.isInteger(source.pollEveryMinutes) || source.pollEveryMinutes <= 0) {
		throw new Error(`Source ${source.sourceId} pollEveryMinutes must be a positive integer`);
	}
	if (source.maxPollEveryMinutes !== undefined && (!Number.isInteger(source.maxPollEveryMinutes) || source.maxPollEveryMinutes < source.pollEveryMinutes)) {
		throw new Error(`Source ${source.sourceId} maxPollEveryMinutes must be an integer >= pollEveryMinutes`);
	}
}
