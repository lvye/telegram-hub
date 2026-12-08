import {
	SourceIngestionLimitError,
	type CanonicalItem,
	type IngestionBatch,
	type IngestionOptions,
	type SourceDefinition,
	type SourceRouteDefinition,
	type SourceRouteFilter,
} from '../domain/ingestion';
import type { IngestionRepository, ResolvedItemCandidate } from '../persistence/delivery-repository';
import { errorMessage } from '../utils/text';
import { SourceAdapterRegistry } from './source-adapter-registry';

export interface SourceIngestionResult {
	discovered: number;
	routedExisting: number;
	deliveriesCreated: number;
	paginationComplete?: boolean;
}

export class IngestionService {
	constructor(private readonly repository: IngestionRepository, private readonly adapters: SourceAdapterRegistry) {}

	async ingest(source: SourceDefinition, options: IngestionOptions, scheduledAt: number, runId: string): Promise<SourceIngestionResult> {
		const startedAt = Date.now();
		try {
			const batch = await this.adapters.load(source, { options, runId, scheduledAt });
			await this.repository.recordProviderUsage(source.sourceId, batch.telemetry.usage ?? [], scheduledAt);
			validateBatch(batch, source.sourceId, options.maxItemsPerSource);
			if (batch.items.length > options.maxCandidatesPerSource) {
				throw SourceIngestionLimitError.candidates(source.sourceId, batch.items.length, options.maxCandidatesPerSource);
			}
			const uniqueItems = deduplicateItems(batch.items);
			const identityAliases = new Set(uniqueItems.flatMap((item) => [item.externalId, ...(item.identityAliases ?? [])]));
			if (identityAliases.size > options.maxIdentityAliasesPerSource) {
				throw SourceIngestionLimitError.aliases(source.sourceId, identityAliases.size, options.maxIdentityAliasesPerSource);
			}
			const resolvedItems = await this.repository.resolveExistingItems(source.identityNamespace, uniqueItems);
			const resolvedById = new Map(resolvedItems.map((item) => [item.externalId, item]));
			const unseenItems = uniqueItems.filter((item) => !resolvedById.has(item.externalId)).sort((a, b) => (a.publishedAt ?? 0) - (b.publishedAt ?? 0));
			const items = unseenItems.slice(0, batch.itemLimit);
			const knownItems = uniqueItems.filter((item) => resolvedById.has(item.externalId));
			const resolvedCandidates = knownItems.flatMap((item) => { const r = resolvedById.get(item.externalId); return r ? [r] : []; });

			const routes: SourceRouteDefinition[] = source.routes?.length ? source.routes : [{ destinationKey: source.destinationKey }];
			const newTargets = routes.map((r) => ({ destinationKey: r.destinationKey, items: r.filter ? items.filter((i) => matchesRouteFilter(i, r.filter!)) : items }));
			const knownById = new Map(knownItems.map((item) => [item.externalId, item]));
			const existingTargets = routes.map((r) => ({
				destinationKey: r.destinationKey,
				candidates: r.filter ? resolvedCandidates.filter((c) => matchesKnownFilter(c, knownById, r.filter!)) : resolvedCandidates,
			}));

			const newDeliveries = await this.repository.upsertItems(source.identityNamespace, newTargets, items, scheduledAt, source.sourceId);
			const routedExisting = await this.repository.observeAndEnsureDeliveries(existingTargets, resolvedCandidates, scheduledAt, source.sourceId);
			const remainingUnseen = unseenItems.length - items.length;
			let checkpointCommitted = false;
			if (batch.checkpoint && remainingUnseen === 0) {
				await batch.checkpoint.commit(scheduledAt);
				checkpointCommitted = true;
			}

			if (items.length > 0 || remainingUnseen > 0 || routedExisting > 0 || batch.telemetry.paginationComplete === false) {
				const usage = batch.telemetry.usage ?? [];
				console.info({
					event: 'source_ingested', runId, sourceId: source.sourceId, sourceKey: source.identityNamespace,
					adapterKey: source.adapterKey, provider: batch.telemetry.provider, discovered: items.length,
					deliveriesCreated: newDeliveries + routedExisting, remainingUnseen, routedExisting, checkpointCommitted,
					paginationComplete: batch.telemetry.paginationComplete, paginationStopReason: batch.telemetry.paginationStopReason,
					providerRequestCount: usage.reduce((s, u) => s + u.requestCount, 0),
					providerResourceCount: usage.reduce((s, u) => s + u.resourceCount, 0),
					providerEstimatedCostUsdMicros: usage.reduce((s, u) => s + u.billableUnitCount * u.unitPriceUsdMicros, 0),
					elapsedMs: Date.now() - startedAt,
				});
			}
			if (batch.telemetry.initialization) {
				console.info({
					event: 'source_provider_initialized', runId, sourceId: source.sourceId, sourceKey: source.identityNamespace,
					adapterKey: source.adapterKey, provider: batch.telemetry.provider, ...batch.telemetry.initialization,
				});
			}
			return { discovered: items.length, routedExisting, deliveriesCreated: newDeliveries + routedExisting, paginationComplete: batch.telemetry.paginationComplete };
		} catch (error) {
			console.error({
				event: 'source_ingestion_failed', runId, sourceId: source.sourceId, sourceKey: source.identityNamespace,
				adapterKey: source.adapterKey, elapsedMs: Date.now() - startedAt, error: errorMessage(error),
			});
			throw error;
		}
	}
}

