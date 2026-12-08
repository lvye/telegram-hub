import { Parser, parseDocument } from 'htmlparser2';
import { hasChildren, isTag, isText, type ChildNode, type Element } from 'domhandler';
import { safeHttpUrl } from '../utils/http-url';
import { codePointLength, escapeAttribute, escapeHtml, sliceCodePoints } from '../utils/text';

export const TELEGRAM_MESSAGE_MAX_LENGTH = 4_096;
export const TELEGRAM_CAPTION_MAX_LENGTH = 1_024;
export const ARTICLE_DESCRIPTION_MAX_LENGTH = 160;

export interface TelegramHtmlRenderOptions {
	includeEllipsisInBudget?: boolean;
	maxTextLength?: number;
	preserveLineBreaks?: boolean;
	transformText?: (text: string) => string;
}

export interface TelegramHtmlRenderResult { text: string; html: string; }
interface RenderContext { depth: number; entity: 'a' | 'blockquote' | null; styles: ReadonlySet<string>; }

const EMPTY: TelegramHtmlRenderResult = { text: '', html: '' };
const ROOT_CONTEXT: RenderContext = { depth: 0, entity: null, styles: new Set() };
const BLOCK_TAGS = new Set(['address', 'article', 'aside', 'details', 'div', 'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'main', 'nav', 'p', 'section']);
const DROPPED_TAGS = new Set(['embed', 'frame', 'iframe', 'math', 'noscript', 'object', 'script', 'style', 'svg', 'template']);
const STYLE_TAGS: Readonly<Record<string, string>> = { b: 'b', strong: 'b', i: 'i', em: 'i', u: 'u', ins: 'u', s: 's', strike: 's', del: 's' };
const TELEGRAM_TAGS = new Set(['a', 'b', 'blockquote', 'code', 'i', 'pre', 's', 'u']);
const SIMPLE_INLINE_TAGS = new Set(['b', 'i', 's', 'u']);

export function limitTelegramHtml(html: string, maxLength: number): string {
	return maxLength <= 0 ? '' : renderHtmlForTelegram(html, { includeEllipsisInBudget: true, maxTextLength: maxLength, preserveLineBreaks: true }).html;
}

export function renderHtmlForTelegram(input: string, options: TelegramHtmlRenderOptions = {}): TelegramHtmlRenderResult {
	if (!input.trim()) return { text: '', html: '' };
	const budget = options.maxTextLength;
	if (budget !== undefined && options.includeEllipsisInBudget && budget <= 0) return { text: '', html: '' };

	if (!options.transformText) {
		if (!input.includes('<') && !input.includes('&')) return renderPlainFast(input, budget, options);
		if (options.preserveLineBreaks) {
			const fast = tryFastSanitizedTelegramHtml(input, budget, Boolean(options.includeEllipsisInBudget));
			if (fast !== null) return fast;
		}
	}

	const source = budget !== undefined ? boundedHtmlPrefix(input, Math.max(0, budget), Boolean(options.transformText)) : input;
	const document = parseDocument(source, { decodeEntities: true, lowerCaseAttributeNames: true, lowerCaseTags: true, xmlMode: false });
	const rendered = renderChildren(document.children, options, ROOT_CONTEXT);
	const html = normalizeHtmlLayout(rendered.html);
	if (!html) return { text: '', html: '' };
	const text = normalizeTextLayout(rendered.text);
	if (budget === undefined || codePointLength(text, budget) <= budget) return { text, html };
	return truncateTelegramHtml(html, options.includeEllipsisInBudget ? Math.max(0, budget - 1) : Math.max(0, budget));
}

function renderPlainFast(input: string, budget: number | undefined, options: TelegramHtmlRenderOptions): TelegramHtmlRenderResult {
	const text = (options.preserveLineBreaks ? normalizeLineBreaks(input) : input.replace(/\s+/gu, ' ')).trim();
	if (!text) return { text: '', html: '' };
	if (budget === undefined) return { text, html: text };
	if (!options.includeEllipsisInBudget) {
		const s = sliceCodePoints(text, Math.max(0, budget));
		const out = s.truncated ? `${s.value}…` : s.value;
		return { text: out, html: out };
	}
	if (codePointLength(text, budget) <= budget) return { text, html: text };
	const out = `${sliceCodePoints(text, budget - 1).value}…`;
	return { text: out, html: out };
}

function tryFastSanitizedTelegramHtml(html: string, budget: number | undefined, includeEllipsis: boolean): TelegramHtmlRenderResult | null {
	if ((budget !== undefined && html.length > (budget + 16) * 6) || html.charCodeAt(0) <= 32 || html.charCodeAt(html.length - 1) <= 32) return null;
	const cutAt = budget === undefined ? Number.MAX_SAFE_INTEGER : (includeEllipsis ? Math.max(0, budget - 1) : Math.max(0, budget));
	const stack: string[] = [];
	let text = '';
	let count = 0;
	let runNewlines = 0;
	let prevSpace = false;
	let cutHtmlEnd = -1;
	let cutText = '';
	let cutStack: string[] = [];
	let i = 0;

	while (i < html.length) {
		const ch = html.charCodeAt(i);
		if (ch === 60) {
			const end = html.indexOf('>', i + 1);
			if (end < 0) return null;
			const tag = html.slice(i + 1, end);
			if (tag.startsWith('/')) {
				const name = tag.slice(1);
				if (stack.length === 0 || stack[stack.length - 1] !== name) return null;
				stack.pop();
				if (count === cutAt && cutHtmlEnd >= 0 && cutStack.length > stack.length) { cutHtmlEnd = end + 1; cutStack = stack.slice(); }
			} else if (SIMPLE_INLINE_TAGS.has(tag)) {
				if (stack.includes(tag)) return null;
				stack.push(tag);
			} else if (tag.startsWith('a href="') && tag.endsWith('"') && !stack.includes('a')) {
				const rawHref = tag.slice(8, -1).replace(/&quot;/gu, '"').replace(/&#39;/gu, "'").replace(/&lt;/gu, '<').replace(/&gt;/gu, '>').replace(/&amp;/gu, '&');
				const normalized = safeHttpUrl(rawHref, true);
				if (!normalized || escapeAttribute(normalized) !== tag.slice(8, -1)) return null;
				stack.push('a');
			} else return null;
			i = end + 1;
			continue;
		}
		let decoded = '';
		let nextIdx = i + 1;
		if (ch === 38) {
			const semi = html.indexOf(';', i + 1);
			if (semi < 0 || semi > i + 6) return null;
			const ent = html.slice(i + 1, semi);
			decoded = ent === 'amp' ? '&' : ent === 'lt' ? '<' : ent === 'gt' ? '>' : ent === 'quot' ? '"' : ent === '#39' ? "'" : '';
			if (!decoded) return null;
			runNewlines = 0; prevSpace = false; nextIdx = semi + 1;
		} else if (ch === 10) {
			if (prevSpace || ++runNewlines > 2) return null;
			decoded = '\n';
		} else if (ch === 32) {
			if (prevSpace || runNewlines > 0 || (i + 1 < html.length && html.charCodeAt(i + 1) === 10)) return null;
			prevSpace = true; decoded = ' ';
		} else if (ch < 32) return null;
		else {
			if (ch >= 0xd800 && ch <= 0xdbff && i + 1 < html.length && html.charCodeAt(i + 1) >= 0xdc00 && html.charCodeAt(i + 1) <= 0xdfff) nextIdx = i + 2;
			decoded = html.slice(i, nextIdx);
			runNewlines = 0; prevSpace = false;
		}
		if (count === cutAt && cutHtmlEnd < 0) { cutHtmlEnd = i; cutText = text; cutStack = stack.slice(); }
		text += decoded; count += 1; i = nextIdx;
		if (count === cutAt && cutHtmlEnd < 0) { cutHtmlEnd = i; cutText = text; cutStack = stack.slice(); }
	}
	if (stack.length !== 0 || count === 0) return null;
	if (budget === undefined || count <= budget) return { text, html };
	if (cutAt === 0) return { text: '…', html: '…' };
	let closed = `${html.slice(0, cutHtmlEnd)}…`;
	for (let k = cutStack.length - 1; k >= 0; k -= 1) closed += `</${cutStack[k]}>`;
	return { text: `${cutText}…`, html: closed };
}

function boundedHtmlPrefix(input: string, targetCodePoints: number, hasTransform: boolean): string {
	const needed = targetCodePoints + (hasTransform ? 64 : 12);
	if (input.length <= needed * 3) return input;
	let visible = 0;
	let atomicDepth = 0;
	let i = 0;
	while (i < input.length) {
		const code = input.charCodeAt(i);
		if (code === 60) {
			if (input.startsWith('<!--', i)) { const end = input.indexOf('-->', i + 4); i = end < 0 ? input.length : end + 3; continue; }
			const tagEnd = skipHtmlTag(input, i + 1);
			const rawTag = input.slice(i + 1, Math.min(tagEnd - 1, i + 24)).trim();
			const closing = rawTag.startsWith('/');
			const name = localTag((closing ? rawTag.slice(1) : rawTag).split(/[\s/>]/u, 1)[0] ?? '');
			if (!closing && DROPPED_TAGS.has(name) && !rawTag.endsWith('/')) {
				const closeIdx = findClosingTag(input, name, tagEnd);
				i = closeIdx < 0 ? input.length : closeIdx;
				continue;
			}
			if (name === 'table' || name === 'pre') atomicDepth = closing ? Math.max(0, atomicDepth - 1) : atomicDepth + 1;
			i = tagEnd;
			continue;
		}
		if (code === 38) {
			const semi = input.indexOf(';', i + 1);
			if (semi > 0 && semi <= i + 12) {
				const ent = input.slice(i + 1, semi).toLowerCase();
				if (ent !== 'nbsp' && ent !== '#160' && ent !== '#xa0') visible += 1;
				i = semi + 1;
			} else { visible += 1; i += 1; }
		} else if (isUnicodeSpaceCode(code)) i += 1;
		else {
			i += code >= 0xd800 && code <= 0xdbff && i + 1 < input.length && input.charCodeAt(i + 1) >= 0xdc00 && input.charCodeAt(i + 1) <= 0xdfff ? 2 : 1;
			visible += 1;
		}
		if (visible > needed && atomicDepth === 0) return input.slice(0, i);
	}
	return input;
}

function isUnicodeSpaceCode(c: number): boolean {
	return c <= 32 || c === 160 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff;
}

function skipHtmlTag(input: string, start: number): number {
	let quote = 0;
	for (let i = start; i < input.length; i += 1) {
		const ch = input.charCodeAt(i);
		if (quote !== 0) { if (ch === quote) quote = 0; }
		else if (ch === 34 || ch === 39) quote = ch;
		else if (ch === 62) return i + 1;
	}
	return input.length;
}

function findClosingTag(input: string, tagName: string, from: number): number {
	const len = tagName.length;
	for (let pos = from; pos <= input.length - len - 3; pos += 1) {
		const slash = input.indexOf('</', pos);
		if (slash < 0 || slash > input.length - len - 3) return -1;
		let matched = true;
		for (let k = 0; k < len; k += 1) {
			if ((input.charCodeAt(slash + 2 + k) | 32) !== tagName.charCodeAt(k)) { matched = false; break; }
		}
		if (matched && (input.charCodeAt(slash + 2 + len) === 62 || input.charCodeAt(slash + 2 + len) <= 32)) return skipHtmlTag(input, slash + 2);
		pos = slash + 1;
	}
	return -1;
}

function renderChildren(children: ChildNode[], options: TelegramHtmlRenderOptions, context: RenderContext): TelegramHtmlRenderResult {
	let text = '';
	let html = '';
	for (const child of children) { const r = renderNode(child, options, context); text += r.text; html += r.html; }
	return { text, html };
}

function renderNode(node: ChildNode, options: TelegramHtmlRenderOptions, context: RenderContext): TelegramHtmlRenderResult {
	if (isText(node)) {
		const raw = options.transformText?.(node.data) ?? node.data;
		const text = options.preserveLineBreaks ? normalizeLineBreaks(raw) : raw.replace(/\s+/gu, ' ');
		return text ? { text, html: escapeHtml(text) } : EMPTY;
	}
	if (!isTag(node)) return hasChildren(node) ? renderChildren(node.children, options, { ...context, depth: context.depth + 1 }) : EMPTY;

	const name = localTag(node.name);
	if (DROPPED_TAGS.has(name) || name === 'img') return EMPTY;
	if (name === 'br') return { text: '\n', html: '\n' };
	if (name === 'hr') return { text: '\n\n', html: '\n\n' };
	const childCtx = { ...context, depth: context.depth + 1 };
	if (context.depth >= 32) {
		const text = collectVisibleText(node.children, options).replace(/\s+/gu, ' ').trim();
		return text ? { text, html: escapeHtml(text) } : EMPTY;
	}
	if (name === 'code') {
		const text = collectVisibleText(node.children, options).replace(/\s+/gu, ' ').trim();
		return text ? { text, html: context.entity || context.styles.size > 0 ? escapeHtml(text) : `<code>${escapeHtml(text)}</code>` } : EMPTY;
	}
	if (name === 'pre') return renderPreBlock(collectVisibleText(node.children, options).trim(), context);
	if (name === 'table') return renderTable(node, options, context);
	if (name === 'ul' || name === 'ol') return renderList(node, options, childCtx, name === 'ol');
	if (name === 'blockquote') {
		const canWrap = context.entity === null;
		const inner = trimResult(renderChildren(node.children, options, canWrap ? { ...childCtx, entity: 'blockquote' } : childCtx));
		return inner.text ? { text: `${inner.text}\n\n`, html: canWrap ? `<blockquote>${inner.html}</blockquote>\n\n` : `${inner.html}\n\n` } : EMPTY;
	}
	if (name === 'a') {
		const href = safeHttpUrl(node.attribs.href, true);
		const canWrap = Boolean(href) && context.entity === null;
		const inner = renderChildren(node.children, options, canWrap ? { ...childCtx, entity: 'a' } : childCtx);
		return !inner.text || !canWrap || !href ? inner : { text: inner.text, html: `<a href="${escapeAttribute(href)}">${inner.html}</a>` };
	}
	const style = STYLE_TAGS[name];
	if (style) {
		const dup = context.styles.has(style);
		const inner = renderChildren(node.children, options, dup ? childCtx : { ...childCtx, styles: new Set([...context.styles, style]) });
		return !inner.text || dup ? inner : { text: inner.text, html: `<${style}>${inner.html}</${style}>` };
	}
	const inner = renderChildren(node.children, options, childCtx);
	if (!BLOCK_TAGS.has(name)) return inner;
	const block = trimResult(inner);
	return block.text ? { text: `${block.text}\n\n`, html: `${block.html}\n\n` } : EMPTY;
}

function renderPreBlock(text: string, context: RenderContext): TelegramHtmlRenderResult {
	if (!text) return EMPTY;
	const plain = context.entity || context.styles.size > 0;
	return { text: plain ? `${text}\n\n` : `\0${text}\0\n\n`, html: plain ? `${escapeHtml(text)}\n\n` : `<pre>${escapeHtml(text)}</pre>\n\n` };
}

function renderList(element: Element, options: TelegramHtmlRenderOptions, childCtx: RenderContext, ordered: boolean): TelegramHtmlRenderResult {
	const items = element.children.filter((c): c is Element => isTag(c) && localTag(c.name) === 'li');
	if (items.length === 0) return renderChildren(element.children, options, childCtx);
	const rendered = items.map((item, idx) => {
		const c = trimResult(renderChildren(item.children, options, childCtx));
		const p = ordered ? `${idx + 1}. ` : '• ';
		return { text: `${p}${c.text}`.trimEnd(), html: `${escapeHtml(p)}${c.html}`.trimEnd() };
	}).filter((i) => i.text.trim());
	return { text: `${rendered.map((i) => i.text).join('\n')}\n\n`, html: `${rendered.map((i) => i.html).join('\n')}\n\n` };
}

function renderTable(element: Element, options: TelegramHtmlRenderOptions, context: RenderContext): TelegramHtmlRenderResult {
	const trs: Element[] = [];
	const stack = [...element.children].reverse();
	while (stack.length > 0) {
		const child = stack.pop()!;
		if (!isTag(child)) continue;
		const name = localTag(child.name);
		if (name === 'tr') trs.push(child);
		else if (!DROPPED_TAGS.has(name)) stack.push(...[...child.children].reverse());
	}
	const rows = trs.map((row) => row.children
		.filter((c): c is Element => isTag(c) && (localTag(c.name) === 'td' || localTag(c.name) === 'th'))
		.map((cell) => collectVisibleText(cell.children, options).replace(/\s+/gu, ' ').trim())
		.filter(Boolean).join(' | ')).filter(Boolean);
	return renderPreBlock(rows.join('\n'), context);
}

function collectVisibleText(children: ChildNode[], options: TelegramHtmlRenderOptions): string {
	let result = '';
	const stack = [...children].reverse();
	while (stack.length > 0) {
		const child = stack.pop()!;
		if (isText(child)) result += options.transformText?.(child.data) ?? child.data;
		else if (!isTag(child)) { if (hasChildren(child)) stack.push(...[...child.children].reverse()); }
		else {
			const name = localTag(child.name);
			if (DROPPED_TAGS.has(name) || name === 'img') continue;
			if (name === 'br') result += '\n';
			else stack.push(...[...child.children].reverse());
		}
	}
	return result;
}

function localTag(name: string): string {
	const lower = name.toLowerCase();
	const colon = lower.lastIndexOf(':');
	return colon >= 0 ? lower.slice(colon + 1) : lower;
}

function normalizeLineBreaks(value: string): string {
	return value.replace(/\r\n?/gu, '\n').replace(/[\t\f\v ]+/gu, ' ').replace(/ *\n */gu, '\n').replace(/\n{3,}/gu, '\n\n');
}

function trimResult(f: TelegramHtmlRenderResult): TelegramHtmlRenderResult {
	return { text: f.text.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/gu, ''), html: f.html.trim() };
}

function normalizeHtmlLayout(v: string): string {
	return !v.includes('<pre>') ? normalizeLineBreaks(v).trim() : v.split(/(<pre>[\s\S]*?<\/pre>)/gu).map((p) => (p.startsWith('<pre>') ? p : normalizeLineBreaks(p))).join('').trim();
}

function normalizeTextLayout(v: string): string {
	return !v.includes('\0') ? normalizeLineBreaks(v).trim() : v.split(/(\0[\s\S]*?\0)/gu).map((p) => (p.startsWith('\0') ? p.slice(1, -1) : normalizeLineBreaks(p))).join('').trim();
}

function truncateTelegramHtml(html: string, maxTextLength: number): TelegramHtmlRenderResult {
	if (maxTextLength <= 0) return { text: '…', html: '…' };
	let text = '';
	let renderedHtml = '';
	let remaining = maxTextLength;
	let truncated = false;
	const openTags: string[] = [];
	const pendingTags: Array<{ name: string; openHtml: string }> = [];

	const parser = new Parser({
		onopentag(name, attributes) {
			if (truncated || !TELEGRAM_TAGS.has(name)) return;
			if (name === 'a') {
				const href = safeHttpUrl(attributes.href, true);
				if (href) pendingTags.push({ name, openHtml: `<a href="${escapeAttribute(href)}">` });
			} else pendingTags.push({ name, openHtml: `<${name}>` });
		},
		ontext(value) {
			if (truncated || !value) return;
			const sliced = sliceCodePoints(value, remaining);
			if (sliced.count > 0 && pendingTags.length > 0) {
				for (const tag of pendingTags) { renderedHtml += tag.openHtml; openTags.push(tag.name); }
				pendingTags.length = 0;
			}
			text += sliced.value;
			renderedHtml += escapeHtml(sliced.value);
			remaining -= sliced.count;
			if (remaining === 0) { text += '…'; renderedHtml += '…'; truncated = true; pendingTags.length = 0; }
		},
		onclosetag(name) {
			if (truncated || !TELEGRAM_TAGS.has(name)) return;
			for (let idx = pendingTags.length - 1; idx >= 0; idx -= 1) {
				if (pendingTags[idx]!.name === name) { pendingTags.length = idx; return; }
			}
			const pos = openTags.lastIndexOf(name);
			if (pos < 0) return;
			for (let idx = openTags.length - 1; idx >= pos; idx -= 1) renderedHtml += `</${openTags[idx]}>`;
			openTags.length = pos;
		},
	}, { decodeEntities: true, lowerCaseAttributeNames: true, lowerCaseTags: true, xmlMode: false });
	parser.end(html);

	for (let idx = openTags.length - 1; idx >= 0; idx -= 1) renderedHtml += `</${openTags[idx]}>`;
	return { text, html: renderedHtml };
}
