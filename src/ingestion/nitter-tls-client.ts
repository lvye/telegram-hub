import { connect } from 'cloudflare:sockets';
import { TEXT_DECODER, TEXT_ENCODER } from '../utils/text';

const MAX_RESPONSE_HEADER_BYTES = 64 * 1024;
const FORWARDED_HEADERS = ['host', 'accept', 'accept-language', 'accept-encoding', 'if-none-match', 'if-modified-since', 'user-agent', 'connection'];

export type NitterRssTransport = (
	input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1], timeoutMs: number, maxBodyBytes: number,
) => Promise<Response>;

export const fetchNitterRssOverTls: NitterRssTransport = async (input, init, timeoutMs, maxBodyBytes) => {
	const request = new Request(input, init);
	const url = new URL(request.url);
	if (request.method !== 'GET') throw new Error('Nitter TLS transport only supports GET');
	if (url.protocol !== 'https:' || (url.port && url.port !== '443')) throw new Error('Nitter TLS transport requires HTTPS on port 443');
	if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new Error('Nitter TLS transport timeout must be a positive integer');

	const socket = connect({ hostname: url.hostname, port: 443 }, { secureTransport: 'on', allowHalfOpen: true });
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		const expired = new Promise<never>((_, reject) => {
			timeout = setTimeout(() => reject(new Error(`Nitter TLS request timed out after ${timeoutMs} ms`)), timeoutMs);
		});
		return await Promise.race([readSocketResponse(socket, request, url, maxBodyBytes), expired]);
	} finally {
		if (timeout !== undefined) clearTimeout(timeout);
		await socket.close().catch(() => undefined);
	}
};

async function readSocketResponse(socket: ReturnType<typeof connect>, request: Request, url: URL, maxBodyBytes: number): Promise<Response> {
	await socket.opened;
	const writer = socket.writable.getWriter();
	const headers = new Headers(request.headers);
	headers.set('accept-encoding', 'identity');
	headers.set('connection', 'close');
	headers.set('host', url.hostname);
	const lines = [
		`GET ${url.pathname}${url.search} HTTP/1.1`,
		...FORWARDED_HEADERS.flatMap((name) => {
			const value = headers.get(name);
			return value ? [`${name.replace(/(?:^|-)([a-z])/gu, (m) => m.toUpperCase())}: ${value}`] : [];
		}),
		'', '',
	];
	await writer.write(TEXT_ENCODER.encode(lines.join('\r\n')));
	writer.releaseLock();

	const reader = socket.readable.getReader();
	const chunks: Uint8Array[] = [];
	let totalBytes = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			totalBytes += value.byteLength;
			if (totalBytes > maxBodyBytes + MAX_RESPONSE_HEADER_BYTES) throw bodyTooLarge(maxBodyBytes);
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return decodeNitterHttpResponse(joinBytes(chunks, totalBytes), maxBodyBytes);
}

export function decodeNitterHttpResponse(raw: Uint8Array, maxBodyBytes: number): Response {
	const headerEnd = findHeaderEnd(raw);
	if (headerEnd < 0) throw new Error('Nitter TLS response has invalid or oversized headers');
	const [statusLine, ...headerLines] = TEXT_DECODER.decode(raw.subarray(0, headerEnd)).split('\r\n');
	const statusMatch = statusLine?.match(/^HTTP\/1\.[01] (\d{3})(?: (.*))?$/u);
	if (!statusMatch) throw new Error('Nitter TLS response has an invalid status line');
	const status = Number(statusMatch[1]);
	if (status < 200 || status > 599) throw new Error(`Nitter TLS response returned unsupported HTTP ${status}`);

	const headers = new Headers();
	for (const line of headerLines) {
		const sep = line.indexOf(':');
		if (sep <= 0) throw new Error('Nitter TLS response has an invalid header');
		headers.append(line.slice(0, sep).trim(), line.slice(sep + 1).trim());
	}
	const encoding = headers.get('content-encoding')?.toLowerCase();
	if (encoding && encoding !== 'identity') throw new Error(`Nitter TLS response uses unsupported encoding ${encoding}`);
	if (status === 204 || status === 304) return new Response(null, { status, statusText: statusMatch[2] ?? '', headers });

	const encodedBody = raw.subarray(headerEnd + 4);
	const body = headers.get('transfer-encoding')?.toLowerCase().includes('chunked')
		? decodeChunkedBody(encodedBody, maxBodyBytes)
		: contentLengthBody(encodedBody, headers.get('content-length'), maxBodyBytes);
	return new Response(body, { status, statusText: statusMatch[2] ?? '', headers });
}

