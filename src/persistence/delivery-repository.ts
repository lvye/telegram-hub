import { normalizeDestinationKey } from '../config';
import type { DeliveryLease, DeliveryState } from '../domain/delivery';
import type { CanonicalItem, ProviderUsage } from '../domain/ingestion';
import {
	EMPTY_SOURCE_HTTP_CACHE_ENTRY,
	type SourceHttpCacheEntry,
	type SourceHttpCacheStore,
	type SourceProviderMetadataStore,
	type TwitterApiIoCheckpoint,
	type TwitterApiIoCheckpointProgress,
	type TwitterApiIoCheckpointRequest,
	type TwitterApiIoCheckpointStore,
} from '../ingestion/twitter-api-checkpoint';
import { tryParseJsonObject, unixNow } from '../utils/text';

export interface ResolvedItemCandidate { externalId: string; itemId: number; }
export interface RouteNewItemsTarget { destinationKey: string; items: CanonicalItem[]; }
export interface RouteExistingItemsTarget { destinationKey: string; candidates: ResolvedItemCandidate[]; }

export interface IngestionRepository extends SourceHttpCacheStore {
	recordProviderUsage(sourceId: string, usage: ProviderUsage[], now?: number): Promise<void>;
	getSourceProviderMetadata(sourceId: string): Promise<Record<string, unknown>>;
	mergeSourceProviderMetadata(sourceId: string, metadata: Record<string, unknown>, now?: number): Promise<void>;
	resolveExistingItems(ns: string, candidates: Array<Pick<CanonicalItem, 'externalId' | 'identityAliases'>>): Promise<ResolvedItemCandidate[]>;
	upsertItems(ns: string, dest: string | readonly RouteNewItemsTarget[], items: CanonicalItem[], now?: number, sourceId?: string): Promise<number>;
	observeAndEnsureDeliveries(dest: string | readonly RouteExistingItemsTarget[], candidates: ResolvedItemCandidate[], now?: number, sourceId?: string): Promise<number>;
	getOrCreateSourceProviderState(ns: string, key: string, fallbackInitAt: number, overlapSeconds?: number, bootstrapUser?: string | null): Promise<TwitterApiIoCheckpoint>;
	updateSourceIngestionProgress(ns: string, key: string, prev: TwitterApiIoCheckpoint, next: TwitterApiIoCheckpointProgress, now?: number): Promise<void>;
}

const ITEM_ID_SQL = `(SELECT items.id FROM content_items AS items WHERE items.identity_namespace = ? AND items.canonical_id = CAST(json_extract(candidate.value, '$.externalId') AS TEXT))`;

export class D1SourceCheckpointStore implements TwitterApiIoCheckpointStore, SourceProviderMetadataStore {
	constructor(private readonly repository: IngestionRepository) {}
	getOrCreate(r: TwitterApiIoCheckpointRequest): Promise<TwitterApiIoCheckpoint> {
		return this.repository.getOrCreateSourceProviderState(r.identityNamespace, r.checkpointKey, r.fallbackInitializedAt, r.overlapSeconds, r.bootstrapUserName);
	}
	commit(ns: string, key: string, prev: TwitterApiIoCheckpoint, next: TwitterApiIoCheckpointProgress, now: number): Promise<void> {
		return this.repository.updateSourceIngestionProgress(ns, key, prev, next, now);
	}
	getMetadata(sourceId: string): Promise<Record<string, unknown>> { return this.repository.getSourceProviderMetadata(sourceId); }
	mergeMetadata(sourceId: string, metadata: Record<string, unknown>, now: number): Promise<void> { return this.repository.mergeSourceProviderMetadata(sourceId, metadata, now); }
}

export class DeliveryRepository implements IngestionRepository {
	constructor(private readonly db: D1Database) {}

