import { XMLParser as FastXmlParser } from 'fast-xml-parser';
import { renderHtmlForTelegram } from '../delivery/telegram-html-serializer';
import type { ParsedFeedItem } from '../domain/ingestion';
import { decodeHtmlEntities, escapeHtml, isRecord } from './text';

type XmlRecord = Record<string, unknown>;
type FeedKind = 'atom' | 'rss';

const parser = new FastXmlParser({
	allowBooleanAttributes: true, ignoreAttributes: false, ignoreDeclaration: true, ignorePiTags: true,
	parseAttributeValue: false, parseTagValue: false, processEntities: false, removeNSPrefix: true,
	stopNodes: ['*.description', '*.encoded', '*.summary', '*.content', '*.title'], trimValues: false,
});

export class XMLParser {
	static parseRSS(content: string): ParsedFeedItem[] {
		try {
			if (containsDtdDeclaration(content)) throw new Error('DOCTYPE and ENTITY declarations are not supported');
			const document = asRecord(parser.parse(content));
			const { entries, kind } = findFeedEntries(document);
			if (entries.length === 0) throw new Error('No items found in RSS or Atom feed');
			return entries.map((entry) => this.parseBaseItem(entry, kind));
		} catch (error) {
			throw new Error(`Failed to parse RSS feed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
		}
	}

	static parseDate(dateStr: string): string | null {
		if (!dateStr) return null;
		const ts = Date.parse(dateStr);
		return Number.isFinite(ts) ? new Date(ts).toISOString() : null;
	}

	private static parseBaseItem(entry: XmlRecord, kind: FeedKind): ParsedFeedItem {
		const link = kind === 'atom' ? atomLink(entry.link) : xmlScalar(entry.link);
		const imageCandidates = mediaImageUrls(entry.content);
		return {
			guid: (kind === 'atom' ? xmlScalar(entry.id) : xmlScalar(entry.guid)) || link,
			title: kind === 'atom' ? atomTitle(entry.title) : xmlScalar(entry.title),
			description: kind === 'atom' ? firstAtomDescription(entry.content, entry.summary) : firstDescription(entry.description, entry.encoded),
			link,
			pubDate: this.parseDate(kind === 'atom' ? xmlScalar(entry.published) || xmlScalar(entry.updated) : xmlScalar(entry.pubDate)),
			author: kind === 'atom' ? atomAuthor(entry.author) : asArray(entry.creator).map(xmlScalar).find(Boolean),
			image: imageCandidates[0] ?? null,
			imageCandidates: imageCandidates.length > 0 ? imageCandidates : undefined,
		};
	}
}

function findFeedEntries(document: XmlRecord): { entries: XmlRecord[]; kind: FeedKind } {
	const rssItems = records(asRecord(asRecord(document.rss).channel ?? document.channel).item);
	if (rssItems.length > 0) return { entries: rssItems, kind: 'rss' };
	const atomEntries = records(asRecord(document.feed).entry);
	return atomEntries.length > 0 ? { entries: atomEntries, kind: 'atom' } : { entries: records(asRecord(document.RDF).item), kind: 'rss' };
}

function firstDescription(...values: unknown[]): string {
	return values.flatMap(asArray).map(htmlSource).find((d) => Boolean(d.trim())) ?? '';
}

function firstAtomDescription(...values: unknown[]): string {
	for (const value of values.flatMap(asArray)) {
		if (isMediaNode(value)) continue;
		const type = xmlScalar(asRecord(value)['@_type']).toLowerCase() || 'text';
		const desc = type === 'text' || type.startsWith('text/plain') ? escapeHtml(xmlScalar(value)) : htmlSource(value);
		if (desc.trim()) return desc;
	}
	return '';
}

function atomTitle(value: unknown): string {
	const type = xmlScalar(asRecord(value)['@_type']).toLowerCase() || 'text';
	return type === 'text' || type.startsWith('text/plain') ? xmlScalar(value) : renderHtmlForTelegram(htmlSource(value)).text;
}

function htmlSource(value: unknown): string {
	const raw = rawScalar(value).trim();
	return !raw ? '' : raw.startsWith('<![CDATA[') && raw.endsWith(']]>') ? raw.slice(9, -3).trim() : decodeHtmlEntities(raw);
}

function xmlScalar(value: unknown): string {
	const raw = rawScalar(value).trim();
	if (!raw) return '';
	return decodeHtmlEntities(raw.startsWith('<![CDATA[') && raw.endsWith(']]>') ? raw.slice(9, -3) : raw).trim();
}

function rawScalar(value: unknown): string {
	if (value === undefined || value === null) return '';
	if (typeof value === 'string') return value;
	if (typeof value === 'number' || typeof value === 'boolean') return String(value);
	if (Array.isArray(value)) return rawScalar(value[0]);
	const r = asRecord(value);
	return rawScalar(r['#text'] ?? r['#cdata']);
}

function atomLink(value: unknown): string {
	const links = records(value);
	const pref = links.find((l) => { const rel = xmlScalar(l['@_rel']); return !rel || rel === 'alternate'; }) ?? links[0];
	return pref ? xmlScalar(pref['@_href']) || xmlScalar(pref['#text']) : xmlScalar(value);
}

function atomAuthor(value: unknown): string | undefined {
	for (const a of asArray(value)) {
		const name = xmlScalar(asRecord(a).name) || xmlScalar(a);
		if (name) return name;
	}
	return undefined;
}

function mediaImageUrls(value: unknown): string[] {
	const urls: string[] = [];
	for (const m of records(value)) {
		const med = xmlScalar(m['@_medium']).toLowerCase();
		const typ = xmlScalar(m['@_type']).toLowerCase();
		if (isMediaNode(m) && (med === 'image' || typ.startsWith('image/'))) {
			const url = xmlScalar(m['@_url']);
			if (url) urls.push(url);
		}
	}
	return [...new Set(urls)];
}

function isMediaNode(v: unknown): boolean {
	const m = asRecord(v);
	return Boolean(m['@_url'] ?? m['@_src']) && Boolean(m['@_medium'] ?? m['@_type']);
}

export function containsDtdDeclaration(content: string): boolean {
	if (!content.includes('<!')) return false;
	let index = 0;
	while (index < content.length) {
		const open = content.indexOf('<', index);
		if (open < 0) return false;
		if (content.startsWith('<![CDATA[', open)) {
			const end = content.indexOf(']]>', open + 9);
			if (end < 0) return false;
			index = end + 3;
			continue;
		}
		if (content.startsWith('<!--', open)) {
			const end = content.indexOf('-->', open + 4);
			if (end < 0) return false;
			index = end + 3;
			continue;
		}
		if (content.startsWith('<?', open)) {
			const end = content.indexOf('?>', open + 2);
			if (end < 0) return false;
			index = end + 2;
			continue;
		}
		if (content.startsWith('<!', open)) {
			let s = open + 2;
			while (s < content.length && content.charCodeAt(s) <= 32) s += 1;
			const decl = content.slice(s, s + 8).toUpperCase();
			if (decl.startsWith('DOCTYPE') || decl.startsWith('ENTITY')) return true;
		}
		index = skipXmlTag(content, open + 1);
	}
	return false;
}

function skipXmlTag(content: string, start: number): number {
	let quote = 0;
	for (let i = start; i < content.length; i += 1) {
		const ch = content.charCodeAt(i);
		if (quote !== 0) { if (ch === quote) quote = 0; }
		else if (ch === 34 || ch === 39) quote = ch;
		else if (ch === 62) return i + 1;
	}
	return content.length;
}

function records(v: unknown): XmlRecord[] { return asArray(v).map(asRecord).filter((r) => Object.keys(r).length > 0); }
function asArray(v: unknown): unknown[] { return v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]; }
function asRecord(v: unknown): XmlRecord { return isRecord(v) ? v : {}; }
