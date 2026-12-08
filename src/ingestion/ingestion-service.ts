import type {
	CanonicalItem,
	IngestionBatch,
	IngestionOptions,
	SourceDefinition,
	SourceRouteDefinition,
	SourceRouteFilter,
} from '../domain/ingestion';
import type {
	IngestionRepository,
	ResolvedItemCandidate,
} from '../persistence/ingestion-repository';
import { SourceAdapterRegistry } from './source-adapter-registry';
import { SourceIngestionLimitError } from './source-ingestion-limit-error';

export interface SourceIngestionResult {
	discovered: number;
	routedExisting: number;
	deliveriesCreated: number;
	paginationComplete?: boolean;
}

export class IngestionService {
	constructor(
		private readonly repository: IngestionRepository,
		private readonly adapters: SourceAdapterRegistry,
	) {}

	async ingest(
		source: SourceDefinition,
		options: IngestionOptions,
		scheduledAt: number,
		runId: string,
	): Promise<SourceIngestionResult> {
		const startedAt = Date.now();
		try {
			const batch = await this.adapters.load(source, {
				options,
				runId,
				scheduledAt,
			});
			await this.repository.recordProviderUsage(
				source.sourceId,
				batch.telemetry.usage ?? [],
				scheduledAt,
			);
			validateBatch(batch, source.sourceId, options.maxItemsPerSource);
			if (batch.items.length > options.maxCandidatesPerSource) {
				throw SourceIngestionLimitError.candidates(
					source.sourceId,
					batch.items.length,
					options.maxCandidatesPerSource,
				);
			}
			const uniqueItems = deduplicateItems(batch.items);
			const identityAliases = new Set(uniqueItems.flatMap((item) => [
				item.externalId,
				...(item.identityAliases ?? []),
			]));
			if (identityAliases.size > options.maxIdentityAliasesPerSource) {
				throw SourceIngestionLimitError.aliases(
					source.sourceId,
					identityAliases.size,
					options.maxIdentityAliasesPerSource,
				);
			}
			const resolvedItems = await this.repository.resolveExistingItems(
				source.identityNamespace,
				uniqueItems,
			);
			const resolvedByExternalId = new Map(resolvedItems.map((item) => [
				item.externalId,
				item,
			]));
			const unseenItems = uniqueItems
				.filter((item) => !resolvedByExternalId.has(item.externalId))
				.sort((left, right) => (left.publishedAt ?? 0) - (right.publishedAt ?? 0));
			const items = unseenItems.slice(0, batch.itemLimit);
			const knownItems = uniqueItems.filter((item) => (
				resolvedByExternalId.has(item.externalId)
			));
			const resolvedDeliveryCandidates = knownItems.flatMap((item) => {
				const resolved = resolvedByExternalId.get(item.externalId);
				return resolved ? [resolved] : [];
			});

			const routes = effectiveRoutes(source);
			const newRouteTargets = routes.map((route) => ({
				destinationKey: route.destinationKey,
				items: route.filter
					? items.filter((item) => matchesRouteFilter(item, route.filter!))
					: items,
			}));
			const knownByExternalId = new Map(knownItems.map((item) => [item.externalId, item]));
			const existingRouteTargets = routes.map((route) => ({
				destinationKey: route.destinationKey,
				candidates: route.filter
					? resolvedDeliveryCandidates.filter((candidate) => (
						matchesKnownCandidateFilter(candidate, knownByExternalId, route.filter!)
					))
					: resolvedDeliveryCandidates,
			}));

			const newDeliveries = await this.repository.upsertItems(
				source.identityNamespace,
				newRouteTargets,
				items,
				scheduledAt,
				source.sourceId,
			);
			const routedExisting = await this.repository.observeAndEnsureDeliveries(
				existingRouteTargets,
				resolvedDeliveryCandidates,
				scheduledAt,
				source.sourceId,
			);
			const remainingUnseen = unseenItems.length - items.length;
			let checkpointCommitted = false;
			if (batch.checkpoint && remainingUnseen === 0) {
				await batch.checkpoint.commit(scheduledAt);
				checkpointCommitted = true;
			}

			if (
				items.length > 0
				|| remainingUnseen > 0
				|| routedExisting > 0
				|| batch.telemetry.paginationComplete === false
			) {
				console.info({
					event: 'source_ingested',
					runId,
					sourceId: source.sourceId,
					sourceKey: source.identityNamespace,
					adapterKey: source.adapterKey,
					provider: batch.telemetry.provider,
					discovered: items.length,
					deliveriesCreated: newDeliveries + routedExisting,
					remainingUnseen,
					routedExisting,
					checkpointCommitted,
					paginationComplete: batch.telemetry.paginationComplete,
					paginationStopReason: batch.telemetry.paginationStopReason,
					providerRequestCount: sumUsage(batch.telemetry.usage, 'requestCount'),
					providerResourceCount: sumUsage(batch.telemetry.usage, 'resourceCount'),
					providerEstimatedCostUsdMicros: estimatedCostUsdMicros(
						batch.telemetry.usage,
					),
					elapsedMs: Date.now() - startedAt,
				});
			}
			if (batch.telemetry.initialization) {
				console.info({
					event: 'source_provider_initialized',
					runId,
					sourceId: source.sourceId,
					sourceKey: source.identityNamespace,
					adapterKey: source.adapterKey,
					provider: batch.telemetry.provider,
					...batch.telemetry.initialization,
				});
			}

			return {
				discovered: items.length,
				routedExisting,
				deliveriesCreated: newDeliveries + routedExisting,
				paginationComplete: batch.telemetry.paginationComplete,
			};
		} catch (error) {
			console.error({
				event: 'source_ingestion_failed',
				runId,
				sourceId: source.sourceId,
				sourceKey: source.identityNamespace,
				adapterKey: source.adapterKey,
				elapsedMs: Date.now() - startedAt,
				error: errorMessage(error),
			});
			throw error;
		}
	}
}