	async recordProviderUsage(sourceId: string, usage: ProviderUsage[], now = unixNow()): Promise<void> {
		if (usage.length === 0) return;
		for (const u of usage) validateProviderUsage(u);
		const results = await this.db.batch(usage.map((u) => this.db.prepare(`
			INSERT INTO provider_usage_daily (usage_day, connector_id, provider_key, operation_key, request_count, resource_count, billable_unit_count, unit_price_usd_micros, created_at, updated_at)
			SELECT strftime('%Y-%m-%d', ?, 'unixepoch'), id, ?, ?, ?, ?, ?, ?, ?, ? FROM source_connectors WHERE connector_key = ?
			ON CONFLICT (usage_day, connector_id, operation_key, unit_price_usd_micros) DO UPDATE SET
				request_count = provider_usage_daily.request_count + excluded.request_count, resource_count = provider_usage_daily.resource_count + excluded.resource_count,
				billable_unit_count = provider_usage_daily.billable_unit_count + excluded.billable_unit_count, updated_at = excluded.updated_at`)
			.bind(now, u.providerKey, u.operationKey, u.requestCount, u.resourceCount, u.billableUnitCount, u.unitPriceUsdMicros, now, now, sourceId)));
		if (results.some((r) => (r.meta.changes ?? 0) !== 1)) throw new Error(`Could not record provider usage for ${sourceId}`);
	}

	async getSourceProviderMetadata(sourceId: string): Promise<Record<string, unknown>> {
		const row = await this.db.prepare(`SELECT checkpoints.checkpoint_json FROM source_connector_checkpoints AS checkpoints JOIN source_connectors AS connectors ON connectors.id = checkpoints.connector_id WHERE connectors.connector_key = ?`)
			.bind(sourceId).first<{ checkpoint_json: string }>();
		return row ? (tryParseJsonObject(row.checkpoint_json) ?? {}) : {};
	}

	async mergeSourceProviderMetadata(sourceId: string, metadata: Record<string, unknown>, now = unixNow()): Promise<void> {
		const res = await this.patchCheckpointJson(sourceId, JSON.stringify(metadata), now);
		if ((res.meta.changes ?? 0) !== 1) throw new Error(`Could not update provider metadata for ${sourceId}`);
	}

	async getSourceHttpCache(sourceId: string): Promise<SourceHttpCacheEntry> {
		const r = await this.getSourceProviderMetadata(sourceId);
		return Object.keys(r).length === 0
			? EMPTY_SOURCE_HTTP_CACHE_ENTRY
			: { etag: typeof r.httpEtag === 'string' ? r.httpEtag : null, lastModified: typeof r.httpLastModified === 'string' ? r.httpLastModified : null };
	}

	async setSourceHttpCache(sourceId: string, entry: SourceHttpCacheEntry, now = unixNow()): Promise<void> {
		await this.patchCheckpointJson(sourceId, JSON.stringify({ ...(entry.etag ? { httpEtag: entry.etag } : {}), ...(entry.lastModified ? { httpLastModified: entry.lastModified } : {}) }), now);
	}

	private patchCheckpointJson(sourceId: string, jsonPatch: string, now: number) {
		return this.db.prepare(`INSERT INTO source_connector_checkpoints (connector_id, initialized_at, checkpoint_json, updated_at)
			SELECT connectors.id, sources.created_at, ?, ? FROM source_connectors AS connectors JOIN sources ON sources.id = connectors.source_id WHERE connectors.connector_key = ?
			ON CONFLICT (connector_id) DO UPDATE SET checkpoint_json = json_patch(source_connector_checkpoints.checkpoint_json, excluded.checkpoint_json), updated_at = excluded.updated_at`)
			.bind(jsonPatch, now, sourceId).run();
	}

