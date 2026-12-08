import type { ProviderUsage } from '../domain/ingestion';
import type {
	SourceCursorCheckpoint,
	SourceCursorCheckpointProgress,
} from '../ingestion/source-cursor-checkpoint';
import {
	EMPTY_SOURCE_HTTP_CACHE_ENTRY,
	type SourceHttpCacheEntry,
	type SourceHttpCacheStore,
} from '../ingestion/source-http-cache';

interface CheckpointRow {
	initialized_at: number;
	high_water_identity: string | null;
	cursor: string | null;
	pending_high_water_identity: string | null;
	last_success_at: number | null;
}

export class CheckpointRepository implements SourceHttpCacheStore {
	constructor(private readonly db: D1Database) {}

	async recordProviderUsage(
		sourceId: string,
		usage: ProviderUsage[],
		now = currentUnixTime(),
	): Promise<void> {
		if (usage.length === 0) return;
		for (const entry of usage) validateProviderUsage(entry);

		const results = await this.db.batch(usage.map((entry) => this.db.prepare(`
			INSERT INTO provider_usage_daily (
				usage_day, connector_id, provider_key, operation_key,
				request_count, resource_count, billable_unit_count,
				unit_price_usd_micros, created_at, updated_at
			)
			SELECT
				strftime('%Y-%m-%d', ?, 'unixepoch'), connectors.id, ?, ?,
				?, ?, ?, ?, ?, ?
			FROM source_connectors AS connectors
			WHERE connectors.connector_key = ?
			ON CONFLICT (
				usage_day, connector_id, operation_key, unit_price_usd_micros
			) DO UPDATE SET
				request_count = provider_usage_daily.request_count + excluded.request_count,
				resource_count = provider_usage_daily.resource_count + excluded.resource_count,
				billable_unit_count = provider_usage_daily.billable_unit_count
					+ excluded.billable_unit_count,
				updated_at = excluded.updated_at
		`).bind(
			now,
			entry.providerKey,
			entry.operationKey,
			entry.requestCount,
			entry.resourceCount,
			entry.billableUnitCount,
			entry.unitPriceUsdMicros,
			now,
			now,
			sourceId,
		)));
		if (results.some((result) => (result.meta.changes ?? 0) !== 1)) {
			throw new Error(`Could not record provider usage for ${sourceId}`);
		}
	}

	async getSourceProviderMetadata(sourceId: string): Promise<Record<string, unknown>> {
		const row = await this.db.prepare(`
			SELECT checkpoints.checkpoint_json
			FROM source_connector_checkpoints AS checkpoints
			JOIN source_connectors AS connectors ON connectors.id = checkpoints.connector_id
			WHERE connectors.connector_key = ?
		`).bind(sourceId).first<{ checkpoint_json: string }>();
		return row ? jsonRecord(row.checkpoint_json) : {};
	}

	async mergeSourceProviderMetadata(
		sourceId: string,
		metadata: Record<string, unknown>,
		now = currentUnixTime(),
	): Promise<void> {
		const metadataJson = JSON.stringify(metadata);
		const result = await this.db.prepare(`
			INSERT INTO source_connector_checkpoints (
				connector_id, initialized_at, checkpoint_json, updated_at
			)
			SELECT connectors.id, sources.created_at, ?, ?
			FROM source_connectors AS connectors
			JOIN sources ON sources.id = connectors.source_id
			WHERE connectors.connector_key = ?
			ON CONFLICT (connector_id) DO UPDATE SET
				checkpoint_json = json_patch(
					source_connector_checkpoints.checkpoint_json,
					excluded.checkpoint_json
				),
				updated_at = excluded.updated_at
		`).bind(metadataJson, now, sourceId).run();
		if ((result.meta.changes ?? 0) !== 1) {
			throw new Error(`Could not update provider metadata for ${sourceId}`);
		}
	}

	async getOrCreateSourceProviderState(
		identityNamespace: string,
		checkpointKey: string,
		fallbackInitializedAt: number,
		overlapSeconds = 60,
		bootstrapUserName: string | null = null,
	): Promise<SourceCursorCheckpoint> {
		const existing = await this.getCheckpoint(checkpointKey);
		if (existing) return existing;
		const bootstrap = await this.db.prepare(`
			WITH latest AS (
				SELECT identities.identity_value, items.published_at
				FROM item_identities AS identities
				JOIN content_items AS items ON items.id = identities.item_id
				WHERE identities.identity_namespace = ?
					AND identities.identity_value GLOB 'twitter:[0-9]*'
					AND (
						? IS NULL
						OR instr(lower(COALESCE(items.url, '')), '/' || lower(?) || '/status/') > 0
					)
				ORDER BY (items.published_at IS NULL), items.published_at DESC, items.id DESC
				LIMIT 1
			)
			SELECT
				latest.identity_value AS high_water_identity,
				COALESCE(latest.published_at, ?) AS published_at
			FROM (SELECT 1)
			LEFT JOIN latest ON 1 = 1
		`).bind(
			identityNamespace,
			bootstrapUserName,
			bootstrapUserName,
			fallbackInitializedAt,
		).first<{ high_water_identity: string | null; published_at: number }>();
		if (!bootstrap) throw new Error(`Could not bootstrap checkpoint ${checkpointKey}`);

		await this.db.prepare(`
			INSERT OR IGNORE INTO source_connector_checkpoints (
				connector_id, initialized_at, high_water_identity, updated_at
			)
			SELECT id, ?, ?, unixepoch('now')
			FROM source_connectors
			WHERE connector_key = ?
		`).bind(
			Math.max(0, bootstrap.published_at - overlapSeconds),
			bootstrap.high_water_identity,
			checkpointKey,
		).run();
		const created = await this.getCheckpoint(checkpointKey);
		if (!created) throw new Error(`Missing v2 checkpoint ${checkpointKey}`);
		return created;
	}

