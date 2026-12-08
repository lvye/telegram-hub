export const TEXT_ENCODER = new TextEncoder();
export const TEXT_DECODER = new TextDecoder();

const NAMED_ENTITIES: Readonly<Record<string, string>> = { amp: '&', apos: "'", gt: '>', lt: '<', nbsp: ' ', quot: '"' };

export function escapeHtml(value: string): string {
	return /[&<>]/u.test(value) ? value.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;') : value;
}

export function escapeAttribute(value: string): string {
	return /[&<>"']/u.test(value) ? escapeHtml(value).replace(/"/gu, '&quot;').replace(/'/gu, '&#39;') : value;
}

export function codePointLength(value: string, stopAfter = Number.MAX_SAFE_INTEGER): number {
	let count = 0;
	for (let i = 0; i < value.length; i += 1) {
		const c = value.charCodeAt(i);
		if (c >= 0xd800 && c <= 0xdbff && i + 1 < value.length && value.charCodeAt(i + 1) >= 0xdc00 && value.charCodeAt(i + 1) <= 0xdfff) i += 1;
		if (++count > stopAfter) return count;
	}
	return count;
}

export function sliceCodePoints(value: string, maxCodePoints: number): { value: string; count: number; truncated: boolean } {
	if (maxCodePoints <= 0) return { value: '', count: 0, truncated: value.length > 0 };
	let count = 0;
	let i = 0;
	while (i < value.length && count < maxCodePoints) {
		const c = value.charCodeAt(i);
		i += c >= 0xd800 && c <= 0xdbff && i + 1 < value.length && value.charCodeAt(i + 1) >= 0xdc00 && value.charCodeAt(i + 1) <= 0xdfff ? 2 : 1;
		count += 1;
	}
	return { value: i === value.length ? value : value.slice(0, i), count, truncated: i < value.length };
}

export function decodeHtmlEntities(text: string): string {
	if (!text.includes('&')) return text;
	return text.replace(/&(?:#(\d+)|#x([\da-f]+)|([a-z]+));/gi, (m, dec?: string, hex?: string, name?: string) => {
		if (name) return NAMED_ENTITIES[name.toLowerCase()] ?? m;
		const cp = Number.parseInt(dec ?? hex ?? '', dec ? 10 : 16);
		if (!Number.isInteger(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return m;
		if ((cp < 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) || (cp >= 0x7f && cp <= 0x9f)) return m;
		return String.fromCodePoint(cp);
	});
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function tryParseJsonObject(body: string): Record<string, unknown> | null {
	try {
		const parsed: unknown = JSON.parse(body);
		return isRecord(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

export function jsonObject(body: string, label: string): Record<string, unknown> {
	const parsed = tryParseJsonObject(body);
	if (!parsed) throw new Error(`${label} must be an object`);
	return parsed;
}

export function stringValue(value: unknown): string | null {
	return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function requiredString(value: unknown, name: string, prefix: string): string {
	const trimmed = stringValue(value);
	if (!trimmed) throw new Error(`${prefix} ${name} must not be empty`);
	return trimmed;
}

export function boundedInteger(value: unknown, name: string, min: number, max: number, prefix: string): number {
	if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) {
		throw new Error(`${prefix} ${name} must be an integer from ${min} to ${max}`);
	}
	return Number(value);
}

export function twitterHandle(value: unknown, prefix: string, field = 'userName'): string {
	const handle = requiredString(value, field, prefix).replace(/^@/u, '');
	if (!/^[A-Za-z0-9_]{1,15}$/u.test(handle)) throw new Error(`${prefix} ${field} is invalid: ${handle}`);
	return handle;
}

export function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
export function unixNow(): number { return Math.floor(Date.now() / 1_000); }
export function clampDelay(value: number): number { return Math.min(86_400, Math.max(1, Math.ceil(value))); }