	async upsertItems(ns: string, destination: string | readonly RouteNewItemsTarget[], items: CanonicalItem[], now = unixNow(), sourceId?: string): Promise<number> {
		if (items.length === 0) return 0;
		const stmts: D1PreparedStatement[] = [];
		for (let offset = 0; offset < items.length; offset += 9) {
			const chunk = items.slice(offset, offset + 9);
			stmts.push(this.db.prepare(`INSERT INTO content_items (identity_namespace, canonical_id, title, description, url, author_name, image_url, published_at, metadata_json, created_at, updated_at)
				VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}
				ON CONFLICT (identity_namespace, canonical_id) DO UPDATE SET
					title = excluded.title, description = excluded.description, url = excluded.url, author_name = excluded.author_name,
					image_url = excluded.image_url, published_at = excluded.published_at, metadata_json = excluded.metadata_json, updated_at = excluded.updated_at
				WHERE content_items.title IS NOT excluded.title OR content_items.description IS NOT excluded.description
					OR content_items.url IS NOT excluded.url OR content_items.author_name IS NOT excluded.author_name
					OR content_items.image_url IS NOT excluded.image_url OR content_items.published_at IS NOT excluded.published_at
					OR content_items.metadata_json IS NOT excluded.metadata_json`)
				.bind(...chunk.flatMap((i) => [ns, i.externalId, i.title, i.description, i.link, i.author, i.imageUrl, i.publishedAt, JSON.stringify(i.metadata ?? {}), now, now])));
		}
		const candidates = candidatePayload(items);
		stmts.push(this.db.prepare(`WITH candidates AS MATERIALIZED (SELECT candidate.value, CAST(json_extract(candidate.value, '$.externalId') AS TEXT) AS external_id, ${ITEM_ID_SQL} AS item_id FROM json_each(?) AS candidate)
			INSERT INTO item_identities (identity_namespace, identity_value, item_id, identity_kind, created_at)
			SELECT ?, CAST(alias.value AS TEXT), candidates.item_id, CASE WHEN CAST(alias.value AS TEXT) LIKE 'http%' THEN 'url' WHEN CAST(alias.value AS TEXT) = candidates.external_id THEN 'canonical' ELSE 'provider_id' END, ?
			FROM candidates JOIN json_each(candidates.value, '$.aliases') AS alias WHERE alias.type = 'text' AND length(trim(CAST(alias.value AS TEXT))) > 0
			ON CONFLICT (identity_namespace, identity_value) DO NOTHING`).bind(ns, candidates, ns, now));

		if (sourceId) {
			stmts.push(this.db.prepare(`WITH candidates AS MATERIALIZED (SELECT CAST(json_extract(candidate.value, '$.externalId') AS TEXT) AS external_id, CAST(json_extract(candidate.value, '$.metadataJson') AS TEXT) AS metadata_json, ${ITEM_ID_SQL} AS item_id FROM json_each(?) AS candidate)
				INSERT INTO item_observations (connector_id, item_id, provider_item_id, first_observed_at, last_observed_at, metadata_json)
				SELECT connectors.id, candidates.item_id, candidates.external_id, ?, ?, candidates.metadata_json FROM candidates JOIN source_connectors AS connectors ON connectors.connector_key = ?
				ON CONFLICT (connector_id, item_id) DO UPDATE SET last_observed_at = excluded.last_observed_at, metadata_json = excluded.metadata_json`).bind(ns, candidates, now, now, sourceId));
		}
		const targets = typeof destination === 'string' ? [{ destinationKey: destination, items }] : destination;
		const delivIdxs: number[] = [];
		for (const t of targets) {
			if (t.items.length === 0) continue;
			delivIdxs.push(stmts.length);
			stmts.push(this.db.prepare(`WITH candidates AS MATERIALIZED (SELECT ${ITEM_ID_SQL} AS item_id FROM json_each(?) AS candidate)
				INSERT OR IGNORE INTO message_deliveries (item_id, destination_id, trigger_source_id, state, next_attempt_at, created_at, updated_at)
				SELECT candidates.item_id, destinations.id, connectors.source_id, 'pending', ?, ?, ?
				FROM candidates JOIN destinations ON destinations.destination_key = ? LEFT JOIN source_connectors AS connectors ON connectors.connector_key = ?`)
				.bind(ns, t.items === items ? candidates : candidatePayload(t.items), now, now, now, normalizeDestinationKey(t.destinationKey), sourceId ?? null));
		}
		const results = await this.db.batch(stmts);
		return delivIdxs.reduce((sum, idx) => sum + (results[idx]?.meta.changes ?? 0), 0);
	}

