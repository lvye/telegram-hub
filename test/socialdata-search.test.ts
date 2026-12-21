import { describe, expect, it, vi } from 'vitest';
import type { AppConfig, SocialDataSearchAdapterConfig } from '../src/config';
import type { SourceDefinition } from '../src/domain/ingestion';
import {
	fetchSocialDataSearchBatch,
	SOCIALDATA_SEARCH_ADAPTER_KEY,
	SocialDataApiError,
	SocialDataSearchSourceAdapter,
} from '../src/ingestion/socialdata-search-source-adapter';
import type {
	TwitterApiIoCheckpoint,
	TwitterApiIoCheckpointStore,
} from '../src/ingestion/twitter-api-checkpoint';

const SOURCE: SocialDataSearchAdapterConfig = {
	apiKey: 'test-socialdata-key',
	endpoint: 'https://api.socialdata.tools/twitter/search',
	handles: ['MacroMargin', 'OpenAI', 'fxtrader', 'caolei1', 'waylybaye', 'thsottiaux'],
	includeReplies: false,
	initializationAt: 1_787_500_000,
	maxPages: 1,
	overlapSeconds: 120,
	providerStateKey: 'socialdata:search:five-accounts',
};

const OPTIONS: AppConfig['ingestion'] = {
	feedTimeoutMs: 1_000,
	maxFeedBytes: 100_000,
	maxCandidatesPerSource: 500,
	maxIdentityAliasesPerSource: 1_000,
	maxItemsPerSource: 50,
	leaseSeconds: 300,
	queueClaimSeconds: 300,
	deadRecoverySeconds: 21_600,
	blockedRecoverySeconds: 3_600,
	readinessMinimumSeconds: 600,
	readinessPollMultiplier: 3,
};

