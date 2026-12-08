import { normalizeDestinationKey } from '../config';
import type { CanonicalItem } from '../domain/ingestion';
import type {
	ResolvedItemCandidate,
	RouteExistingItemsTarget,
	RouteNewItemsTarget,
} from './ingestion-repository';

interface IdentityMatchRow {
	identity_value: string;
	item_id: number;
}

const UPSERT_CHUNK_SIZE = 9;
// Keep bind parameters comfortably under D1's 100-variable statement ceiling.
const IDENTITY_LOOKUP_CHUNK_SIZE = 90;
const OBSERVATION_REFRESH_SECONDS = 24 * 60 * 60;

export class ContentRepository {
	constructor(private readonly db: D1Database) {}

	async upsertItems(
		identityNamespace: string,
		destination: string | readonly RouteNewItemsTarget[],
		items: CanonicalItem[],
		now = currentUnixTime(),
		sourceId?: string,
	): Promise<number> {
		if (items.length === 0) return 0;
		const statements: D1PreparedStatement[] = [];
		for (let offset = 0; offset < items.length; offset += UPSERT_CHUNK_SIZE) {
			const chunk = items.slice(offset, offset + UPSERT_CHUNK_SIZE);
			const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
			statements.push(this.db.prepare(`
				INSERT INTO content_items (
					identity_namespace, canonical_id, title, description, url,
					author_name, image_url, published_at, metadata_json,
					created_at, updated_at
				) VALUES ${placeholders}
				ON CONFLICT (identity_namespace, canonical_id) DO UPDATE SET
					title = excluded.title,
					description = excluded.description,
					url = excluded.url,
					author_name = excluded.author_name,
					image_url = excluded.image_url,
					published_at = excluded.published_at,
					metadata_json = excluded.metadata_json,
					updated_at = excluded.updated_at
				WHERE content_items.title IS NOT excluded.title
					OR content_items.description IS NOT excluded.description
					OR content_items.url IS NOT excluded.url
					OR content_items.author_name IS NOT excluded.author_name
					OR content_items.image_url IS NOT excluded.image_url
					OR content_items.published_at IS NOT excluded.published_at
					OR content_items.metadata_json IS NOT excluded.metadata_json
			`).bind(...chunk.flatMap((item) => [
				identityNamespace,
				item.externalId,
				item.title,
				item.description,
				item.link,
				item.author,
				item.imageUrl,
				item.publishedAt,
				JSON.stringify(item.metadata ?? {}),
				now,
				now,
			])));
		}

		const candidates = candidatePayload(items);
		statements.push(this.db.prepare(`
			WITH candidates AS MATERIALIZED (
				SELECT
					candidate.value,
					CAST(json_extract(candidate.value, '$.externalId') AS TEXT) AS external_id,
					(
						SELECT items.id
						FROM content_items AS items
						WHERE items.identity_namespace = ?
							AND items.canonical_id = CAST(
								json_extract(candidate.value, '$.externalId') AS TEXT
							)
					) AS item_id
				FROM json_each(?) AS candidate
			)
			INSERT INTO item_identities (
				identity_namespace, identity_value, item_id, identity_kind, created_at
			)
			SELECT
				?,
				CAST(alias.value AS TEXT),
				candidates.item_id,
				CASE
					WHEN CAST(alias.value AS TEXT) LIKE 'http%' THEN 'url'
					WHEN CAST(alias.value AS TEXT) = candidates.external_id
						THEN 'canonical'
					ELSE 'provider_id'
				END,
				?
			FROM candidates
			JOIN json_each(candidates.value, '$.aliases') AS alias
			WHERE alias.type = 'text' AND length(trim(CAST(alias.value AS TEXT))) > 0
			ON CONFLICT (identity_namespace, identity_value) DO NOTHING
		`).bind(identityNamespace, candidates, identityNamespace, now));

		if (sourceId) {
			statements.push(this.db.prepare(`
				WITH candidates AS MATERIALIZED (
					SELECT
						CAST(json_extract(candidate.value, '$.externalId') AS TEXT) AS external_id,
						CAST(json_extract(candidate.value, '$.metadataJson') AS TEXT) AS metadata_json,
						(
							SELECT items.id
							FROM content_items AS items
							WHERE items.identity_namespace = ?
								AND items.canonical_id = CAST(
									json_extract(candidate.value, '$.externalId') AS TEXT
								)
						) AS item_id
					FROM json_each(?) AS candidate
				)
				INSERT INTO item_observations (
					connector_id, item_id, provider_item_id,
					first_observed_at, last_observed_at, metadata_json
				)
				SELECT
					connectors.id,
					candidates.item_id,
					candidates.external_id,
					?, ?, candidates.metadata_json
				FROM candidates
				JOIN source_connectors AS connectors ON connectors.connector_key = ?
				ON CONFLICT (connector_id, item_id) DO UPDATE SET
					last_observed_at = excluded.last_observed_at,
					metadata_json = excluded.metadata_json
			`).bind(identityNamespace, candidates, now, now, sourceId));
		}

		const targets = typeof destination === 'string'
			? [{ destinationKey: destination, items }]
			: destination;
		const deliveryStatementIndexes: number[] = [];
		for (const target of targets) {
			if (target.items.length === 0) continue;
			deliveryStatementIndexes.push(statements.length);
			statements.push(this.insertDeliveriesStatement(
				identityNamespace,
				target.destinationKey,
				target.items === items ? candidates : candidatePayload(target.items),
				now,
				sourceId,
			));
		}

		const results = await this.db.batch(statements);
		return deliveryStatementIndexes.reduce(
			(sum, index) => sum + (results[index]?.meta.changes ?? 0),
			0,
		);
	}