	async resolveExistingItems(ns: string, candidates: Array<Pick<CanonicalItem, 'externalId' | 'identityAliases'>>): Promise<ResolvedItemCandidate[]> {
		if (candidates.length === 0) return [];
		const byAlias = new Map<string, Set<string>>();
		const order: string[] = [];
		const seen = new Set<string>();
		for (const c of candidates) {
			if (!seen.has(c.externalId)) { order.push(c.externalId); seen.add(c.externalId); }
			for (const a of new Set([c.externalId, ...(c.identityAliases ?? [])])) { const s = byAlias.get(a) ?? new Set<string>(); s.add(c.externalId); byAlias.set(a, s); }
		}
		const itemIdsByCand = new Map<string, Set<number>>();
		const aliases = [...byAlias.keys()];
		for (let offset = 0; offset < aliases.length; offset += 90) {
			const chunk = aliases.slice(offset, offset + 90);
			const res = await this.db.prepare(`SELECT identity_value, item_id FROM item_identities WHERE identity_namespace = ? AND identity_value IN (${chunk.map(() => '?').join(',')})`)
				.bind(ns, ...chunk).all<{ identity_value: string; item_id: number }>();
			for (const row of res.results) {
				for (const cid of byAlias.get(row.identity_value) ?? []) { const s = itemIdsByCand.get(cid) ?? new Set<number>(); s.add(row.item_id); itemIdsByCand.set(cid, s); }
			}
		}
		const ambig = order.filter((id) => (itemIdsByCand.get(id)?.size ?? 0) > 1);
		if (ambig.length > 0) throw new Error(`Ambiguous item identities for ${ns}: ${ambig.length} candidate(s) matched multiple items`);
		return order.flatMap((externalId) => { const itemId = itemIdsByCand.get(externalId)?.values().next().value; return itemId === undefined ? [] : [{ externalId, itemId }]; });
	}

	async observeAndEnsureDeliveries(dest: string | readonly RouteExistingItemsTarget[], candidates: ResolvedItemCandidate[], now = unixNow(), sourceId?: string): Promise<number> {
		if (candidates.length === 0) return 0;
		const payload = JSON.stringify(candidates.map(({ externalId, itemId }) => ({ externalId, itemId })));
		const stmts: D1PreparedStatement[] = [];
		if (sourceId) {
			stmts.push(this.db.prepare(`INSERT INTO item_observations (connector_id, item_id, provider_item_id, first_observed_at, last_observed_at, metadata_json)
				SELECT connectors.id, CAST(json_extract(c.value, '$.itemId') AS INTEGER), CAST(json_extract(c.value, '$.externalId') AS TEXT), ?, ?, '{}'
				FROM json_each(?) AS c JOIN source_connectors AS connectors ON connectors.connector_key = ?
				ON CONFLICT (connector_id, item_id) DO UPDATE SET last_observed_at = excluded.last_observed_at WHERE excluded.last_observed_at - item_observations.last_observed_at >= 86400`)
				.bind(now, now, payload, sourceId));
		}
		const targets = typeof dest === 'string' ? [{ destinationKey: dest, candidates }] : dest;
		const delivIdxs: number[] = [];
		for (const t of targets) {
			if (t.candidates.length === 0) continue;
			delivIdxs.push(stmts.length);
			const tp = t.candidates === candidates ? payload : JSON.stringify(t.candidates.map(({ externalId, itemId }) => ({ externalId, itemId })));
			stmts.push(this.db.prepare(`INSERT OR IGNORE INTO message_deliveries (item_id, destination_id, trigger_source_id, state, next_attempt_at, created_at, updated_at)
				SELECT DISTINCT CAST(json_extract(c.value, '$.itemId') AS INTEGER), destinations.id, connectors.source_id, 'pending', ?, ?, ?
				FROM json_each(?) AS c JOIN destinations ON destinations.destination_key = ? LEFT JOIN source_connectors AS connectors ON connectors.connector_key = ?`)
				.bind(now, now, now, tp, normalizeDestinationKey(t.destinationKey), sourceId ?? null));
		}
		if (stmts.length === 0) return 0;
		const results = await this.db.batch(stmts);
		return delivIdxs.reduce((sum, idx) => sum + (results[idx]?.meta.changes ?? 0), 0);
	}

