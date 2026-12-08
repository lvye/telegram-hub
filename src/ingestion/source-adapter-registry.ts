import type {
	IngestionBatch,
	SourceAdapter,
	SourceAdapterContext,
	SourceDefinition,
} from '../domain/ingestion';

interface RegisteredSourceAdapter {
	load(source: SourceDefinition, context: SourceAdapterContext): Promise<IngestionBatch>;
}

export class SourceAdapterRegistry {
	private readonly adapters = new Map<string, RegisteredSourceAdapter>();

	register<TConfig>(adapter: SourceAdapter<TConfig>): this {
		if (!adapter.key.trim()) throw new Error('Source adapter key must not be empty');
		if (this.adapters.has(adapter.key)) {
			throw new Error(`Source adapter already registered: ${adapter.key}`);
		}

		this.adapters.set(adapter.key, {
			load: (source, context) => adapter.load({
				...source,
				config: adapter.decodeConfig(source.config),
			}, context),
		});
		return this;
	}

	async load(
		source: SourceDefinition,
		context: SourceAdapterContext,
	): Promise<IngestionBatch> {
		validateSourceDefinition(source);
		const adapter = this.adapters.get(source.adapterKey);
		if (!adapter) {
			throw new Error(
				`Unknown source adapter ${source.adapterKey} for source ${source.sourceId}`,
			);
		}
		return adapter.load(source, context);
	}
}

export function validateSourceDefinition(source: SourceDefinition): void {
	assertNonEmpty(source.sourceId, 'sourceId');
	assertNonEmpty(source.adapterKey, 'adapterKey');
	assertNonEmpty(source.identityNamespace, 'identityNamespace');
	assertNonEmpty(source.destinationKey, 'destinationKey');
	if (source.routes !== undefined) {
		if (source.routes.length === 0) {
			throw new Error(`Source ${source.sourceId} routes must not be empty`);
		}
		const seenDestinations = new Set<string>();
		for (const route of source.routes) {
			assertNonEmpty(route.destinationKey, 'route destinationKey');
			const normalized = route.destinationKey.trim().toLowerCase().replaceAll('_', '-');
			if (seenDestinations.has(normalized)) {
				throw new Error(`Duplicate route destination ${route.destinationKey} for source ${source.sourceId}`);
			}
			seenDestinations.add(normalized);
		}
	}
	if (!Number.isInteger(source.pollEveryMinutes) || source.pollEveryMinutes <= 0) {
		throw new Error(
			`Source ${source.sourceId} pollEveryMinutes must be a positive integer`,
		);
	}
	if (
		source.maxPollEveryMinutes !== undefined
		&& (!Number.isInteger(source.maxPollEveryMinutes) || source.maxPollEveryMinutes < source.pollEveryMinutes)
	) {
		throw new Error(
			`Source ${source.sourceId} maxPollEveryMinutes must be an integer >= pollEveryMinutes`,
		);
	}
}

function assertNonEmpty(value: string, name: string): void {
	if (typeof value !== 'string' || !value.trim()) {
		throw new Error(`Source ${name} must not be empty`);
	}
}