	async resolveExistingItems(
		identityNamespace: string,
		candidates: Array<Pick<CanonicalItem, 'externalId' | 'identityAliases'>>,
	): Promise<ResolvedItemCandidate[]> {
		if (candidates.length === 0) return [];

		const candidateIdsByAlias = new Map<string, Set<string>>();
		const candidateOrder: string[] = [];
		const seenCandidateIds = new Set<string>();
		for (const candidate of candidates) {
			if (!seenCandidateIds.has(candidate.externalId)) {
				candidateOrder.push(candidate.externalId);
				seenCandidateIds.add(candidate.externalId);
			}
			for (const alias of new Set([candidate.externalId, ...(candidate.identityAliases ?? [])])) {
				const candidateIds = candidateIdsByAlias.get(alias) ?? new Set<string>();
				candidateIds.add(candidate.externalId);
				candidateIdsByAlias.set(alias, candidateIds);
			}
		}

		const itemIdsByCandidate = new Map<string, Set<number>>();
		const aliases = [...candidateIdsByAlias.keys()];
		for (let offset = 0; offset < aliases.length; offset += IDENTITY_LOOKUP_CHUNK_SIZE) {
			const chunk = aliases.slice(offset, offset + IDENTITY_LOOKUP_CHUNK_SIZE);
			const placeholders = chunk.map(() => '?').join(',');
			const result = await this.db.prepare(`
				SELECT identity_value, item_id
				FROM item_identities
				WHERE identity_namespace = ? AND identity_value IN (${placeholders})
			`).bind(identityNamespace, ...chunk).all<IdentityMatchRow>();
			for (const row of result.results) {
				for (const candidateId of candidateIdsByAlias.get(row.identity_value) ?? []) {
					const itemIds = itemIdsByCandidate.get(candidateId) ?? new Set<number>();
					itemIds.add(row.item_id);
					itemIdsByCandidate.set(candidateId, itemIds);
				}
			}
		}

		const ambiguous = candidateOrder.filter((candidateId) => (
			(itemIdsByCandidate.get(candidateId)?.size ?? 0) > 1
		));
		if (ambiguous.length > 0) {
			throw new Error(
				`Ambiguous item identities for ${identityNamespace}: `
				+ `${ambiguous.length} candidate(s) matched multiple items`,
			);
		}

		return candidateOrder.flatMap((externalId) => {
			const itemId = itemIdsByCandidate.get(externalId)?.values().next().value;
			return itemId === undefined ? [] : [{ externalId, itemId }];
		});
	}

	async observeAndEnsureDeliveries(
		destination: string | readonly RouteExistingItemsTarget[],
		candidates: ResolvedItemCandidate[],
		now = currentUnixTime(),
		sourceId?: string,
	): Promise<number> {
		if (candidates.length === 0) return 0;
		const payload = resolvedCandidatePayload(candidates);
		const statements: D1PreparedStatement[] = [];
		if (sourceId) {
			statements.push(this.db.prepare(`
				INSERT INTO item_observations (
					connector_id, item_id, provider_item_id,
					first_observed_at, last_observed_at, metadata_json
				)
				SELECT
					connectors.id,
					CAST(json_extract(candidate.value, '$.itemId') AS INTEGER),
					CAST(json_extract(candidate.value, '$.externalId') AS TEXT),
					?, ?, '{}'
				FROM json_each(?) AS candidate
				JOIN source_connectors AS connectors ON connectors.connector_key = ?
				ON CONFLICT (connector_id, item_id) DO UPDATE SET
					last_observed_at = excluded.last_observed_at
				WHERE excluded.last_observed_at - item_observations.last_observed_at >= ?
			`).bind(now, now, payload, sourceId, OBSERVATION_REFRESH_SECONDS));
		}

		const targets = typeof destination === 'string'
			? [{ destinationKey: destination, candidates }]
			: destination;
		const deliveryStatementIndexes: number[] = [];
		for (const target of targets) {
			if (target.candidates.length === 0) continue;
			deliveryStatementIndexes.push(statements.length);
			const targetPayload = target.candidates === candidates
				? payload
				: resolvedCandidatePayload(target.candidates);
			statements.push(this.db.prepare(`
				INSERT OR IGNORE INTO message_deliveries (
					item_id, destination_id, trigger_source_id,
					state, next_attempt_at, created_at, updated_at
				)
				SELECT DISTINCT
					CAST(json_extract(candidate.value, '$.itemId') AS INTEGER),
					destinations.id,
					connectors.source_id,
					'pending', ?, ?, ?
				FROM json_each(?) AS candidate
				JOIN destinations ON destinations.destination_key = ?
				LEFT JOIN source_connectors AS connectors ON connectors.connector_key = ?
			`).bind(
				now,
				now,
				now,
				targetPayload,
				normalizeDestinationKey(target.destinationKey),
				sourceId ?? null,
			));
		}
		if (statements.length === 0) return 0;
		const results = await this.db.batch(statements);
		return deliveryStatementIndexes.reduce(
			(sum, index) => sum + (results[index]?.meta.changes ?? 0),
			0,
		);
	}