	async getOrCreateSourceProviderState(ns: string, key: string, fallbackInitAt: number, overlapSeconds = 60, bootstrapUser: string | null = null): Promise<TwitterApiIoCheckpoint> {
		const existing = await this.getCheckpoint(key);
		if (existing) return existing;
		const boot = await this.db.prepare(`WITH latest AS (
				SELECT identities.identity_value, items.published_at FROM item_identities AS identities JOIN content_items AS items ON items.id = identities.item_id
				WHERE identities.identity_namespace = ? AND identities.identity_value GLOB 'twitter:[0-9]*'
					AND (? IS NULL OR instr(lower(COALESCE(items.url, '')), '/' || lower(?) || '/status/') > 0)
				ORDER BY (items.published_at IS NULL), items.published_at DESC, items.id DESC LIMIT 1)
			SELECT latest.identity_value AS high_water_identity, COALESCE(latest.published_at, ?) AS published_at FROM (SELECT 1) LEFT JOIN latest ON 1 = 1`)
			.bind(ns, bootstrapUser, bootstrapUser, fallbackInitAt).first<{ high_water_identity: string | null; published_at: number }>();
		if (!boot) throw new Error(`Could not bootstrap checkpoint ${key}`);
		await this.db.prepare(`INSERT OR IGNORE INTO source_connector_checkpoints (connector_id, initialized_at, high_water_identity, updated_at) SELECT id, ?, ?, unixepoch('now') FROM source_connectors WHERE connector_key = ?`)
			.bind(Math.max(0, boot.published_at - overlapSeconds), boot.high_water_identity, key).run();
		const created = await this.getCheckpoint(key);
		if (!created) throw new Error(`Missing v2 checkpoint ${key}`);
		return created;
	}

	async updateSourceIngestionProgress(_ns: string, key: string, prev: TwitterApiIoCheckpoint, next: TwitterApiIoCheckpointProgress, now = unixNow()): Promise<void> {
		if (next.highWaterExternalId === prev.highWaterExternalId && next.nextCursor === prev.nextCursor && next.pendingHighWaterExternalId === prev.pendingHighWaterExternalId) return;
		const res = await this.db.prepare(`UPDATE source_connector_checkpoints SET version = version + 1, high_water_identity = ?, cursor = ?, pending_high_water_identity = ?, updated_at = ?
			WHERE connector_id = (SELECT id FROM source_connectors WHERE connector_key = ?) AND high_water_identity IS ? AND cursor IS ? AND pending_high_water_identity IS ?`)
			.bind(next.highWaterExternalId, next.nextCursor, next.pendingHighWaterExternalId, now, key, prev.highWaterExternalId, prev.nextCursor, prev.pendingHighWaterExternalId).run();
		if ((res.meta.changes ?? 0) !== 1) throw new Error(`Checkpoint changed concurrently for ${key}`);
	}

	async claimDispatchable(now = unixNow(), limit = 100): Promise<number[]> {
		const res = await this.db.prepare(`UPDATE message_deliveries SET state = 'queued', queued_at = ?, updated_at = ?
			WHERE id IN (SELECT id FROM message_deliveries WHERE state = 'pending' AND next_attempt_at <= ? ORDER BY next_attempt_at, id LIMIT ?) RETURNING id`)
			.bind(now, now, now, limit).all<{ id: number }>();
		return res.results.map(({ id }) => id);
	}

	async releaseDispatchClaims(deliveryIds: number[], now = unixNow()): Promise<void> {
		for (let offset = 0; offset < deliveryIds.length; offset += 90) {
			const chunk = deliveryIds.slice(offset, offset + 90);
			await this.db.prepare(`UPDATE message_deliveries SET state = 'pending', queued_at = NULL, updated_at = ? WHERE id IN (${chunk.map(() => '?').join(',')}) AND state = 'queued'`).bind(now, ...chunk).run();
		}
	}

