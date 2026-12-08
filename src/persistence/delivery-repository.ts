import type {
	DeliveryLease,
	DeliveryState,
} from '../domain/delivery';
import type { CanonicalItem, ProviderUsage } from '../domain/ingestion';
import type {
	SourceCursorCheckpoint,
	SourceCursorCheckpointProgress,
} from '../ingestion/source-cursor-checkpoint';
import type { SourceHttpCacheEntry } from '../ingestion/source-http-cache';
import { CheckpointRepository } from './checkpoint-repository';
import { ContentRepository } from './content-repository';
import type {
	IngestionRepository,
	ResolvedItemCandidate,
	RouteExistingItemsTarget,
	RouteNewItemsTarget,
} from './ingestion-repository';

interface DeliveryLeaseRow {
	delivery_id: number;
	destination_key: string;
	destination_config_json: string | null;
	destination_secret_ref: string | null;
	lease_token: string;
	attempt_count: number;
	source_key: string;
	external_id: string;
	title: string | null;
	description: string | null;
	formatted_description: string | null;
	link: string | null;
	author: string | null;
	image_url: string | null;
	published_at: number | null;
}

interface DeliveryStateRow {
	id: number;
	state: 'pending' | 'queued' | 'sending' | 'sent' | 'dead' | 'blocked';
	attempt_count: number;
	next_attempt_at: number;
	lease_expires_at: number | null;
	last_error_code: string | null;
}

const UPDATE_ID_CHUNK_SIZE = 90;
const MAX_ERROR_LENGTH = 1_000;

export class DeliveryRepository implements IngestionRepository {
	private readonly checkpoints: CheckpointRepository;
	private readonly content: ContentRepository;

	constructor(private readonly db: D1Database) {
		this.checkpoints = new CheckpointRepository(db);
		this.content = new ContentRepository(db);
	}

	recordProviderUsage(
		sourceId: string,
		usage: ProviderUsage[],
		now?: number,
	): Promise<void> {
		return this.checkpoints.recordProviderUsage(sourceId, usage, now);
	}

	getSourceProviderMetadata(sourceId: string): Promise<Record<string, unknown>> {
		return this.checkpoints.getSourceProviderMetadata(sourceId);
	}

	mergeSourceProviderMetadata(
		sourceId: string,
		metadata: Record<string, unknown>,
		now?: number,
	): Promise<void> {
		return this.checkpoints.mergeSourceProviderMetadata(sourceId, metadata, now);
	}

	upsertItems(
		identityNamespace: string,
		destination: string | readonly RouteNewItemsTarget[],
		items: CanonicalItem[],
		now?: number,
		sourceId?: string,
	): Promise<number> {
		return this.content.upsertItems(identityNamespace, destination, items, now, sourceId);
	}

	resolveExistingItems(
		identityNamespace: string,
		candidates: Array<Pick<CanonicalItem, 'externalId' | 'identityAliases'>>,
	): Promise<ResolvedItemCandidate[]> {
		return this.content.resolveExistingItems(identityNamespace, candidates);
	}

	observeAndEnsureDeliveries(
		destination: string | readonly RouteExistingItemsTarget[],
		candidates: ResolvedItemCandidate[],
		now?: number,
		sourceId?: string,
	): Promise<number> {
		return this.content.observeAndEnsureDeliveries(destination, candidates, now, sourceId);
	}

	getOrCreateSourceProviderState(
		identityNamespace: string,
		checkpointKey: string,
		fallbackInitializedAt: number,
		overlapSeconds?: number,
		bootstrapUserName?: string | null,
	): Promise<SourceCursorCheckpoint> {
		return this.checkpoints.getOrCreateSourceProviderState(
			identityNamespace,
			checkpointKey,
			fallbackInitializedAt,
			overlapSeconds,
			bootstrapUserName,
		);
	}

	updateSourceIngestionProgress(
		identityNamespace: string,
		checkpointKey: string,
		previous: SourceCursorCheckpoint,
		progress: SourceCursorCheckpointProgress,
		now?: number,
	): Promise<void> {
		return this.checkpoints.updateSourceIngestionProgress(
			identityNamespace,
			checkpointKey,
			previous,
			progress,
			now,
		);
	}

	getSourceHttpCache(sourceId: string): Promise<SourceHttpCacheEntry> {
		return this.checkpoints.getSourceHttpCache(sourceId);
	}

	setSourceHttpCache(
		sourceId: string,
		entry: SourceHttpCacheEntry,
		now?: number,
	): Promise<void> {
		return this.checkpoints.setSourceHttpCache(sourceId, entry, now);
	}

	compactDeliveredItems(retentionDays: number, now?: number): Promise<number> {
		return this.content.compactDeliveredItems(retentionDays, now);
	}

	pruneExpiredObservations(retentionDays: number, now?: number): Promise<number> {
		return this.content.pruneExpiredObservations(retentionDays, now);
	}