	async compactDeliveredItems(retentionDays: number, now = currentUnixTime()): Promise<number> {
		const cutoff = now - retentionDays * 86_400;
		// Driven by idx_content_items_compactable so the sweep reads only items
		// that still hold content, not every delivery row ever written.
		const result = await this.db.prepare(`
			UPDATE content_items
			SET
				title = NULL, description = NULL, author_name = NULL,
				image_url = NULL, metadata_json = '{}', updated_at = ?
			WHERE (title IS NOT NULL OR description IS NOT NULL OR image_url IS NOT NULL)
				AND EXISTS (
					SELECT 1
					FROM message_deliveries
					WHERE message_deliveries.item_id = content_items.id
				)
				AND NOT EXISTS (
					SELECT 1
					FROM message_deliveries
					WHERE message_deliveries.item_id = content_items.id
						AND (
							message_deliveries.state NOT IN ('sent', 'dead', 'blocked')
							OR message_deliveries.updated_at > ?
						)
				)
		`).bind(now, cutoff).run();
		return result.meta.changes ?? 0;
	}

	async pruneExpiredObservations(retentionDays: number, now = currentUnixTime()): Promise<number> {
		const cutoff = now - retentionDays * 86_400;
		// Driven by idx_item_observations_last_observed so only aged observation
		// history is scanned while canonical item_identities remain intact.
		const result = await this.db.prepare(`
			DELETE FROM item_observations
			WHERE last_observed_at <= ?
				AND NOT EXISTS (
					SELECT 1
					FROM message_deliveries
					WHERE message_deliveries.item_id = item_observations.item_id
						AND message_deliveries.state NOT IN ('sent', 'dead', 'blocked')
				)
		`).bind(cutoff).run();
		return result.meta.changes ?? 0;
	}

	private insertDeliveriesStatement(
		identityNamespace: string,
		destinationKey: string,
		candidates: string,
		now: number,
		sourceId?: string,
	): D1PreparedStatement {
		return this.db.prepare(`
			WITH candidates AS MATERIALIZED (
				SELECT (
					SELECT items.id
					FROM content_items AS items
					WHERE items.identity_namespace = ?
						AND items.canonical_id = CAST(
							json_extract(candidate.value, '$.externalId') AS TEXT
						)
				) AS item_id
				FROM json_each(?) AS candidate
			)
			INSERT OR IGNORE INTO message_deliveries (
				item_id, destination_id, trigger_source_id,
				state, next_attempt_at, created_at, updated_at
			)
			SELECT
				candidates.item_id,
				destinations.id,
				connectors.source_id,
				'pending', ?, ?, ?
			FROM candidates
			JOIN destinations ON destinations.destination_key = ?
			LEFT JOIN source_connectors AS connectors ON connectors.connector_key = ?
		`).bind(
			identityNamespace,
			candidates,
			now,
			now,
			now,
			normalizeDestinationKey(destinationKey),
			sourceId ?? null,
		);
	}
}

function candidatePayload(items: readonly CanonicalItem[]): string {
	return JSON.stringify(items.map((item) => ({
		externalId: item.externalId,
		aliases: [...new Set([item.externalId, ...(item.identityAliases ?? [])])],
		metadataJson: JSON.stringify(item.metadata ?? {}),
	})));
}

function resolvedCandidatePayload(items: readonly ResolvedItemCandidate[]): string {
	return JSON.stringify(items.map(({ externalId, itemId }) => ({ externalId, itemId })));
}

function currentUnixTime(): number {
	return Math.floor(Date.now() / 1_000);
}