	async acquireLease(deliveryId: number, leaseToken: string, now = unixNow(), leaseSeconds = 120, maxAttempts = 5): Promise<DeliveryLease | null> {
		const [claim, read] = await this.db.batch<{
			delivery_id: number; destination_key: string; destination_config_json: string | null; destination_secret_ref: string | null;
			lease_token: string; attempt_count: number; source_key: string; external_id: string; title: string | null;
			description: string | null; formatted_description: string | null; link: string | null; author: string | null;
			image_url: string | null; published_at: number | null;
		}>([
			this.db.prepare(`UPDATE message_deliveries SET state = 'sending', attempt_count = attempt_count + 1, queued_at = NULL, lease_token = ?, lease_expires_at = ?, updated_at = ?
				WHERE id = ? AND attempt_count < ? AND ((state IN ('pending', 'queued') AND next_attempt_at <= ?) OR (state = 'sending' AND lease_expires_at <= ?))`)
				.bind(leaseToken, now + leaseSeconds, now, deliveryId, maxAttempts, now, now),
			this.db.prepare(`SELECT deliveries.id AS delivery_id, destinations.destination_key, destinations.config_json AS destination_config_json,
					destinations.secret_ref AS destination_secret_ref, deliveries.lease_token, deliveries.attempt_count, items.identity_namespace AS source_key,
					items.canonical_id AS external_id, items.title, items.description,
					CASE WHEN json_extract(items.metadata_json, '$.descriptionFormat') = 'telegram-html-v1' AND json_type(items.metadata_json, '$.telegramHtmlDescription') = 'text'
						THEN json_extract(items.metadata_json, '$.telegramHtmlDescription') ELSE NULL END AS formatted_description,
					items.url AS link, items.author_name AS author, items.image_url, items.published_at
				FROM message_deliveries AS deliveries JOIN content_items AS items ON items.id = deliveries.item_id
				JOIN destinations ON destinations.id = deliveries.destination_id WHERE deliveries.id = ? AND deliveries.lease_token = ?`).bind(deliveryId, leaseToken),
		]);
		if ((claim.meta.changes ?? 0) !== 1) return null;
		const r = read.results[0];
		return r ? {
			deliveryId: r.delivery_id, destinationKey: r.destination_key, destinationConfigJson: r.destination_config_json,
			destinationSecretRef: r.destination_secret_ref, leaseToken: r.lease_token, attemptCount: r.attempt_count,
			sourceKey: r.source_key, externalId: r.external_id, title: r.title, description: r.description,
			formattedDescription: r.formatted_description, link: r.link, author: r.author, imageUrl: r.image_url, publishedAt: r.published_at,
		} : null;
	}

	async getState(deliveryId: number): Promise<DeliveryState | null> {
		const r = await this.db.prepare(`SELECT id, state, attempt_count, next_attempt_at, lease_expires_at, last_error_code FROM message_deliveries WHERE id = ?`)
			.bind(deliveryId).first<{ id: number; state: 'pending' | 'queued' | 'sending' | 'sent' | 'dead' | 'blocked'; attempt_count: number; next_attempt_at: number; lease_expires_at: number | null; last_error_code: string | null }>();
		return r ? {
			id: r.id, status: r.state === 'pending' ? (r.attempt_count > 0 || r.last_error_code ? 'retry' : 'ready') : r.state,
			attemptCount: r.attempt_count, availableAt: r.next_attempt_at, leaseExpiresAt: r.lease_expires_at,
		} : null;
	}

	async markSent(deliveryId: number, leaseToken: string, providerMessageId: string | null, now = unixNow()): Promise<boolean> {
		const res = await this.db.prepare(`UPDATE message_deliveries SET state = 'sent', lease_token = NULL, lease_expires_at = NULL, provider_message_id = ?, last_error_code = NULL, last_error = NULL, sent_at = ?, updated_at = ? WHERE id = ? AND state = 'sending' AND lease_token = ?`)
			.bind(providerMessageId, now, now, deliveryId, leaseToken).run();
		return (res.meta.changes ?? 0) === 1;
	}