	async claimDispatchable(now = currentUnixTime(), limit = 100): Promise<number[]> {
		const result = await this.db.prepare(`
			UPDATE message_deliveries
			SET state = 'queued', queued_at = ?, updated_at = ?
			WHERE id IN (
				SELECT id
				FROM message_deliveries
				WHERE state = 'pending' AND next_attempt_at <= ?
				ORDER BY next_attempt_at, id
				LIMIT ?
			)
			RETURNING id
		`).bind(now, now, now, limit).all<{ id: number }>();
		return result.results.map(({ id }) => id);
	}

	async releaseDispatchClaims(deliveryIds: number[], now = currentUnixTime()): Promise<void> {
		for (let offset = 0; offset < deliveryIds.length; offset += UPDATE_ID_CHUNK_SIZE) {
			const chunk = deliveryIds.slice(offset, offset + UPDATE_ID_CHUNK_SIZE);
			const placeholders = chunk.map(() => '?').join(',');
			await this.db.prepare(`
				UPDATE message_deliveries
				SET state = 'pending', queued_at = NULL, updated_at = ?
				WHERE id IN (${placeholders}) AND state = 'queued'
			`).bind(now, ...chunk).run();
		}
	}

	async acquireLease(
		deliveryId: number,
		leaseToken: string,
		now = currentUnixTime(),
		leaseSeconds = 120,
		maxAttempts = 5,
	): Promise<DeliveryLease | null> {
		const [claim, read] = await this.db.batch<DeliveryLeaseRow>([
			this.db.prepare(`
				UPDATE message_deliveries
				SET
					state = 'sending',
					attempt_count = attempt_count + 1,
					queued_at = NULL,
					lease_token = ?,
					lease_expires_at = ?,
					updated_at = ?
				WHERE id = ? AND attempt_count < ?
					AND (
						(state IN ('pending', 'queued') AND next_attempt_at <= ?)
						OR (state = 'sending' AND lease_expires_at <= ?)
					)
			`).bind(leaseToken, now + leaseSeconds, now, deliveryId, maxAttempts, now, now),
			this.db.prepare(`
				SELECT
					deliveries.id AS delivery_id,
					destinations.destination_key,
					destinations.config_json AS destination_config_json,
					destinations.secret_ref AS destination_secret_ref,
					deliveries.lease_token,
					deliveries.attempt_count,
					items.identity_namespace AS source_key,
					items.canonical_id AS external_id,
					items.title,
					items.description,
					CASE
						WHEN json_extract(items.metadata_json, '$.descriptionFormat') = 'telegram-html-v1'
							AND json_type(items.metadata_json, '$.telegramHtmlDescription') = 'text'
						THEN json_extract(items.metadata_json, '$.telegramHtmlDescription')
						ELSE NULL
					END AS formatted_description,
					items.url AS link,
					items.author_name AS author,
					items.image_url,
					items.published_at
				FROM message_deliveries AS deliveries
				JOIN content_items AS items ON items.id = deliveries.item_id
				JOIN destinations ON destinations.id = deliveries.destination_id
				WHERE deliveries.id = ? AND deliveries.lease_token = ?
			`).bind(deliveryId, leaseToken),
		]);
		if ((claim.meta.changes ?? 0) !== 1) return null;
		const row = read.results[0];
		return row ? mapLease(row) : null;
	}

	async getState(deliveryId: number): Promise<DeliveryState | null> {
		const row = await this.db.prepare(`
			SELECT id, state, attempt_count, next_attempt_at, lease_expires_at, last_error_code
			FROM message_deliveries WHERE id = ?
		`).bind(deliveryId).first<DeliveryStateRow>();
		if (!row) return null;
		return {
			id: row.id,
			status: row.state === 'pending'
				? (row.attempt_count > 0 || row.last_error_code ? 'retry' : 'ready')
				: row.state,
			attemptCount: row.attempt_count,
			availableAt: row.next_attempt_at,
			leaseExpiresAt: row.lease_expires_at,
		};
	}

	async markSent(
		deliveryId: number,
		leaseToken: string,
		providerMessageId: string | null,
		now = currentUnixTime(),
	): Promise<boolean> {
		const result = await this.db.prepare(`
			UPDATE message_deliveries
			SET
				state = 'sent',
				lease_token = NULL,
				lease_expires_at = NULL,
				provider_message_id = ?,
				last_error_code = NULL,
				last_error = NULL,
				sent_at = ?,
				updated_at = ?
			WHERE id = ? AND state = 'sending' AND lease_token = ?
		`).bind(providerMessageId, now, now, deliveryId, leaseToken).run();
		return (result.meta.changes ?? 0) === 1;
	}

	async releaseForQueueRetry(
		deliveryId: number,
		leaseToken: string,
		nextAttemptAt: number,
		errorCode: string,
		errorMessage: string,
		now = currentUnixTime(),
	): Promise<boolean> {
		const result = await this.db.prepare(`
			UPDATE message_deliveries
			SET
				state = 'queued',
				next_attempt_at = ?,
				queued_at = ?,
				lease_token = NULL,
				lease_expires_at = NULL,
				last_error_code = ?,
				last_error = ?,
				updated_at = ?
			WHERE id = ? AND state = 'sending' AND lease_token = ?
		`).bind(
			nextAttemptAt,
			now,
			errorCode,
			truncate(errorMessage),
			now,
			deliveryId,
			leaseToken,
		).run();
		return (result.meta.changes ?? 0) === 1;
	}