function findHeaderEnd(raw: Uint8Array): number {
	const limit = Math.min(raw.byteLength - 4, MAX_RESPONSE_HEADER_BYTES);
	for (let pos = 0; pos <= limit;) {
		const cr = raw.indexOf(13, pos);
		if (cr < 0 || cr > limit) return -1;
		if (raw[cr + 1] === 10 && raw[cr + 2] === 13 && raw[cr + 3] === 10) return cr;
		pos = cr + 1;
	}
	return -1;
}

function findCrlf(buf: Uint8Array, from: number): number {
	const limit = buf.byteLength - 2;
	for (let pos = from; pos <= limit;) {
		const cr = buf.indexOf(13, pos);
		if (cr < 0 || cr > limit) return -1;
		if (buf[cr + 1] === 10) return cr;
		pos = cr + 1;
	}
	return -1;
}

function contentLengthBody(body: Uint8Array, contentLength: string | null, maxBodyBytes: number): Uint8Array {
	if (contentLength === null) {
		if (body.byteLength > maxBodyBytes) throw bodyTooLarge(maxBodyBytes);
		return body;
	}
	if (!/^\d+$/u.test(contentLength)) throw new Error('Nitter TLS response has invalid content-length');
	const expected = Number(contentLength);
	if (!Number.isSafeInteger(expected)) throw new Error('Nitter TLS content-length is unsafe');
	if (expected > maxBodyBytes) throw bodyTooLarge(maxBodyBytes);
	if (body.byteLength < expected) throw new Error('Nitter TLS response body is truncated');
	return body.subarray(0, expected);
}

function decodeChunkedBody(encoded: Uint8Array, maxBodyBytes: number): Uint8Array {
	const chunks: Uint8Array[] = [];
	let offset = 0;
	let totalBytes = 0;
	while (offset < encoded.byteLength) {
		const lineEnd = findCrlf(encoded, offset);
		if (lineEnd < 0) throw new Error('Nitter TLS response has an invalid chunk size');
		const size = parseChunkHexSize(encoded, offset, lineEnd);
		offset = lineEnd + 2;
		if (size === 0) return joinBytes(chunks, totalBytes);
		if (size > maxBodyBytes - totalBytes) throw bodyTooLarge(maxBodyBytes);
		const chunkEnd = offset + size;
		if (chunkEnd + 2 > encoded.byteLength || encoded[chunkEnd] !== 13 || encoded[chunkEnd + 1] !== 10) {
			throw new Error('Nitter TLS response contains a truncated chunk');
		}
		chunks.push(encoded.subarray(offset, chunkEnd));
		totalBytes += size;
		offset = chunkEnd + 2;
	}
	throw new Error('Nitter TLS response is missing the final chunk');
}

function parseChunkHexSize(buf: Uint8Array, start: number, end: number): number {
	let i = start;
	while (i < end && (buf[i] === 32 || buf[i] === 9)) i += 1;
	let tokenEnd = end;
	for (let j = i; j < end; j += 1) { if (buf[j] === 59) { tokenEnd = j; break; } }
	while (tokenEnd > i && (buf[tokenEnd - 1] === 32 || buf[tokenEnd - 1] === 9)) tokenEnd -= 1;
	if (i >= tokenEnd) throw new Error('Nitter TLS response has an invalid chunk size');
	let size = 0;
	for (let k = i; k < tokenEnd; k += 1) {
		const b = buf[k]!;
		const digit = b >= 48 && b <= 57 ? b - 48 : b >= 65 && b <= 70 ? b - 55 : b >= 97 && b <= 102 ? b - 87 : -1;
		if (digit < 0 || !Number.isSafeInteger(size = size * 16 + digit)) throw new Error('Nitter TLS response has an invalid chunk size');
	}
	return size;
}

function joinBytes(chunks: Uint8Array[], totalBytes: number): Uint8Array {
	if (chunks.length === 1 && chunks[0]!.byteLength === totalBytes) return chunks[0]!;
	const joined = new Uint8Array(totalBytes);
	let offset = 0;
	for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
	return joined;
}

function bodyTooLarge(maxBodyBytes: number): Error { return new Error(`Nitter TLS response exceeds ${maxBodyBytes} body bytes`); }