	async releaseForQueueRetry(deliveryId: number, leaseToken: string, nextAttemptAt: number, errorCode: string, errorMessage: string, now = unixNow()): Promise<boolean> {
		const res = await this.db.prepare(`UPDATE message_deliveries SET state = 'queued', next_attempt_at = ?, queued_at = ?, lease_token = NULL, lease_expires_at = NULL, last_error_code = ?, last_error = ?, updated_at = ? WHERE id = ? AND state = 'sending' AND lease_token = ?`)
			.bind(nextAttemptAt, now, errorCode, errorMessage.slice(0, 1_000), now, deliveryId, leaseToken).run();
		return (res.meta.changes ?? 0) === 1;
	}

	async markDead(deliveryId: number, leaseToken: string, errorCode: string, errorMessage: string, now = unixNow()): Promise<boolean> {
		const res = await this.db.prepare(`UPDATE message_deliveries SET state = 'dead', lease_token = NULL, lease_expires_at = NULL, last_error_code = ?, last_error = ?, updated_at = ? WHERE id = ? AND state = 'sending' AND lease_token = ?`)
			.bind(errorCode, errorMessage.slice(0, 1_000), now, deliveryId, leaseToken).run();
		return (res.meta.changes ?? 0) === 1;
	}

	async reconcileDeadLetter(deliveryId: number, maxAttempts: number, now = unixNow()): Promise<'dead' | 'retry' | null> {
		const state = await this.getState(deliveryId);
		if (!state || ['blocked', 'dead', 'sent'].includes(state.status) || (state.status === 'sending' && (state.leaseExpiresAt ?? 0) > now)) return null;
		if (state.attemptCount >= maxAttempts) {
			return (await this.markDeadIfExhausted(deliveryId, maxAttempts, 'DELIVERY_QUEUE_DEAD_LETTERED', 'Cloudflare Queue retries were exhausted', now)) ? 'dead' : null;
		}
		const res = await this.db.prepare(`UPDATE message_deliveries SET state = 'pending', queued_at = NULL, lease_token = NULL, lease_expires_at = NULL, next_attempt_at = ?,
				last_error_code = 'DELIVERY_QUEUE_RETRY', last_error = 'Retrying delivery after Queue DLQ reconciliation', updated_at = ?
			WHERE id = ? AND state IN ('pending', 'queued', 'sending') AND (state <> 'sending' OR lease_expires_at <= ?)`).bind(now, now, deliveryId, now).run();
		return (res.meta.changes ?? 0) === 1 ? 'retry' : null;
	}

	async markDeadIfExhausted(deliveryId: number, maxAttempts: number, errorCode: string, errorMessage: string, now = unixNow()): Promise<boolean> {
		const res = await this.db.prepare(`UPDATE message_deliveries SET state = 'dead', queued_at = NULL, lease_token = NULL, lease_expires_at = NULL, last_error_code = ?, last_error = ?, updated_at = ?
			WHERE id = ? AND attempt_count >= ? AND state IN ('pending', 'queued', 'sending') AND (state <> 'sending' OR lease_expires_at <= ?)`)
			.bind(errorCode, errorMessage.slice(0, 1_000), now, deliveryId, maxAttempts, now).run();
		return (res.meta.changes ?? 0) === 1;
	}

	async recoverStaleDeliveries(now = unixNow(), queuedStaleSeconds = 172_800): Promise<number> {
		const [sending, queued] = await this.db.batch([
			this.db.prepare(`UPDATE message_deliveries SET state = 'pending', lease_token = NULL, lease_expires_at = NULL, next_attempt_at = ?, last_error_code = 'DELIVERY_LEASE_EXPIRED', last_error = 'Previous delivery lease expired', updated_at = ? WHERE state = 'sending' AND lease_expires_at <= ?`).bind(now, now, now),
			this.db.prepare(`UPDATE message_deliveries SET state = 'pending', queued_at = NULL, next_attempt_at = ?, last_error_code = 'DELIVERY_QUEUE_STALE', last_error = 'Queued delivery exceeded the recovery threshold', updated_at = ? WHERE state = 'queued' AND queued_at <= ?`).bind(now, now, now - queuedStaleSeconds),
		]);
		return (sending.meta.changes ?? 0) + (queued.meta.changes ?? 0);
	}

