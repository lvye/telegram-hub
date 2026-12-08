import type { DeliveryDestinationConfig } from '../config';
import type { DeliveryLease } from '../domain/delivery';
import { safeHttpUrl } from '../utils/http-url';
import { codePointLength, escapeAttribute, escapeHtml } from '../utils/text';
import {
	ARTICLE_DESCRIPTION_MAX_LENGTH,
	limitTelegramHtml,
	renderHtmlForTelegram,
	TELEGRAM_CAPTION_MAX_LENGTH,
	TELEGRAM_MESSAGE_MAX_LENGTH,
} from './telegram-html-serializer';

export function formatTelegramMessage(delivery: DeliveryLease, destination: DeliveryDestinationConfig): string {
	const maxLength = delivery.imageUrl ? TELEGRAM_CAPTION_MAX_LENGTH : TELEGRAM_MESSAGE_MAX_LENGTH;
	if (destination.messageFormat === 'twitter') {
		return withSourceLink(escapeHtml(delivery.title ?? ''), formatLink(delivery.link, '查看原文'), maxLength, `${escapeHtml(delivery.author ?? 'Unknown User')}:`);
	}
	const descriptionHtml = delivery.formattedDescription
		? renderHtmlForTelegram(delivery.formattedDescription, { maxTextLength: ARTICLE_DESCRIPTION_MAX_LENGTH, preserveLineBreaks: true }).html
		: delivery.description ? escapeHtml(delivery.description) : '';
	const body = [delivery.title ? `<b>${escapeHtml(delivery.title)}</b>` : '', descriptionHtml].filter(Boolean).join('\n\n');
	return withSourceLink(body, formatLink(delivery.link, '阅读更多'), maxLength);
}

function withSourceLink(body: string, link: string, maxLength: number, author = ''): string {
	const linkLength = link ? codePointLength(renderHtmlForTelegram(link).text) : 0;
	const hasBody = Boolean(body.trim());
	const minBodyReserve = hasBody && author ? Math.min(32, Math.max(2, Math.floor((maxLength - linkLength - 4) / 4))) : 0;
	const authorBudget = author ? Math.max(0, maxLength - linkLength - (link ? 1 : 0) - (hasBody ? minBodyReserve + 2 : 0)) : 0;
	const footer = [author ? limitTelegramHtml(author, authorBudget) : '', link].filter(Boolean).join(' ');
	const footerLength = footer ? codePointLength(renderHtmlForTelegram(footer, { preserveLineBreaks: true }).text) : 0;
	const limitedBody = hasBody ? limitTelegramHtml(body, Math.max(0, maxLength - footerLength - (footer ? 2 : 0))) : '';
	return [limitedBody, footer].filter(Boolean).join('\n\n');
}

function formatLink(link: string | null, label: string): string {
	const safeLink = safeHttpUrl(link);
	return safeLink ? `<a href="${escapeAttribute(safeLink)}">${escapeHtml(label)}</a>` : '';
}
