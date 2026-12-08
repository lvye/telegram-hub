import type { TelegramParseMode } from '../config';
import { safeHttpUrl } from '../utils/http-url';
import { errorMessage } from '../utils/text';
import { limitTelegramHtml, TELEGRAM_CAPTION_MAX_LENGTH, TELEGRAM_MESSAGE_MAX_LENGTH } from './telegram-html-serializer';

export class RetryableDeliveryError extends Error {
	constructor(message: string, readonly code: string, readonly retryAfterSeconds?: number) {
		super(message);
		this.name = 'RetryableDeliveryError';
	}
}

export class PermanentDeliveryError extends Error {
	constructor(message: string, readonly code: string) {
		super(message);
		this.name = 'PermanentDeliveryError';
	}
}

interface TelegramResponse {
	ok?: boolean;
	error_code?: number;
	description?: string;
	parameters?: { retry_after?: number };
	result?: { message_id?: number };
}

export interface TelegramSendResult { messageId: string | null; }

export class TelegramClient {
	constructor(private readonly token: string, private readonly requestTimeoutMs: number) {}

	async sendMessage(chatId: string, message: string, parseMode: TelegramParseMode, linkPreviewUrl: string | null = null, messageThreadId: number | null = null): Promise<TelegramSendResult> {
		const previewUrl = safeHttpUrl(linkPreviewUrl);
		return this.request('sendMessage', {
			chat_id: chatId,
			...(messageThreadId ? { message_thread_id: messageThreadId } : {}),
			text: limitTelegramHtml(message, TELEGRAM_MESSAGE_MAX_LENGTH),
			parse_mode: parseMode,
			...(previewUrl ? { link_preview_options: { url: previewUrl } } : {}),
		});
	}

	async sendPhoto(chatId: string, photo: string, caption: string, parseMode: TelegramParseMode, messageThreadId: number | null = null): Promise<TelegramSendResult> {
		return this.request('sendPhoto', {
			chat_id: chatId,
			...(messageThreadId ? { message_thread_id: messageThreadId } : {}),
			photo,
			caption: limitTelegramHtml(caption, TELEGRAM_CAPTION_MAX_LENGTH),
			parse_mode: parseMode,
		});
	}

	private async request(method: string, payload: Record<string, unknown>): Promise<TelegramSendResult> {
		let response: Response;
		try {
			response = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
				method: 'POST', headers: { 'content-type': 'application/json' },
				body: JSON.stringify(payload), signal: AbortSignal.timeout(this.requestTimeoutMs),
			});
		} catch {
			throw new RetryableDeliveryError('Telegram network request failed', 'TELEGRAM_NETWORK_ERROR');
		}
		let result: TelegramResponse;
		try {
			result = await response.json<TelegramResponse>();
		} catch (error) {
			throw new RetryableDeliveryError(`Telegram returned an invalid JSON response: ${errorMessage(error)}`, 'TELEGRAM_INVALID_RESPONSE');
		}
		if (!response.ok || !result.ok) {
			const description = result.description ?? `Telegram returned HTTP ${response.status}`;
			const code = result.error_code ?? response.status;
			if (code === 429) throw new RetryableDeliveryError(description, 'TELEGRAM_RATE_LIMITED', result.parameters?.retry_after);
			if (code === 408 || code >= 500) throw new RetryableDeliveryError(description, `TELEGRAM_${code}`);
			throw new PermanentDeliveryError(description, `TELEGRAM_${code}`);
		}
		return { messageId: result.result?.message_id?.toString() ?? null };
	}
}
