import type { ParserName } from './domain/ingestion';
import { jsonObject, requiredString, stringValue } from './utils/text';

export const DELIVERY_DLQ_NAME = 'telegram-delivery-dlq';
export const INGESTION_QUEUE_NAME = 'source-ingestion';
export const INGESTION_DLQ_NAME = 'source-ingestion-dlq';

export type TelegramParseMode = 'HTML';
export type MessageFormat = 'article' | 'twitter';
export type IdentityStrategy = 'external-id' | 'twitter-status-url';

export interface DeliveryDestinationConfig {
	destinationKey: string;
	chatId: string;
	messageThreadId?: number | null;
	parseMode: TelegramParseMode;
	messageFormat: MessageFormat;
}

export interface RssSourceAdapterConfig { url: string; parser: ParserName; identityStrategy: IdentityStrategy; bypassCdnCache?: boolean; }
export interface NitterUserAdapterConfig { feedUrl: string; userName: string; includeReplies: boolean; providerStateKey: string; initializationAt: number; }

export interface TwitterApiIoUserAdapterConfig {
	endpoint: string;
	apiKey: string;
	userId: string | null;
	userName: string | null;
	includeReplies: boolean;
	maxPages: number;
	providerStateKey?: string;
	initializationAt?: number;
	bootstrapUserName?: string;
}

export interface SocialDataSearchAdapterConfig {
	apiKey: string;
	endpoint: string;
	handles: string[];
	includeReplies: boolean;
	initializationAt: number;
	maxPages: number;
	overlapSeconds: number;
	providerStateKey: string;
}

export interface TwitterApiIoSearchAdapterConfig {
	apiKey: string;
	endpoint: string;
	handles: string[];
	includeReplies: boolean;
	initializationAt: number;
	maxPages: number;
	overlapSeconds: number;
	providerStateKey: string;
}

export interface XOfficialUserAdapterConfig {
	bearerToken: string;
	endpoint: string;
	includeReplies: boolean;
	initializationAt: number;
	maxPages: number;
	providerStateKey: string;
	userId: string | null;
	userName: string;
}

export interface AppConfig {
	destinations: DeliveryDestinationConfig[];
	socialData: { apiKey: string | null };
	twitterApiIo: { apiKey: string | null };
	xOfficial: { bearerToken: string | null };
	ingestion: {
		feedTimeoutMs: number;
		maxFeedBytes: number;
		maxCandidatesPerSource: number;
		maxIdentityAliasesPerSource: number;
		maxItemsPerSource: number;
		leaseSeconds: number;
		queueClaimSeconds: number;
		deadRecoverySeconds: number;
		blockedRecoverySeconds: number;
		readinessMinimumSeconds: number;
		readinessPollMultiplier: number;
	};
	delivery: { dispatchBatchSize: number; leaseSeconds: number; maxAttempts: number };
	telegram: { requestTimeoutMs: number };
	cleanup: { retentionDays: number };
	health: { readinessToken: string | null };
}

export function getConfig(env: Env): AppConfig {
	const opt = env as Env & { READINESS_TOKEN?: string; SOCIALDATA_API_KEY?: string; TWITTERAPI_IO_API_KEY?: string; X_API_BEARER_TOKEN?: string };
	return {
		destinations: [
			{ destinationKey: 'telegram:IT_HOME', chatId: requiredString(env.IT_HOME_CHAT_ID, 'IT_HOME_CHAT_ID', 'Missing required binding:'), parseMode: 'HTML', messageFormat: 'article' },
			{ destinationKey: 'telegram:TWITTER', chatId: requiredString(env.TWITTER_CHAT_ID, 'TWITTER_CHAT_ID', 'Missing required binding:'), parseMode: 'HTML', messageFormat: 'twitter' },
		],
		socialData: { apiKey: stringValue(opt.SOCIALDATA_API_KEY) },
		twitterApiIo: { apiKey: stringValue(opt.TWITTERAPI_IO_API_KEY) },
		xOfficial: { bearerToken: stringValue(opt.X_API_BEARER_TOKEN) },
		ingestion: {
			feedTimeoutMs: 15_000, maxFeedBytes: 2 * 1024 * 1024, maxCandidatesPerSource: 500, maxIdentityAliasesPerSource: 1_000,
			maxItemsPerSource: 50, leaseSeconds: 300, queueClaimSeconds: 300, deadRecoverySeconds: 3_600, blockedRecoverySeconds: 3_600,
			readinessMinimumSeconds: 600, readinessPollMultiplier: 3,
		},
		delivery: { dispatchBatchSize: 100, leaseSeconds: 120, maxAttempts: 5 },
		telegram: { requestTimeoutMs: 15_000 },
		cleanup: { retentionDays: 30 },
		health: { readinessToken: stringValue(opt.READINESS_TOKEN) },
	};
}

export function findDestination(config: AppConfig, destinationKey: string): DeliveryDestinationConfig | null {
	const key = normalizeDestinationKey(destinationKey);
	return config.destinations.find((d) => normalizeDestinationKey(d.destinationKey) === key) ?? null;
}

export function resolveDestinationConfig(
	config: AppConfig,
	env: Partial<Record<string, unknown>>,
	input: { destinationKey: string; configJson?: string | null; secretRef?: string | null },
): DeliveryDestinationConfig | null {
	const fallback = findDestination(config, input.destinationKey);
	const record = input.configJson?.trim() ? jsonObject(input.configJson, 'Destination config_json') : {};
	const rawChatId = record.chatId ?? record.chat_id;
	const storedChatId = stringValue(rawChatId) ?? (typeof rawChatId === 'number' && Number.isSafeInteger(rawChatId) ? String(rawChatId) : null);
	const secretName = stringValue(input.secretRef);
	const chatId = storedChatId ?? (secretName ? stringValue(env[secretName]) : null) ?? fallback?.chatId ?? null;
	if (!chatId) return null;

	const rawThread = record.messageThreadId ?? record.message_thread_id;
	if (rawThread !== undefined && rawThread !== null && (typeof rawThread !== 'number' || !Number.isSafeInteger(rawThread) || rawThread <= 0)) {
		throw new Error('Destination messageThreadId must be a positive integer');
	}
	const rawMode = record.parseMode ?? record.parse_mode;
	if (rawMode !== undefined && rawMode !== null && rawMode !== 'HTML') throw new Error(`Unsupported destination parseMode: ${JSON.stringify(rawMode)}`);
	const rawFormat = record.messageFormat ?? record.message_format;
	if (rawFormat !== undefined && rawFormat !== null && rawFormat !== 'article' && rawFormat !== 'twitter') {
		throw new Error(`Unsupported destination messageFormat: ${JSON.stringify(rawFormat)}`);
	}
	const resolvedThread = (rawThread as number | null | undefined) ?? fallback?.messageThreadId;
	return {
		destinationKey: fallback?.destinationKey ?? input.destinationKey,
		chatId,
		...(resolvedThread ? { messageThreadId: resolvedThread } : {}),
		parseMode: 'HTML',
		messageFormat: (rawFormat as MessageFormat | undefined) ?? fallback?.messageFormat ?? 'article',
	};
}

export function normalizeDestinationKey(value: string): string { return value.trim().toLowerCase().replaceAll('_', '-'); }