	async updateSourceIngestionProgress(
		_identityNamespace: string,
		checkpointKey: string,
		previous: SourceCursorCheckpoint,
		progress: SourceCursorCheckpointProgress,
		now = currentUnixTime(),
	): Promise<void> {
		if (
			progress.highWaterExternalId === previous.highWaterExternalId
			&& progress.nextCursor === previous.nextCursor
			&& progress.pendingHighWaterExternalId === previous.pendingHighWaterExternalId
		) return;

		const result = await this.db.prepare(`
			UPDATE source_connector_checkpoints
			SET
				version = version + 1,
				high_water_identity = ?,
				cursor = ?,
				pending_high_water_identity = ?,
				updated_at = ?
			WHERE connector_id = (
				SELECT id FROM source_connectors WHERE connector_key = ?
			)
				AND high_water_identity IS ?
				AND cursor IS ?
				AND pending_high_water_identity IS ?
		`).bind(
			progress.highWaterExternalId,
			progress.nextCursor,
			progress.pendingHighWaterExternalId,
			now,
			checkpointKey,
			previous.highWaterExternalId,
			previous.nextCursor,
			previous.pendingHighWaterExternalId,
		).run();
		if ((result.meta.changes ?? 0) !== 1) {
			throw new Error(`Checkpoint changed concurrently for ${checkpointKey}`);
		}
	}

	async getSourceHttpCache(sourceId: string): Promise<SourceHttpCacheEntry> {
		const row = await this.db.prepare(`
			SELECT checkpoints.checkpoint_json
			FROM source_connector_checkpoints AS checkpoints
			JOIN source_connectors AS connectors ON connectors.id = checkpoints.connector_id
			WHERE connectors.connector_key = ?
		`).bind(sourceId).first<{ checkpoint_json: string }>();
		if (!row) return EMPTY_SOURCE_HTTP_CACHE_ENTRY;
		const record = jsonRecord(row.checkpoint_json);
		return {
			etag: typeof record.httpEtag === 'string' ? record.httpEtag : null,
			lastModified: typeof record.httpLastModified === 'string' ? record.httpLastModified : null,
		};
	}

	async setSourceHttpCache(
		sourceId: string,
		entry: SourceHttpCacheEntry,
		now = currentUnixTime(),
	): Promise<void> {
		const checkpointJson = JSON.stringify({
			...(entry.etag ? { httpEtag: entry.etag } : {}),
			...(entry.lastModified ? { httpLastModified: entry.lastModified } : {}),
		});
		await this.db.prepare(`
			INSERT INTO source_connector_checkpoints (
				connector_id, initialized_at, checkpoint_json, updated_at
			)
			SELECT connectors.id, sources.created_at, ?, ?
			FROM source_connectors AS connectors
			JOIN sources ON sources.id = connectors.source_id
			WHERE connectors.connector_key = ?
			ON CONFLICT (connector_id) DO UPDATE SET
				checkpoint_json = json_patch(
					source_connector_checkpoints.checkpoint_json,
					excluded.checkpoint_json
				),
				updated_at = excluded.updated_at
		`).bind(checkpointJson, now, sourceId).run();
	}

	private async getCheckpoint(checkpointKey: string): Promise<SourceCursorCheckpoint | null> {
		const row = await this.db.prepare(`
			SELECT
				checkpoints.initialized_at,
				checkpoints.high_water_identity,
				checkpoints.cursor,
				checkpoints.pending_high_water_identity,
				state.last_success_at
			FROM source_connector_checkpoints AS checkpoints
			JOIN source_connectors AS connectors ON connectors.id = checkpoints.connector_id
			LEFT JOIN source_connector_state AS state ON state.connector_id = connectors.id
			WHERE connectors.connector_key = ?
		`).bind(checkpointKey).first<CheckpointRow>();
		return row ? {
			highWaterExternalId: row.high_water_identity,
			initializedAt: row.initialized_at,
			lastSuccessfulPollAt: row.last_success_at,
			nextCursor: row.cursor,
			pendingHighWaterExternalId: row.pending_high_water_identity,
		} : null;
	}
}

function jsonRecord(value: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(value);
	return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
		? parsed as Record<string, unknown>
		: {};
}

function validateProviderUsage(usage: ProviderUsage): void {
	if (!usage.providerKey.trim() || usage.providerKey !== usage.providerKey.toLowerCase()) {
		throw new Error('Provider usage providerKey must be non-empty lowercase text');
	}
	if (!usage.operationKey.trim() || usage.operationKey !== usage.operationKey.toLowerCase()) {
		throw new Error('Provider usage operationKey must be non-empty lowercase text');
	}
	for (const [name, value] of Object.entries({
		requestCount: usage.requestCount,
		resourceCount: usage.resourceCount,
		billableUnitCount: usage.billableUnitCount,
		unitPriceUsdMicros: usage.unitPriceUsdMicros,
	})) {
		if (!Number.isSafeInteger(value) || value < 0) {
			throw new Error(`Provider usage ${name} must be a non-negative safe integer`);
		}
	}
}

function currentUnixTime(): number {
	return Math.floor(Date.now() / 1_000);
}