	async compactDeliveredItems(retentionDays: number, now = unixNow()): Promise<number> {
		const res = await this.db.prepare(`UPDATE content_items SET title = NULL, description = NULL, author_name = NULL, image_url = NULL, metadata_json = '{}', updated_at = ?
			WHERE (title IS NOT NULL OR description IS NOT NULL OR image_url IS NOT NULL)
				AND EXISTS (SELECT 1 FROM message_deliveries WHERE message_deliveries.item_id = content_items.id)
				AND NOT EXISTS (SELECT 1 FROM message_deliveries WHERE message_deliveries.item_id = content_items.id AND (message_deliveries.state NOT IN ('sent', 'dead', 'blocked') OR message_deliveries.updated_at > ?))`)
			.bind(now, now - retentionDays * 86_400).run();
		return res.meta.changes ?? 0;
	}

	async pruneExpiredObservations(retentionDays: number, now = unixNow()): Promise<number> {
		const res = await this.db.prepare(`DELETE FROM item_observations WHERE last_observed_at <= ?
			AND NOT EXISTS (SELECT 1 FROM message_deliveries WHERE message_deliveries.item_id = item_observations.item_id AND message_deliveries.state NOT IN ('sent', 'dead', 'blocked'))`)
			.bind(now - retentionDays * 86_400).run();
		return res.meta.changes ?? 0;
	}

	private async getCheckpoint(key: string): Promise<TwitterApiIoCheckpoint | null> {
		const r = await this.db.prepare(`SELECT checkpoints.initialized_at, checkpoints.high_water_identity, checkpoints.cursor, checkpoints.pending_high_water_identity, checkpoints.checkpoint_json, state.last_success_at
			FROM source_connector_checkpoints AS checkpoints JOIN source_connectors AS connectors ON connectors.id = checkpoints.connector_id
			LEFT JOIN source_connector_state AS state ON state.connector_id = connectors.id WHERE connectors.connector_key = ?`)
			.bind(key).first<{ initialized_at: number; high_water_identity: string | null; cursor: string | null; pending_high_water_identity: string | null; checkpoint_json: string; last_success_at: number | null }>();
		return r ? {
			highWaterExternalId: r.high_water_identity, initializedAt: r.initialized_at, lastSuccessfulPollAt: r.last_success_at,
			metadata: tryParseJsonObject(r.checkpoint_json) ?? {}, nextCursor: r.cursor, pendingHighWaterExternalId: r.pending_high_water_identity,
		} : null;
	}
}

function candidatePayload(items: readonly CanonicalItem[]): string {
	return JSON.stringify(items.map((i) => ({ externalId: i.externalId, aliases: [...new Set([i.externalId, ...(i.identityAliases ?? [])])], metadataJson: JSON.stringify(i.metadata ?? {}) })));
}

function validateProviderUsage(u: ProviderUsage): void {
	if (!u.providerKey.trim() || u.providerKey !== u.providerKey.toLowerCase()) throw new Error('Provider usage providerKey must be non-empty lowercase text');
	if (!u.operationKey.trim() || u.operationKey !== u.operationKey.toLowerCase()) throw new Error('Provider usage operationKey must be non-empty lowercase text');
	for (const [k, v] of Object.entries({ requestCount: u.requestCount, resourceCount: u.resourceCount, billableUnitCount: u.billableUnitCount, unitPriceUsdMicros: u.unitPriceUsdMicros })) {
		if (!Number.isSafeInteger(v) || v < 0) throw new Error(`Provider usage ${k} must be a non-negative safe integer`);
	}
}