function effectiveRoutes(source: SourceDefinition): SourceRouteDefinition[] {
	return source.routes && source.routes.length > 0
		? source.routes
		: [{ destinationKey: source.destinationKey }];
}

function matchesKnownCandidateFilter(
	candidate: ResolvedItemCandidate,
	knownByExternalId: ReadonlyMap<string, CanonicalItem>,
	filter: SourceRouteFilter,
): boolean {
	const item = knownByExternalId.get(candidate.externalId);
	return item ? matchesRouteFilter(item, filter) : true;
}

export function matchesRouteFilter(item: CanonicalItem, filter: SourceRouteFilter): boolean {
	if (filter.excludeRetweets && isRetweetItem(item)) {
		return false;
	}
	const haystack = [item.title, item.description, item.author]
		.filter((part): part is string => typeof part === 'string' && part.length > 0)
		.join('\n')
		.toLowerCase();

	if (filter.excludeKeywords && filter.excludeKeywords.length > 0) {
		if (filter.excludeKeywords.some((keyword) => haystack.includes(keyword.toLowerCase()))) {
			return false;
		}
	}
	if (filter.includeKeywords && filter.includeKeywords.length > 0) {
		if (!filter.includeKeywords.some((keyword) => haystack.includes(keyword.toLowerCase()))) {
			return false;
		}
	}
	return true;
}

function isRetweetItem(item: CanonicalItem): boolean {
	if (item.metadata?.isRetweet === true) return true;
	const title = (item.title ?? '').trim();
	return /^RT @[^:]+:/u.test(title);
}

function validateBatch(
	batch: Awaited<ReturnType<SourceAdapterRegistry['load']>>,
	sourceId: string,
	maxItemsPerSource: number,
): void {
	if (!Number.isInteger(batch.itemLimit) || batch.itemLimit <= 0) {
		throw new Error(`Source ${sourceId} itemLimit must be a positive integer`);
	}
	if (batch.itemLimit > maxItemsPerSource) {
		throw new Error(
			`Source ${sourceId} itemLimit ${batch.itemLimit} exceeds configured maximum `
			+ maxItemsPerSource,
		);
	}
}

function deduplicateItems(items: CanonicalItem[]): CanonicalItem[] {
	const unique: CanonicalItem[] = [];
	const seenAliases = new Set<string>();
	for (const item of items) {
		const aliases = [item.externalId, ...(item.identityAliases ?? [])];
		if (aliases.some((alias) => seenAliases.has(alias))) continue;
		unique.push(item);
		for (const alias of aliases) seenAliases.add(alias);
	}

	return unique;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function sumUsage(
	usage: IngestionBatch['telemetry']['usage'],
	key: 'requestCount' | 'resourceCount',
): number {
	return (usage ?? []).reduce((sum, entry) => sum + entry[key], 0);
}

function estimatedCostUsdMicros(usage: IngestionBatch['telemetry']['usage']): number {
	return (usage ?? []).reduce((sum, entry) => (
		sum + entry.billableUnitCount * entry.unitPriceUsdMicros
	), 0);
}
