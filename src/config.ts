import type { ParserName } from './parsers/types';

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

export interface RssSourceAdapterConfig {
	url: string;
	parser: ParserName;
	identityStrategy: IdentityStrategy;
}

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

export interface NitterUserAdapterConfig {
	feedUrl: string;
	userName: string;
	includeReplies: boolean;
	providerStateKey: string;
	initializationAt: number;
}

export interface AppConfig {
	destinations: DeliveryDestinationConfig[];
	twitterApiIo: {
		apiKey: string | null;
	};
	xOfficial: {
		bearerToken: string | null;
	};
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
	delivery: {
		dispatchBatchSize: number;
		leaseSeconds: number;
		maxAttempts: number;
	};
	telegram: {
		requestTimeoutMs: number;
	};
	cleanup: {
		retentionDays: number;
	};
	health: {
		readinessToken: string | null;
	};
}

type OptionalBindings = {
	READINESS_TOKEN?: string;
	TWITTERAPI_IO_API_KEY?: string;
	X_API_BEARER_TOKEN?: string;
};

export function getConfig(env: Env): AppConfig {
	return {
		destinations: [
			{
				destinationKey: 'telegram:IT_HOME',
				chatId: requiredBinding(env.IT_HOME_CHAT_ID, 'IT_HOME_CHAT_ID'),
				parseMode: 'HTML',
				messageFormat: 'article',
			},
			{
				destinationKey: 'telegram:TWITTER',
				chatId: requiredBinding(env.TWITTER_CHAT_ID, 'TWITTER_CHAT_ID'),
				parseMode: 'HTML',
				messageFormat: 'twitter',
			},
		],
		twitterApiIo: {
			apiKey: optionalBinding((env as Env & OptionalBindings).TWITTERAPI_IO_API_KEY),
		},
		xOfficial: {
			bearerToken: optionalBinding((env as Env & OptionalBindings).X_API_BEARER_TOKEN),
		},
		ingestion: {
			feedTimeoutMs: 15_000,
			maxFeedBytes: 2 * 1024 * 1024,
			maxCandidatesPerSource: 500,
			maxIdentityAliasesPerSource: 1_000,
			maxItemsPerSource: 50,
			leaseSeconds: 5 * 60,
			queueClaimSeconds: 5 * 60,
			deadRecoverySeconds: 60 * 60,
			blockedRecoverySeconds: 60 * 60,
			readinessMinimumSeconds: 10 * 60,
			readinessPollMultiplier: 3,
		},
		delivery: {
			dispatchBatchSize: 100,
			leaseSeconds: 120,
			maxAttempts: 5,
		},
		telegram: {
			requestTimeoutMs: 15_000,
		},
		cleanup: {
			retentionDays: 30,
		},
		health: {
			readinessToken: optionalBinding((env as Env & OptionalBindings).READINESS_TOKEN),
		},
	};
}

export function findDestination(
	config: AppConfig,
	destinationKey: string,
): DeliveryDestinationConfig | null {
	return config.destinations.find((destination) => (
		normalizeDestinationKey(destination.destinationKey) === normalizeDestinationKey(destinationKey)
	)) ?? null;
}

export function resolveDestinationConfig(
	config: AppConfig,
	env: Partial<Record<string, unknown>>,
	input: {
		destinationKey: string;
		configJson?: string | null;
		secretRef?: string | null;
	},
): DeliveryDestinationConfig | null {
	const fallback = findDestination(config, input.destinationKey);
	const stored = parseStoredDestinationConfig(input.configJson);
	const secretChatId = resolveSecretChatId(env, input.secretRef);
	const chatId = stored.chatId ?? secretChatId ?? fallback?.chatId ?? null;
	if (!chatId) return null;

	return {
		destinationKey: fallback?.destinationKey ?? input.destinationKey,
		chatId,
		...(stored.messageThreadId !== null ? { messageThreadId: stored.messageThreadId } : (
			fallback?.messageThreadId ? { messageThreadId: fallback.messageThreadId } : {}
		)),
		parseMode: stored.parseMode ?? fallback?.parseMode ?? 'HTML',
		messageFormat: stored.messageFormat ?? fallback?.messageFormat ?? 'article',
	};
}

interface StoredDestinationFields {
	chatId: string | null;
	messageThreadId: number | null;
	parseMode: TelegramParseMode | null;
	messageFormat: MessageFormat | null;
}

function parseStoredDestinationConfig(configJson: string | null | undefined): StoredDestinationFields {
	if (!configJson?.trim()) {
		return { chatId: null, messageThreadId: null, parseMode: null, messageFormat: null };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(configJson);
	} catch {
		throw new Error('Destination config_json must be valid JSON');
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error('Destination config_json must be an object');
	}
	const record = parsed as Record<string, unknown>;
	const rawChatId = record.chatId ?? record.chat_id;
	const chatId = typeof rawChatId === 'string' && rawChatId.trim()
		? rawChatId.trim()
		: typeof rawChatId === 'number' && Number.isSafeInteger(rawChatId)
			? String(rawChatId)
			: null;
	const rawThreadId = record.messageThreadId ?? record.message_thread_id;
	let messageThreadId: number | null = null;
	if (rawThreadId !== undefined && rawThreadId !== null) {
		if (typeof rawThreadId !== 'number' || !Number.isSafeInteger(rawThreadId) || rawThreadId <= 0) {
			throw new Error('Destination messageThreadId must be a positive integer');
		}
		messageThreadId = rawThreadId;
	}
	const rawParseMode = record.parseMode ?? record.parse_mode;
	let parseMode: TelegramParseMode | null = null;
	if (rawParseMode !== undefined && rawParseMode !== null) {
		if (rawParseMode !== 'HTML') {
			throw new Error(`Unsupported destination parseMode: ${JSON.stringify(rawParseMode)}`);
		}
		parseMode = 'HTML';
	}
	const rawFormat = record.messageFormat ?? record.message_format;
	let messageFormat: MessageFormat | null = null;
	if (rawFormat !== undefined && rawFormat !== null) {
		if (rawFormat !== 'article' && rawFormat !== 'twitter') {
			throw new Error(`Unsupported destination messageFormat: ${JSON.stringify(rawFormat)}`);
		}
		messageFormat = rawFormat;
	}
	return { chatId, messageThreadId, parseMode, messageFormat };
}

function resolveSecretChatId(
	env: Partial<Record<string, unknown>>,
	secretRef: string | null | undefined,
): string | null {
	const name = secretRef?.trim();
	if (!name) return null;
	const value = env[name];
	return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function normalizeDestinationKey(value: string): string {
	return value.trim().toLowerCase().replaceAll('_', '-');
}

function requiredBinding(value: string | undefined, name: string): string {
	if (!value?.trim()) throw new Error(`Missing required binding: ${name}`);
	return value.trim();
}

function optionalBinding(value: string | undefined): string | null {
	return value?.trim() || null;
}
