import { parseDocument } from 'htmlparser2';
import { hasChildren, isTag, type ChildNode } from 'domhandler';
import { renderHtmlForTelegram } from '../delivery/telegram-html-serializer';
import type { ParsedFeedItem } from '../domain/ingestion';
import { errorMessage, sliceCodePoints } from '../utils/text';
import { XMLParser } from '../utils/xml-parser';

const VALID_URL_CHARS = /^https?:\/\/[a-zA-Z0-9\-._~:/?#[\]@!$&'()*+,;=%]+$/u;
const VALID_IMAGE_PATTERN = /\.(?:gif|jpe?g|png|webp)(?:\?|$)/iu;

export function twitterParser(content: string): ParsedFeedItem[] {
	try {
		return XMLParser.parseRSS(content).map((item) => {
			const fullDescription = renderHtmlForTelegram(item.description).text;
			const sliced = sliceCodePoints(fullDescription, 400);
			const author = item.author?.trim() || fullDescription.match(/—\s*([^(]+)\s*\(/u)?.[1]?.trim() || 'Unknown User';
			const candidates = [...(item.imageCandidates ?? (item.image ? [item.image] : [])), ...descriptionImageUrls(item.description)];
			return { ...item, description: sliced.truncated ? `${sliced.value}…` : sliced.value, author, image: firstValidImageUrl(candidates, item.guid) };
		});
	} catch (error) {
		throw new Error('Failed to parse Twitter feed', { cause: error });
	}
}

function descriptionImageUrls(description: string): string[] {
	if (!description.includes('<img') && !description.includes('<IMG')) return [];
	const urls: string[] = [];
	const stack: ChildNode[] = [...parseDocument(description, { decodeEntities: true, lowerCaseAttributeNames: true, lowerCaseTags: true }).children].reverse();
	while (stack.length > 0) {
		const node = stack.pop()!;
		if (isTag(node) && node.name === 'img' && node.attribs.src?.trim()) urls.push(node.attribs.src.trim());
		if (hasChildren(node)) stack.push(...[...node.children].reverse());
	}
	return [...new Set(urls)];
}

function firstValidImageUrl(urls: string[], itemGuid: string): string | null {
	for (const raw of urls) {
		const cleanUrl = raw.trim();
		try {
			const parsed = new URL(cleanUrl);
			if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && (cleanUrl.includes('pbs.twimg.com/media/') || VALID_IMAGE_PATTERN.test(cleanUrl)) && VALID_URL_CHARS.test(cleanUrl)) {
				return cleanUrl;
			}
			console.info({ event: 'invalid_image_url', itemId: itemGuid, url: cleanUrl });
		} catch (error) {
			console.error({ event: 'image_url_validation_failed', itemId: itemGuid, originalUrl: raw, error: errorMessage(error) });
		}
	}
	return null;
}