describe('SocialData combined search client', () => {
	it('queries configured accounts with bearer auth and normalizes full_text, entities, and media', async () => {
		let request: Request | null = null;
		vi.mocked(globalThis.fetch).mockImplementationOnce(async (input, init) => {
			request = new Request(input, init);
			return searchResponse([
				{
					id_str: '100',
					tweet_created_at: '2026-12-20T12:00:00.000000Z',
					text: null,
					full_text: 'A &amp; B &lt;3 https://t.co/photo1',
					in_reply_to_status_id_str: null,
					in_reply_to_user_id_str: null,
					user: { id_str: '1', name: 'OpenAI', screen_name: 'OpenAI' },
					extended_entities: {
						media: [{
							type: 'photo',
							url: 'https://t.co/photo1',
							media_url_https: 'https://pbs.twimg.com/media/sample.jpg',
						}],
					},
				},
				{
					...tweet('101', 'fxtrader'),
					in_reply_to_status_id_str: '99',
					in_reply_to_user_id_str: '42',
				},
				tweet('102', 'unconfigured'),
			]);
		});

		const batch = await fetchSocialDataSearchBatch(SOURCE, OPTIONS, {
			cursor: null,
			minimumPublishedAt: 1_787_500_000,
			scheduledAt: 1_787_500_300,
		});

		expect(request).not.toBeNull();
		const url = new URL(request!.url);
		expect(url.searchParams.get('type')).toBe('Latest');
		expect(url.searchParams.get('cursor')).toBeNull();
		expect(url.searchParams.get('query')).toBe(
			'(from:MacroMargin OR from:OpenAI OR from:fxtrader OR from:caolei1 OR from:waylybaye OR from:thsottiaux) '
			+ '-filter:replies since_time:1787500000 until_time:1787500300',
		);
		expect(request!.headers.get('authorization')).toBe('Bearer test-socialdata-key');
		expect(request!.headers.get('accept')).toBe('application/json');
		expect(batch.items).toEqual([{
			externalId: 'twitter:100',
			identityAliases: ['twitter:100', 'https://x.com/OpenAI/status/100'],
			title: 'A & B <3',
			description: null,
			link: 'https://x.com/OpenAI/status/100',
			author: 'OpenAI (@OpenAI)',
			imageUrl: 'https://pbs.twimg.com/media/sample.jpg',
			publishedAt: Date.parse('2026-12-20T12:00:00.000Z') / 1_000,
			metadata: { parser: 'twitter', provider: 'socialdata' },
		}]);
		expect(batch).toMatchObject({
			billableUnitCount: 3,
			completed: true,
			newestExternalId: 'twitter-search-time:1787500300',
			requestCount: 1,
			resourceCount: 3,
			stopReason: 'end',
		});
	});

	it('expands truncated retweets and marks retweet metadata', async () => {
		vi.mocked(globalThis.fetch).mockResolvedValueOnce(searchResponse([{
			id_str: '200',
			tweet_created_at: '2026-12-20T12:00:00.000000Z',
			text: null,
			full_text: 'RT @someone: truncated body…',
			truncated: false,
			user: { id_str: '2', name: 'Thibault', screen_name: 'thsottiaux' },
			retweeted_status: {
				id_str: '199',
				full_text: 'complete retweet text with &gt; sign https://t.co/rtphoto',
				user: { id_str: '9', name: 'Someone', screen_name: 'someone' },
				extended_entities: {
					media: [{
						type: 'photo',
						url: 'https://t.co/rtphoto',
						media_url_https: 'https://pbs.twimg.com/media/rt.png',
					}],
				},
			},
		}]));

		const batch = await fetchSocialDataSearchBatch(SOURCE, OPTIONS, {
			cursor: null,
			minimumPublishedAt: 1_787_500_000,
			scheduledAt: 1_787_500_300,
		});

		expect(batch.items).toEqual([expect.objectContaining({
			externalId: 'twitter:200',
			title: 'RT @someone: complete retweet text with > sign',
			imageUrl: 'https://pbs.twimg.com/media/rt.png',
			metadata: { parser: 'twitter', provider: 'socialdata', isRetweet: true },
		})]);
	});

	it('records zero billable units and stops cleanly on empty responses even with a trailing cursor', async () => {
		vi.mocked(globalThis.fetch).mockResolvedValueOnce(searchResponse([], 'trailing-bottom-cursor'));

		await expect(fetchSocialDataSearchBatch(SOURCE, OPTIONS, {
			cursor: null,
			minimumPublishedAt: 1_787_500_000,
			scheduledAt: 1_787_500_300,
		})).resolves.toMatchObject({
			billableUnitCount: 0,
			completed: true,
			nextCursor: null,
			requestCount: 1,
			resourceCount: 0,
			stopReason: 'end',
		});
	});

	it('keeps the original time window in a resumable pagination cursor', async () => {
		const queries: string[] = [];
		const cursors: Array<string | null> = [];
		vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
			const url = new URL(new Request(input).url);
			queries.push(url.searchParams.get('query') ?? '');
			cursors.push(url.searchParams.get('cursor'));
			return url.searchParams.get('cursor')
				? searchResponse([tweet('1', 'OpenAI')], null)
				: searchResponse([tweet('2', 'OpenAI')], 'older-page');
		});

		const first = await fetchSocialDataSearchBatch(SOURCE, OPTIONS, {
			cursor: null,
			minimumPublishedAt: 1_787_500_000,
			scheduledAt: 1_787_500_300,
		});
		expect(first).toMatchObject({ completed: false, stopReason: 'page-budget' });
		expect(first.nextCursor).toContain('older-page');

		const second = await fetchSocialDataSearchBatch(SOURCE, OPTIONS, {
			cursor: first.nextCursor,
			minimumPublishedAt: 1_787_400_000,
			scheduledAt: 1_787_600_000,
		});
		expect(second).toMatchObject({ completed: true, newestExternalId: null, nextCursor: null });
		expect(queries[1]).toBe(queries[0]);
		expect(cursors).toEqual([null, 'older-page']);
	});

	it('surfaces HTTP 402 and 429 as SocialDataApiError with retry-after metadata', async () => {
		vi.mocked(globalThis.fetch).mockResolvedValueOnce(Response.json(
			{ status: 'error', message: 'Insufficient balance' },
			{ status: 402 },
		));
		await expect(fetchSocialDataSearchBatch(SOURCE, OPTIONS, {
			cursor: null,
			minimumPublishedAt: 1_787_500_000,
			scheduledAt: 1_787_500_300,
		})).rejects.toMatchObject({
			name: SocialDataApiError.name,
			status: 402,
			message: 'SocialData search failed with HTTP 402: Insufficient balance',
		});

		vi.mocked(globalThis.fetch).mockResolvedValueOnce(Response.json(
			{ status: 'error', message: 'Too Many Requests' },
			{ status: 429, headers: { 'retry-after': '45' } },
		));
		await expect(fetchSocialDataSearchBatch(SOURCE, OPTIONS, {
			cursor: null,
			minimumPublishedAt: 1_787_500_000,
			scheduledAt: 1_787_500_300,
		})).rejects.toMatchObject({
			name: SocialDataApiError.name,
			status: 429,
			retryAfterSeconds: 45,
		});
	});

	it('advances from the committed search window and records socialdata usage telemetry', async () => {
		const checkpoint: TwitterApiIoCheckpoint = {
			highWaterExternalId: 'twitter-search-time:1787500300',
			initializedAt: 1_787_500_000,
			lastSuccessfulPollAt: 1_787_600_000,
			nextCursor: null,
			pendingHighWaterExternalId: null,
		};
		const checkpoints: TwitterApiIoCheckpointStore = {
			getOrCreate: vi.fn(async () => checkpoint),
			commit: vi.fn(async () => undefined),
		};
		const fetchBatch = vi.fn(async () => ({
			completed: true,
			items: [],
			newestExternalId: 'twitter-search-time:1787500600',
			nextCursor: null,
			requestCount: 1,
			resourceCount: 0,
			billableUnitCount: 0,
			stopReason: 'end' as const,
		}));
		const adapter = new SocialDataSearchSourceAdapter(checkpoints, fetchBatch);
		const source: SourceDefinition<SocialDataSearchAdapterConfig> = {
			sourceId: SOURCE.providerStateKey,
			adapterKey: SOCIALDATA_SEARCH_ADAPTER_KEY,
			identityNamespace: 'twitter:status',
			destinationKey: 'telegram:twitter',
			pollEveryMinutes: 5,
			config: SOURCE,
		};

		const batch = await adapter.load(source, {
			options: OPTIONS,
			runId: 'run-1',
			scheduledAt: 1_787_500_600,
		});

		expect(fetchBatch).toHaveBeenCalledWith(
			SOURCE,
			OPTIONS,
			{
				cursor: null,
				minimumPublishedAt: 1_787_500_180,
				scheduledAt: 1_787_500_600,
			},
		);
		expect(batch.telemetry).toMatchObject({
			provider: 'socialdata',
			paginationComplete: true,
			paginationStopReason: 'end',
			usage: [{
				operationKey: 'tweet.search.read',
				providerKey: 'socialdata',
				requestCount: 1,
				resourceCount: 0,
				billableUnitCount: 0,
				unitPriceUsdMicros: 200,
			}],
		});
		await batch.checkpoint!.commit(1_787_500_600);
		expect(checkpoints.commit).toHaveBeenCalledWith(
			'twitter:status',
			SOURCE.providerStateKey,
			checkpoint,
			{
				highWaterExternalId: 'twitter-search-time:1787500600',
				nextCursor: null,
				pendingHighWaterExternalId: null,
			},
			1_787_500_600,
		);
	});
});

function tweet(id: string, screenName: string): Record<string, unknown> {
	return {
		id_str: id,
		tweet_created_at: '2026-12-20T12:00:00.000000Z',
		text: null,
		full_text: `tweet ${id}`,
		in_reply_to_status_id_str: null,
		in_reply_to_user_id_str: null,
		user: { id_str: '1', name: screenName, screen_name: screenName },
	};
}

function searchResponse(
	tweets: Array<Record<string, unknown>>,
	nextCursor: string | null = null,
): Response {
	return Response.json({
		next_cursor: nextCursor,
		tweets,
	});
}