function matchesKnownFilter(c: ResolvedItemCandidate, byId: ReadonlyMap<string, CanonicalItem>, filter: SourceRouteFilter): boolean {
	const item = byId.get(c.externalId);
	return item ? matchesRouteFilter(item, filter) : true;
}

export function matchesRouteFilter(item: CanonicalItem, filter: SourceRouteFilter): boolean {
	if (filter.excludeRetweets && (item.metadata?.isRetweet === true || /^RT @[^:]+:/u.test((item.title ?? '').trim()))) return false;
	const haystack = [item.title, item.description, item.author].filter(Boolean).join('\n').toLowerCase();
	if (filter.excludeKeywords?.length && filter.excludeKeywords.some((k) => haystack.includes(k.toLowerCase()))) return false;
	if (filter.includeKeywords?.length && !filter.includeKeywords.some((k) => haystack.includes(k.toLowerCase()))) return false;
	return true;
}

function validateBatch(batch: IngestionBatch, sourceId: string, maxItemsPerSource: number): void {
	if (!Number.isInteger(batch.itemLimit) || batch.itemLimit <= 0) throw new Error(`Source ${sourceId} itemLimit must be a positive integer`);
	if (batch.itemLimit > maxItemsPerSource) throw new Error(`Source ${sourceId} itemLimit ${batch.itemLimit} exceeds configured maximum ${maxItemsPerSource}`);
}

export function deduplicateItems(items: CanonicalItem[]): CanonicalItem[] {
	if (items.length <= 1) return items.slice();
	const parent = items.map((_, index) => index);
	const find = (x: number): number => {
		let root = x;
		while (parent[root] !== root) root = parent[root]!;
		for (let cur = x; cur !== root;) { const next = parent[cur]!; parent[cur] = root; cur = next; }
		return root;
	};
	const union = (a: number, b: number) => {
		const ra = find(a);
		const rb = find(b);
		if (ra < rb) parent[rb] = ra;
		else if (rb < ra) parent[ra] = rb;
	};

	const ownerByAlias = new Map<string, number>();
	const itemAliases = items.map((item) => [...new Set([item.externalId, ...(item.identityAliases ?? [])])]);
	for (let i = 0; i < items.length; i += 1) {
		for (const alias of itemAliases[i]!) {
			const owner = ownerByAlias.get(alias);
			if (owner !== undefined) union(owner, i);
			else ownerByAlias.set(alias, i);
		}
	}
	const mergedAliases = new Map<number, Set<string>>();
	const rootOrder: number[] = [];
	for (let i = 0; i < items.length; i += 1) {
		const root = find(i);
		let set = mergedAliases.get(root);
		if (!set) { set = new Set<string>(); mergedAliases.set(root, set); rootOrder.push(root); }
		for (const alias of itemAliases[i]!) set.add(alias);
	}
	return rootOrder.map((root) => {
		const base = items[root]!;
		const aliases = [...mergedAliases.get(root)!];
		return aliases.length > 1 || base.identityAliases !== undefined ? { ...base, identityAliases: aliases } : base;
	});
}
