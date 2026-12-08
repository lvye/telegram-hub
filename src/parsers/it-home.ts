import { ARTICLE_DESCRIPTION_MAX_LENGTH, renderHtmlForTelegram } from '../delivery/telegram-html-serializer';
import type { ParsedFeedItem } from '../domain/ingestion';
import { XMLParser } from '../utils/xml-parser';

export function itHomeParser(content: string): ParsedFeedItem[] {
	try {
		return XMLParser.parseRSS(content).map((item) => {
			const rendered = renderHtmlForTelegram(item.description, {
				maxTextLength: ARTICLE_DESCRIPTION_MAX_LENGTH,
				preserveLineBreaks: true,
				transformText: (text) => text.replace(/\u00a0/gu, ''),
			});
			return { ...item, description: rendered.text, formattedDescription: rendered.html || undefined };
		});
	} catch (error) {
		throw new Error('Failed to parse IT Home feed', { cause: error });
	}
}
