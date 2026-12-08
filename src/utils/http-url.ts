import { TEXT_DECODER, stringValue } from './text';

export const MAX_HTTP_URL_LENGTH = 2_048;
const TWITTER_HOSTS = new Set(['twitter.com', 'www.twitter.com', 'x.com', 'www.x.com']);

function hasControlOrWhitespace(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x20 || code === 0x7f) return true;
	}
	return false;
}

export function safeHttpUrl(value: unknown, normalize = false): string | null {
	const trimmed = stringValue(value);
	if (!trimmed || trimmed.length > MAX_HTTP_URL_LENGTH || hasControlOrWhitespace(trimmed)) return null;
	try {
		const url = new URL(trimmed);
		if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
		const serialized = url.toString();
		return serialized.length <= MAX_HTTP_URL_LENGTH ? (normalize ? serialized : trimmed) : null;
	} catch {
		return null;
	}
}

export function assertHttpUrl(value: string, label: string, httpsOnly = false): void {
	try {
		const url = new URL(value);
		if (url.protocol === 'https:' || (!httpsOnly && url.protocol === 'http:')) return;
	} catch { /* sanitized below */ }
	throw new Error(`${label} must be an ${httpsOnly ? 'HTTPS' : 'HTTP(S)'} URL`);
}

export function canonicalTwitterIdentity(link: string | null): { externalId: string; link: string } | null {
	if (!link) return null;
	try {
		const url = new URL(link);
		if (!TWITTER_HOSTS.has(url.hostname.toLowerCase())) return null;
		const match = url.pathname.match(/^\/([^/]+)\/status\/(\d+)/u);
		return match ? { externalId: `twitter:${match[2]}`, link: `https://x.com/${match[1]}/status/${match[2]}` } : null;
	} catch {
		return null;
	}
}

export function tweetSnowflake(identity: string | null | undefined): bigint {
	const digits = identity?.replace(/^twitter:/u, '') ?? '';
	return /^\d+$/u.test(digits) ? BigInt(digits) : -1n;
}

export async function readBodyWithLimit(response: Response, maxBytes: number, label: string): Promise<string> {
	const contentLength = Number(response.headers.get('content-length'));
	if (Number.isFinite(contentLength) && contentLength > maxBytes) {
		await response.body?.cancel();
		throw new Error(`${label} exceeds ${maxBytes} bytes`);
	}
	if (!response.body) return '';
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let totalBytes = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			totalBytes += value.byteLength;
			if (totalBytes > maxBytes) {
				await reader.cancel(`${label} exceeded byte limit`);
				throw new Error(`${label} exceeds ${maxBytes} bytes`);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	if (chunks.length <= 1) return chunks.length === 0 ? '' : TEXT_DECODER.decode(chunks[0]);
	const body = new Uint8Array(totalBytes);
	let offset = 0;
	for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
	return TEXT_DECODER.decode(body);
}