	async markDead(
		deliveryId: number,
		leaseToken: string,
		errorCode: string,
		errorMessage: string,
		now = currentUnixTime(),
	): Promise<boolean> {
		const result = await this.db.prepare(`
			UPDATE message_deliveries
			SET
				state = 'dead',
				lease_token = NULL,
				lease_expires_at = NULL,
				last_error_code = ?,
				last_error = ?,
				updated_at = ?
			WHERE id = ? AND state = 'sending' AND lease_token = ?
		`).bind(errorCode, truncate(errorMessage), now, deliveryId, leaseToken).run();
		return (result.meta.changes ?? 0) === 1;
	}

	async reconcileDeadLetter(
		deliveryId: number,
		maxAttempts: number,
		now = currentUnixTime(),
	): Promise<'dead' | 'retry' | null> {
		const state = await this.getState(deliveryId);
		if (!state || ['blocked', 'dead', 'sent'].includes(state.status)) return null;
		if (state.status === 'sending' && (state.leaseExpiresAt ?? 0) > now) return null;
		if (state.attemptCount >= maxAttempts) {
			const marked = await this.markDeadIfExhausted(
				deliveryId,
				maxAttempts,
				'DELIVERY_QUEUE_DEAD_LETTERED',
				'Cloudflare Queue retries were exhausted',
				now,
			);
			return marked ? 'dead' : null;
		}
		const result = await this.db.prepare(`
			UPDATE message_deliveries
			SET
				state = 'pending', queued_at = NULL,
				lease_token = NULL, lease_expires_at = NULL,
				next_attempt_at = ?, last_error_code = 'DELIVERY_QUEUE_RETRY',
				last_error = 'Retrying delivery after Queue DLQ reconciliation', updated_at = ?
			WHERE id = ? AND state IN ('pending', 'queued', 'sending')
				AND (state <> 'sending' OR lease_expires_at <= ?)
		`).bind(now, now, deliveryId, now).run();
		return (result.meta.changes ?? 0) === 1 ? 'retry' : null;
	}

	async markDeadIfExhausted(
		deliveryId: number,
		maxAttempts: number,
		errorCode: string,
		errorMessage: string,
		now = currentUnixTime(),
	): Promise<boolean> {
		const result = await this.db.prepare(`
			UPDATE message_deliveries
			SET
				state = 'dead', queued_at = NULL,
				lease_token = NULL, lease_expires_at = NULL,
				last_error_code = ?, last_error = ?, updated_at = ?
			WHERE id = ? AND attempt_count >= ?
				AND state IN ('pending', 'queued', 'sending')
				AND (state <> 'sending' OR lease_expires_at <= ?)
		`).bind(errorCode, truncate(errorMessage), now, deliveryId, maxAttempts, now).run();
		return (result.meta.changes ?? 0) === 1;
	}

	async recoverStaleDeliveries(
		now = currentUnixTime(),
		queuedStaleSeconds = 172_800,
	): Promise<number> {
		const [sending, queued] = await this.db.batch([
			this.db.prepare(`
				UPDATE message_deliveries
				SET
					state = 'pending', lease_token = NULL, lease_expires_at = NULL,
					next_attempt_at = ?, last_error_code = 'DELIVERY_LEASE_EXPIRED',
					last_error = 'Previous delivery lease expired', updated_at = ?
				WHERE state = 'sending' AND lease_expires_at <= ?
			`).bind(now, now, now),
			this.db.prepare(`
				UPDATE message_deliveries
				SET
					state = 'pending', queued_at = NULL, next_attempt_at = ?,
					last_error_code = 'DELIVERY_QUEUE_STALE',
					last_error = 'Queued delivery exceeded the recovery threshold', updated_at = ?
				WHERE state = 'queued' AND queued_at <= ?
			`).bind(now, now, now - queuedStaleSeconds),
		]);
		return (sending.meta.changes ?? 0) + (queued.meta.changes ?? 0);
	}
}

function mapLease(row: DeliveryLeaseRow): DeliveryLease {
	return {
		deliveryId: row.delivery_id,
		destinationKey: row.destination_key,
		destinationConfigJson: row.destination_config_json,
		destinationSecretRef: row.destination_secret_ref,
		leaseToken: row.lease_token,
		attemptCount: row.attempt_count,
		sourceKey: row.source_key,
		externalId: row.external_id,
		title: row.title,
		description: row.description,
		formattedDescription: row.formatted_description,
		link: row.link,
		author: row.author,
		imageUrl: row.image_url,
		publishedAt: row.published_at,
	};
}

function truncate(value: string): string {
	return value.slice(0, MAX_ERROR_LENGTH);
}

function currentUnixTime(): number {
	return Math.floor(Date.now() / 1_000);
}
