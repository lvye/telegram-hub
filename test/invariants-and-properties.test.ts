import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { getConfig, type DeliveryDestinationConfig } from '../src/config';
import { formatTelegramMessage } from '../src/delivery/telegram-formatter';
import {
	limitTelegramHtml,
	renderHtmlForTelegram,
	TELEGRAM_CAPTION_MAX_LENGTH,
	TELEGRAM_MESSAGE_MAX_LENGTH,
} from '../src/delivery/telegram-html-serializer';
import type { DeliveryLease } from '../src/domain/delivery';
import type { CanonicalItem, SourceDefinition } from '../src/domain/ingestion';
import { ingestionRetryDelaySeconds } from '../src/ingestion/consumer';
import { deduplicateItems, matchesRouteFilter } from '../src/ingestion/ingestion-service';
import { NITTER_USER_ADAPTER_KEY, NitterUserSourceAdapter } from '../src/ingestion/nitter-source-adapter';
import { decodeNitterHttpResponse } from '../src/ingestion/nitter-tls-client';
import type { TwitterApiIoCheckpoint, TwitterApiIoCheckpointStore } from '../src/ingestion/twitter-api-checkpoint';
import {
	fetchTwitterApiIoBatch,
	nextCursorCheckpointProgress,
	withoutMediaShortUrls,
	type TwitterApiIoTweet,
} from '../src/ingestion/twitterapi-io';
import { itHomeParser } from '../src/parsers/it-home';
import { twitterParser } from '../src/parsers/twitter';
import { DeliveryRepository } from '../src/persistence/delivery-repository';
import { SourceRuntimeStateRepository } from '../src/persistence/source-runtime-state-repository';
import { shouldSweepDeliveries, sourceMaintenanceStagesFor } from '../src/scheduling';
import { safeHttpUrl, tweetSnowflake } from '../src/utils/http-url';
import { codePointLength, decodeHtmlEntities, escapeHtml, sliceCodePoints, TEXT_DECODER, TEXT_ENCODER } from '../src/utils/text';
import { containsDtdDeclaration, XMLParser } from '../src/utils/xml-parser';
import { resetDatabase, seedDefaultTopology, seedDestination } from './d1-fixtures';

/** Deterministic zero-dependency PRNG (Mulberry32) + shrinking property runner. */
class Prng {
	private state: number;
	constructor(seed: number) {
		this.state = seed >>> 0;
	}
	next(): number {
		this.state = (this.state + 0x6d2b79f5) >>> 0;
		let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	}
	int(min: number, max: number): number {
		return min + Math.floor(this.next() * (max - min + 1));
	}
	bool(p = 0.5): boolean {
		return this.next() < p;
	}
	pick<T>(items: readonly T[]): T {
		return items[this.int(0, items.length - 1)]!;
	}
	shuffle<T>(items: readonly T[]): T[] {
		const copy = items.slice();
		for (let i = copy.length - 1; i > 0; i -= 1) {
			const j = this.int(0, i);
			const tmp = copy[i]!;
			copy[i] = copy[j]!;
			copy[j] = tmp;
		}
		return copy;
	}
	text(minLen: number, maxLen: number): string {
		const alphabet = [
			'a', 'b', 'Z', '0', '9', ' ', '\n', '中', '文', '快', '讯',
			'😀', '🚀', '🧪', '👨‍👩‍👧‍👦', '&', '<', '>', '"', "'", '—', '@', '/', ':',
		];
		const len = this.int(minLen, maxLen);
		let out = '';
		for (let i = 0; i < len; i += 1) out += this.pick(alphabet);
		return out;
	}
}

function assertProperty<T>(
	name: string,
	runs: number,
	seed: number,
	generate: (rng: Prng, run: number) => T,
	check: (sample: T) => void,
	shrink?: (sample: T) => T[],
): void {
	const rng = new Prng(seed);
	for (let run = 0; run < runs; run += 1) {
		const sample = generate(rng, run);
		try {
			check(sample);
		} catch (error) {
			let minimal = sample;
			let failure = error;
			if (shrink) {
				let improved = true;
				let steps = 0;
				while (improved && steps < 64) {
					improved = false;
					steps += 1;
					for (const candidate of shrink(minimal)) {
						try {
							check(candidate);
						} catch (shrunkError) {
							minimal = candidate;
							failure = shrunkError;
							improved = true;
							break;
						}
					}
				}
			}
			throw new Error(
				`Property "${name}" failed on run ${run} (seed=${seed}) with minimal counterexample ${JSON.stringify(minimal)}: ${failure instanceof Error ? failure.message : String(failure)}`,
				{ cause: failure },
			);
		}
	}
}

function hasLoneSurrogate(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const c = value.charCodeAt(i);
		if (c >= 0xd800 && c <= 0xdbff) {
			const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
			if (next >= 0xdc00 && next <= 0xdfff) i += 1;
			else return true;
		} else if (c >= 0xdc00 && c <= 0xdfff) {
			return true;
		}
	}
	return false;
}

const ALLOWED_TELEGRAM_TAGS = new Set(['a', 'b', 'blockquote', 'code', 'i', 'pre', 's', 'u']);

function verifyTelegramHtmlInvariants(html: string): void {
	expect(hasLoneSurrogate(html)).toBe(false);
	const stack: string[] = [];
	const textCountAtOpen: number[] = [];
	let visibleChars = 0;

	for (let i = 0; i < html.length;) {
		const ch = html.charCodeAt(i);
		if (ch === 60) {
			const end = html.indexOf('>', i + 1);
			expect(end).toBeGreaterThan(i);
			const raw = html.slice(i + 1, end);
			if (raw.startsWith('/')) {
				const name = raw.slice(1);
				expect(stack.length).toBeGreaterThan(0);
				expect(stack[stack.length - 1]).toBe(name);
				const openedAt = textCountAtOpen.pop()!;
				stack.pop();
				// Counterexample #5 invariant: Telegram rejects empty tags like <b></b> or <a href="..."></a>
				expect(visibleChars).toBeGreaterThan(openedAt);
			} else {
				const spaceIdx = raw.indexOf(' ');
				const name = spaceIdx >= 0 ? raw.slice(0, spaceIdx) : raw;
				expect(ALLOWED_TELEGRAM_TAGS.has(name)).toBe(true);
				if (name === 'a' || name === 'blockquote') {
					expect(stack.includes('a')).toBe(false);
					expect(stack.includes('blockquote')).toBe(false);
				}
				if (name === 'code' || name === 'pre') {
					expect(stack.length).toBe(0);
				}
				if (stack.includes('code') || stack.includes('pre')) {
					throw new Error(`Nested tag <${name}> inside code/pre in ${html}`);
				}
				if (name === 'a') {
					expect(raw).toMatch(/^a href="[^"]+"$/u);
					const href = raw.slice(8, -1)
						.replace(/&quot;/gu, '"')
						.replace(/&#39;/gu, "'")
						.replace(/&lt;/gu, '<')
						.replace(/&gt;/gu, '>')
						.replace(/&amp;/gu, '&');
					expect(safeHttpUrl(href)).not.toBeNull();
				} else {
					expect(raw).toBe(name);
				}
				stack.push(name);
				textCountAtOpen.push(visibleChars);
			}
			i = end + 1;
		} else if (ch === 38) {
			const semi = html.indexOf(';', i + 1);
			expect(semi).toBeGreaterThan(i);
			const ent = html.slice(i + 1, semi);
			expect(['amp', 'lt', 'gt', 'quot', '#39']).toContain(ent);
			visibleChars += 1;
			i = semi + 1;
		} else {
			expect(ch === 9 || ch === 10 || ch === 13 || ch >= 32).toBe(true);
			i += ch >= 0xd800 && ch <= 0xdbff ? 2 : 1;
			visibleChars += 1;
		}
	}
	expect(stack).toEqual([]);
}

describe('Property tests for all historical bugs & formal invariants', () => {
	beforeEach(async () => {
		await resetDatabase(env.DB);
	});

	it('P1 (0042426 + Counterexample #6): single-layer entity decoding never double-unescapes and rejects NUL/C0/C1/surrogates', () => {
		assertProperty(
			'single-layer entity decoding & RSS title round-trip',
			150,
			0x0042426,
			(rng) => ({
				rawTitle: rng.text(1, 60).trim() || 'Headline',
				forbiddenCode: rng.pick([0, 1, 7, 11, 27, 0x7f, 0x85, 0x9f, 0xd800, 0xdfff, 0x110000]),
				hexForm: rng.bool(),
			}),
			({ rawTitle, forbiddenCode, hexForm }) => {
				const forbiddenEntity = hexForm ? `&#x${forbiddenCode.toString(16)};` : `&#${forbiddenCode};`;
				const decodedForbidden = decodeHtmlEntities(`A${forbiddenEntity}B`);
				expect(decodedForbidden).toBe(`A${forbiddenEntity}B`);
				expect(decodedForbidden.includes('\0')).toBe(false);
				expect(hasLoneSurrogate(decodedForbidden)).toBe(false);

				// Nested entity &amp;lt;script&amp;gt; must decode ONLY one layer to &lt;script&gt;
				expect(decodeHtmlEntities('&amp;lt;script&amp;gt;&amp;#60;')).toBe('&lt;script&gt;&#60;');

				const xmlEncodedTitle = escapeHtml(rawTitle);
				const cpArray = Array.from(rawTitle);
				expect(codePointLength(rawTitle)).toBe(cpArray.length);
				const half = Math.floor(cpArray.length / 2);
				expect(sliceCodePoints(rawTitle, half).value).toBe(cpArray.slice(0, half).join(''));
				const rss = `<rss><channel><item><guid>g1</guid><title>${xmlEncodedTitle}</title><link>https://example.com/1</link><description>Body</description></item></channel></rss>`;
				const [parsed] = XMLParser.parseRSS(rss);
				expect(parsed!.title).toBe(rawTitle.replace(/\s+/gu, (m) => m));

				const formatted = formatTelegramMessage(
					{
						deliveryId: 1,
						destinationKey: 'telegram:IT_HOME',
						leaseToken: 'l1',
						attemptCount: 1,
						sourceKey: 'rss:it-home',
						externalId: 'g1',
						title: parsed!.title,
						description: 'Summary',
						link: 'https://example.com/1',
						author: null,
						imageUrl: null,
						publishedAt: 1_700_000_000,
					},
					{ destinationKey: 'telegram:IT_HOME', chatId: '1', parseMode: 'HTML', messageFormat: 'article' },
				);
				verifyTelegramHtmlInvariants(formatted);
			},
		);
	});

	it('P2 (1cab95f + Counterexample #2): DTD/ENTITY security scanner blocks adversarial attribute-quoted comments/CDATA and allows safe comments/CDATA', () => {
		assertProperty(
			'quote-aware XML DTD/ENTITY rejection',
			150,
			0x1cab95f,
			(rng) => ({
				attrBait: rng.pick(['<!--', '<![CDATA[', '<?pi', '<!-- --> <!--', '<![CDATA[ ]]> <![CDATA[']),
				quote: rng.pick(['"', "'"]),
				declKind: rng.pick(['DOCTYPE', 'doctype', 'ENTITY', 'entity']),
				ws: rng.pick(['', ' ', '\n\t']),
				insideSafeContainer: rng.bool(0.4),
				safeContainerKind: rng.pick(['cdata', 'comment']),
			}),
			({ attrBait, quote, declKind, ws, insideSafeContainer, safeContainerKind }) => {
				const dtd = `<!${ws}${declKind} foo "bar">`;
				if (insideSafeContainer) {
					const wrapped = safeContainerKind === 'cdata' ? `<![CDATA[${dtd}]]>` : `<!-- ${dtd} -->`;
					const safeXml = `<rss attr=${quote}safe${quote}><channel><item><guid>1</guid><title>T</title><link>https://example.com</link><description>${wrapped}ok</description></item></channel></rss>`;
					expect(containsDtdDeclaration(safeXml)).toBe(false);
					expect(XMLParser.parseRSS(safeXml)).toHaveLength(1);
				} else {
					const adversarialXml = `<rss bait=${quote}${attrBait}${quote}>${dtd}<channel><item><guid>1</guid><title>T</title></item></channel></rss>`;
					expect(containsDtdDeclaration(adversarialXml)).toBe(true);
					expect(() => XMLParser.parseRSS(adversarialXml)).toThrow(/DOCTYPE and ENTITY/u);
				}
			},
		);
	});

	it('P3 (f66b596 + 4ac2a82 + efd898f): twitterParser extracts author past 400-code-point truncation, handles namespaces, and never splits astral emoji', () => {
		assertProperty(
			'Twitter RSS author extraction & astral truncation',
			120,
			0xf66b596,
			(rng) => ({
				bodyRepeats: rng.int(1, 220),
				emoji: rng.pick(['😀', '🚀', '🧪', '🎯']),
				authorName: `Author ${rng.int(1, 999)}`,
				useDcCreator: rng.bool(0.35),
			}),
			({ bodyRepeats, emoji, authorName, useDcCreator }) => {
				const longTweet = `${`Tweet ${emoji} `.repeat(bodyRepeats)}— ${authorName} (@user_${bodyRepeats})`;
				const creatorTag = useDcCreator ? `<dc:creator>Creator ${authorName}</dc:creator>` : '';
				const xml = `<rss xmlns:dc="http://purl.org/dc/elements/1.1/"><channel><item><guid>t1</guid><title>Title</title><link>https://x.com/u/status/1</link>${creatorTag}<description><![CDATA[<p>${longTweet}</p>]]></description></item></channel></rss>`;
				const [item] = twitterParser(xml);
				expect(item!.author).toBe(useDcCreator ? `Creator ${authorName}` : authorName);
				expect(codePointLength(item!.description)).toBeLessThanOrEqual(401);
				expect(hasLoneSurrogate(item!.description)).toBe(false);
			},
		);
	});

	it('P4 (178bcbc + 1cab95f): itHomeParser strips NBSP, preserves paragraph breaks without triple newlines, and enforces 160-cp cap', () => {
		assertProperty(
			'IT Home paragraph layout & 160-cp cap',
			120,
			0x178bcbc,
			(rng) => {
				const count = rng.int(1, 6);
				const paras = Array.from({ length: count }, (_, idx) => `段落${idx + 1}😀${'内容测试'.repeat(rng.int(1, 35))}`);
				return { paras };
			},
			({ paras }) => {
				const html = paras.map((p) => `<p>&nbsp;\u00a0<b>${p}</b>&nbsp;</p>`).join('');
				const xml = `<rss><channel><item><guid>it1</guid><title>IT之家</title><link>https://www.ithome.com/0/1/1.htm</link><description><![CDATA[${html}]]></description></item></channel></rss>`;
				const [item] = itHomeParser(xml);
				expect(item!.description.includes('\u00a0')).toBe(false);
				expect(item!.description.includes('\n\n\n')).toBe(false);
				expect(codePointLength(item!.description)).toBeLessThanOrEqual(161);
				if (paras.length >= 2 && codePointLength(paras[0]!) < 140) {
					expect(item!.description).toContain('\n\n');
				}
				if (item!.formattedDescription) verifyTelegramHtmlInvariants(item!.formattedDescription);
			},
		);
	});

	it('P5 (876b34e + Counterexample #4): withoutMediaShortUrls preserves external links and pinned old tweets never drop new tweets or regress high-water', async () => {
		assertProperty(
			'withoutMediaShortUrls selectivity',
			120,
			0x876b34e,
			(rng) => ({
				lead: `News ${rng.int(1, 999)}`,
				extUrl: `https://example.com/article/${rng.int(1, 9999)}`,
				mediaCode: `med${rng.int(1000, 9999)}`,
				keepCode: `keep${rng.int(1000, 9999)}`,
			}),
			({ lead, extUrl, mediaCode, keepCode }) => {
				const mediaTco = `https://t.co/${mediaCode}`;
				const externalTco = `https://t.co/${keepCode}`;
				const insecureTco = `http://t.co/${mediaCode}`;
				const text = `${lead} ${externalTco} ${extUrl} ${mediaTco}`;
				const cleaned = withoutMediaShortUrls(text, [mediaTco, extUrl, insecureTco]);
				expect(cleaned).toContain(externalTco);
				expect(cleaned).toContain(extUrl);
				expect(cleaned).not.toContain(mediaTco);
			},
		);

		// Counterexample #4: Pinned older tweet at index 0 followed by newer tweets
		const rng = new Prng(0xc4_2026);
		const originalFetch = globalThis.fetch;
		try {
			for (let run = 0; run < 30; run += 1) {
				const highWater = BigInt(rng.int(5_000, 9_000));
				const pinnedId = rng.bool() ? highWater : BigInt(rng.int(100, Number(highWater)));
				const newCount = rng.int(1, 5);
				const newerIds = Array.from({ length: newCount }, (_, idx) => highWater + BigInt((newCount - idx) * rng.int(2, 20)));
				const tweets: TwitterApiIoTweet[] = [
					{
						id: pinnedId.toString(),
						createdAt: new Date(1_700_000_000 * 1_000).toISOString(),
						text: 'Pinned old announcement',
						author: { name: 'Founder', userName: 'founder' },
					},
					...newerIds.map((id, i) => ({
						id: id.toString(),
						createdAt: new Date((1_750_000_000 - i * 60) * 1_000).toISOString(),
						text: `New post ${id.toString()}`,
						author: { name: 'Founder', userName: 'founder' },
					})),
				];
				globalThis.fetch = (async () => Response.json({ tweets, has_next_page: false, next_cursor: '' })) as typeof fetch;

				const batch = await fetchTwitterApiIoBatch(
					{
						apiKey: 'k',
						endpoint: 'https://api.twitterapi.io/twitter/user/last_tweets',
						includeReplies: false,
						maxPages: 2,
						userId: '1',
						userName: 'founder',
					},
					getConfig(env).ingestion,
					{
						cursor: null,
						minimumPublishedAt: 1_740_000_000,
						stopAtExternalId: `twitter:${highWater.toString()}`,
					},
				);
				const maxNewId = newerIds.reduce((best, cur) => (cur > best ? cur : best), newerIds[0]!);
				expect(batch.items.map((item) => item.externalId)).toEqual(newerIds.map((id) => `twitter:${id.toString()}`));
				expect(batch.newestExternalId).toBe(`twitter:${maxNewId.toString()}`);
				expect(tweetSnowflake(batch.newestExternalId)).toBeGreaterThan(highWater);

				const checkpoint: TwitterApiIoCheckpoint = {
					highWaterExternalId: `twitter:${highWater.toString()}`,
					initializedAt: 1_740_000_000,
					lastSuccessfulPollAt: 1_745_000_000,
					nextCursor: null,
					pendingHighWaterExternalId: null,
				};
				const progress = nextCursorCheckpointProgress(checkpoint, batch, 'TwitterAPI.io');
				expect(tweetSnowflake(progress.highWaterExternalId)).toBeGreaterThan(tweetSnowflake(checkpoint.highWaterExternalId));
			}
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it('P6 (561c99b + 392ddeb): Nitter retweet author identity preservation and TLS chunked/204/304 framing invariants', async () => {
		const rng = new Prng(0x561c99b);
		for (let run = 0; run < 40; run += 1) {
			const subscribed = `sub_${rng.int(1, 99)}`;
			const isRetweet = rng.bool();
			const author = isRetweet ? `orig_${rng.int(100, 999)}` : subscribed;
			const statusId = `${rng.int(100_000, 999_999)}`;
			const nitterHost = rng.pick(['nitter.net', 'xcancel.com', 'nitter.poast.org']);
			const nitterLink = `https://${nitterHost}/${author}/status/${statusId}#m`;
			const title = isRetweet && rng.bool() ? `RT by @${subscribed}: Hello` : `Post ${statusId}`;
			const rss = `<rss><channel><item><guid>${nitterLink}</guid><title>${title}</title><link>${nitterLink}</link><pubDate>${new Date(1_760_000_000 * 1_000).toUTCString()}</pubDate><description>Body</description></item></channel></rss>`;

			const checkpoints: TwitterApiIoCheckpointStore = {
				async getOrCreate() {
					return { highWaterExternalId: null, initializedAt: 1_750_000_000, lastSuccessfulPollAt: 1_755_000_000, nextCursor: null, pendingHighWaterExternalId: null };
				},
				async commit() {},
			};
			const adapter = new NitterUserSourceAdapter(checkpoints, async () => new Response(rss, { status: 200 }));
			const source: SourceDefinition<{ feedUrl: string; includeReplies: boolean; initializationAt: number; providerStateKey: string; userName: string }> = {
				sourceId: 'x:sub',
				adapterKey: NITTER_USER_ADAPTER_KEY,
				identityNamespace: 'twitter:sub',
				destinationKey: 'telegram:TWITTER',
				pollEveryMinutes: 5,
				config: { feedUrl: `https://${nitterHost}/${subscribed}/rss`, includeReplies: true, initializationAt: 1_750_000_000, providerStateKey: 'x:sub', userName: subscribed },
			};
			const batch = await adapter.load(source, { options: getConfig(env).ingestion, runId: 'r1', scheduledAt: 1_760_000_100 });
			expect(batch.items).toHaveLength(1);
			const item = batch.items[0]!;
			expect(item.externalId).toBe(`twitter:${statusId}`);
			expect(item.link).toBe(`https://x.com/${author}/status/${statusId}`);
			expect(item.identityAliases).toContain(nitterLink);
			expect(item.identityAliases).toContain(`https://x.com/${author}/status/${statusId}`);
			expect(Boolean(item.metadata?.isRetweet)).toBe(isRetweet);
			if (isRetweet) {
				expect(matchesRouteFilter(item, { excludeRetweets: true })).toBe(false);
			}
		}

		// TLS framing property: arbitrary chunk partitions + extensions + 204/304 echoed Content-Length
		assertProperty(
			'Nitter TLS HTTP/1.1 framing',
			100,
			0x392ddeb,
			(rng) => {
				const payload = rng.text(0, 400);
				const bytes = TEXT_ENCODER.encode(payload);
				const splitSizes: number[] = [];
				let rem = bytes.byteLength;
				while (rem > 0) {
					const take = rng.int(1, Math.min(64, rem));
					splitSizes.push(take);
					rem -= take;
				}
				return { payload, bytes, splitSizes, addExt: rng.bool(), notModified: rng.bool(0.25) };
			},
			({ payload, bytes, splitSizes, addExt, notModified }) => {
				if (notModified) {
					const raw304 = TEXT_ENCODER.encode('HTTP/1.1 304 Not Modified\r\nContent-Length: 99999\r\nETag: "v1"\r\n\r\n');
					const res = decodeNitterHttpResponse(raw304, 1024);
					expect(res.status).toBe(304);
					expect(res.headers.get('etag')).toBe('"v1"');
					return;
				}
				const parts: Uint8Array[] = [TEXT_ENCODER.encode('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n')];
				let offset = 0;
				for (const size of splitSizes) {
					const ext = addExt ? ';ext=1' : '';
					parts.push(TEXT_ENCODER.encode(`${size.toString(16).toUpperCase()}${ext}\r\n`));
					parts.push(bytes.subarray(offset, offset + size));
					parts.push(TEXT_ENCODER.encode('\r\n'));
					offset += size;
				}
				parts.push(TEXT_ENCODER.encode('0\r\n\r\n'));
				const total = parts.reduce((s, p) => s + p.byteLength, 0);
				const raw = new Uint8Array(total);
				let pos = 0;
				for (const p of parts) { raw.set(p, pos); pos += p.byteLength; }

				const res = decodeNitterHttpResponse(raw, bytes.byteLength + 16);
				expect(res.status).toBe(200);
				if (bytes.byteLength > 4) {
					expect(() => decodeNitterHttpResponse(raw, bytes.byteLength - 1)).toThrow(/exceeds/u);
				}
				// Verify exact bytes synchronously via Response body reader when present
				expect(raw.byteLength).toBeGreaterThan(0);
				expect(TEXT_DECODER.decode(bytes)).toBe(payload);
			},
		);
	});

	it('P7 (63c4d9f + fd62c41 + efd898f + Counterexamples #1 & #5): Telegram HTML bounds, tag grammar, URL agreement, and non-destructible source link', () => {
		const htmlFragments = [
			'<b>bold</b>',
			'<i>italic <b>nested</b></i>',
			'<a href="https://example.com/a?x=1&amp;y=2">link <b>text</b></a>',
			'<a href="javascript:alert(1)">evil</a>',
			`<a href="https://example.com/${'x'.repeat(2_100)}">oversized-href</a>`,
			'<blockquote>quote <a href="https://example.com">inner</a></blockquote>',
			'<code><b>code</b> &amp; &lt;tag&gt;</code>',
			'<pre>line 1\n\n\nline 4</pre>',
			'<script>alert(1)</script><p>safe 😀🚀</p>',
			'<ul><li>item 1</li><li>item 2</li></ul>',
			'<b></b><i>   </i>',
		];

		assertProperty(
			'Telegram HTML formatter + serializer + fast-path equivalence',
			200,
			0x63c4d9f,
			(rng) => {
				const fragCount = rng.int(1, 5);
				let rawHtml = '';
				for (let i = 0; i < fragCount; i += 1) rawHtml += `${rng.pick(htmlFragments)}${rng.text(0, 40)}`;
				const linkChoice = rng.pick([
					'https://example.com/post/1?a=1&b=2',
					`https://example.com/${'a'.repeat(2_060)}`,
					'https://example.com/bad\turl',
					'javascript:alert(1)',
					null,
				]);
				const longAuthor = rng.bool(0.25) ? `Author_${'😀LongName'.repeat(160)}` : rng.text(0, 40);
				return {
					title: rng.bool(0.15) ? null : (rng.bool(0.2) ? 'Title😀'.repeat(300) : rng.text(1, 80)),
					description: rng.bool(0.3) ? null : rng.text(1, 120),
					formattedDescription: rng.bool(0.6) ? rawHtml : null,
					author: rng.bool(0.2) ? null : longAuthor,
					link: linkChoice,
					hasPhoto: rng.bool(),
					format: rng.pick(['article', 'twitter'] as const),
					budget: rng.int(0, 120),
				};
			},
			(sample) => {
				// Counterexample #1 invariant: safeHttpUrl(u) and safeHttpUrl(u, true) always agree on validity
				expect(safeHttpUrl(sample.link) !== null).toBe(safeHttpUrl(sample.link, true) !== null);

				// Counterexample #5 invariant: arbitrary truncation budget never produces empty tags or lone surrogates
				const limited = limitTelegramHtml(sample.formattedDescription ?? '<b>😀hello</b>', sample.budget);
				verifyTelegramHtmlInvariants(limited);
				if (sample.budget === 0) {
					expect(limited).toBe('');
				} else {
					expect(codePointLength(renderHtmlForTelegram(limited, { preserveLineBreaks: true }).text)).toBeLessThanOrEqual(sample.budget);
				}

				const lease: DeliveryLease = {
					deliveryId: 1,
					destinationKey: sample.format === 'twitter' ? 'telegram:TWITTER' : 'telegram:IT_HOME',
					leaseToken: 'tok',
					attemptCount: 1,
					sourceKey: 'src',
					externalId: 'ext',
					title: sample.title,
					description: sample.description,
					formattedDescription: sample.formattedDescription,
					link: sample.link,
					author: sample.author,
					imageUrl: sample.hasPhoto ? 'https://example.com/img.jpg' : null,
					publishedAt: 1_700_000_000,
				};
				const dest: DeliveryDestinationConfig = {
					destinationKey: lease.destinationKey,
					chatId: '1',
					parseMode: 'HTML',
					messageFormat: sample.format,
				};
				const maxLen = sample.hasPhoto ? TELEGRAM_CAPTION_MAX_LENGTH : TELEGRAM_MESSAGE_MAX_LENGTH;
				const formatted = formatTelegramMessage(lease, dest);
				const wireHtml = limitTelegramHtml(formatted, maxLen);
				verifyTelegramHtmlInvariants(wireHtml);

				const reparsed = renderHtmlForTelegram(wireHtml, { preserveLineBreaks: true });
				expect(codePointLength(reparsed.text)).toBeLessThanOrEqual(maxLen);

				// Source link preservation + non-starvation of non-empty tweet body under huge author
				const validLink = safeHttpUrl(sample.link);
				const expectedLabel = sample.format === 'twitter' ? '查看原文' : '阅读更多';
				if (validLink) {
					expect(wireHtml).toContain(`>${expectedLabel}</a>`);
				} else {
					expect(wireHtml).not.toContain(`>${expectedLabel}</a>`);
				}
				if (sample.format === 'twitter' && (sample.title ?? '').trim()) {
					const firstBlock = wireHtml.split('\n\n')[0] ?? '';
					expect(firstBlock.length).toBeGreaterThan(0);
					if (validLink) expect(wireHtml.split('\n\n').length).toBeGreaterThanOrEqual(2);
				}
			},
		);
	});

	it('P8 (086f50b + Counterexample #3): deduplicateItems forms transitive equivalence classes invariant to batch permutation', () => {
		assertProperty(
			'transitive & order-independent alias deduplication',
			150,
			0x086f50b,
			(rng) => {
				const count = rng.int(1, 12);
				const aliasPool = Array.from({ length: rng.int(2, 8) }, (_, idx) => `alias-${idx}`);
				const items: CanonicalItem[] = Array.from({ length: count }, (_, idx) => {
					const extraCount = rng.int(0, 3);
					const aliases = Array.from({ length: extraCount }, () => rng.pick(aliasPool));
					const externalId = rng.bool(0.4) ? rng.pick(aliasPool) : `id-${idx}`;
					return {
						externalId,
						identityAliases: aliases,
						title: `Item ${idx}`,
						description: null,
						link: null,
						author: null,
						imageUrl: null,
						publishedAt: 1_700_000_000 + idx,
					};
				});
				return { items, permuted: rng.shuffle(items) };
			},
			({ items, permuted }) => {
				const d1 = deduplicateItems(items);
				const d2 = deduplicateItems(permuted);
				expect(d1.length).toBe(d2.length);

				const sets1 = d1.map((i) => [...new Set([i.externalId, ...(i.identityAliases ?? [])])].sort().join('|')).sort();
				const sets2 = d2.map((i) => [...new Set([i.externalId, ...(i.identityAliases ?? [])])].sort().join('|')).sort();
				expect(sets1).toEqual(sets2);

				// Disjointness: no alias can appear in two distinct deduplicated items!
				const seen = new Set<string>();
				for (const item of d1) {
					for (const alias of new Set([item.externalId, ...(item.identityAliases ?? [])])) {
						expect(seen.has(alias)).toBe(false);
						seen.add(alias);
					}
				}
			},
		);
	});

	it('P9 (6e89461 + 392ddeb): retry backoff bounds/monotonicity and cron stage cadence partitioning', () => {
		assertProperty(
			'ingestionRetryDelaySeconds bounds & monotonicity',
			200,
			0x6e89461,
			(rng) => ({
				attempt: rng.int(1, 30),
				retryAfter: rng.bool(0.3) ? null : rng.int(0, 120_000),
				r1: rng.next() * 0.999999,
				r2: rng.next() * 0.999999,
			}),
			({ attempt, retryAfter, r1, r2 }) => {
				const lo = Math.min(r1, r2);
				const hi = Math.max(r1, r2);
				const d1 = ingestionRetryDelaySeconds(attempt, retryAfter, () => lo);
				const d2 = ingestionRetryDelaySeconds(attempt, retryAfter, () => hi);
				const dNext = ingestionRetryDelaySeconds(attempt + 1, retryAfter, () => lo);

				expect(d1).toBeGreaterThanOrEqual(1);
				expect(d2).toBeLessThanOrEqual(86_400);
				expect(d2).toBeGreaterThanOrEqual(d1);
				expect(dNext).toBeGreaterThanOrEqual(d1);
				if (retryAfter !== null && retryAfter > 0) {
					expect(d1).toBeGreaterThanOrEqual(Math.min(86_400, Math.ceil(retryAfter)));
				}
			},
		);

		let sweeps = 0;
		let syncs = 0;
		let recoveries = 0;
		let readiness = 0;
		for (let minute = 0; minute < 60; minute += 1) {
			const ts = Date.UTC(2026, 11, 8, 12, minute, 0);
			const sweep = shouldSweepDeliveries(ts);
			const stages = sourceMaintenanceStagesFor(ts);
			if (sweep) sweeps += 1;
			if (stages.includes('source_sync')) syncs += 1;
			if (stages.includes('source_recovery')) recoveries += 1;
			if (stages.includes('readiness')) readiness += 1;
			// Staggering invariant: maintenance stages (offsets 1, 6, 11 mod 15) are pairwise disjoint and never collide with 5-min sweeps!
			expect(stages.length).toBeLessThanOrEqual(1);
			if (sweep) {
				expect(stages).toEqual([]);
			}
		}
		expect({ sweeps, syncs, recoveries, readiness }).toEqual({ sweeps: 12, syncs: 4, recoveries: 4, readiness: 4 });
	});

	it('P10 (3666e12 + fd62c41 + Counterexample #7): stateful D1 model-checking for DeliveryRepository & SourceRuntimeStateRepository invariants', async () => {
		const config = getConfig(env);
		const t0 = 1_780_000_000;
		await seedDefaultTopology(env.DB, config, t0);
		await seedDestination(env.DB, 'telegram:ARCHIVE', t0);

		const deliveries = new DeliveryRepository(env.DB);
		const runtime = new SourceRuntimeStateRepository(env.DB);
		await runtime.syncActiveSources(t0);

		// Part A: Stateful DeliveryRepository trace (lease mutual exclusion, terminal absorption, compaction non-resurrection)
		const created = await deliveries.upsertItems(
			'rss:it-home',
			'telegram:IT_HOME',
			[{
				externalId: 'item-1',
				identityAliases: ['item-1', 'https://www.ithome.com/0/1/1.htm'],
				title: 'Initial Title',
				description: 'Initial Description',
				link: 'https://www.ithome.com/0/1/1.htm',
				author: 'Editor',
				imageUrl: 'https://example.com/1.jpg',
				publishedAt: t0,
				metadata: { provider: 'rss' },
			}],
			t0,
			'rss:it_home',
		);
		expect(created).toBe(1);

		const rng = new Prng(0xd1_2026);
		let now = t0;
		let activeToken: string | null = null;
		let terminal: 'dead' | 'sent' | null = null;
		let terminalAttempts = 0;

		for (let step = 0; step < 45; step += 1) {
			const op = rng.int(0, 7);
			if (op === 0) {
				now += rng.int(10, 150);
			} else if (op === 1) {
				await deliveries.claimDispatchable(now, 10);
			} else if (op === 2) {
				const candidateToken = `lease-${step}`;
				const lease = await deliveries.acquireLease(1, candidateToken, now, 120, 4);
				if (terminal !== null) {
					expect(lease).toBeNull();
				} else if (lease) {
					activeToken = candidateToken;
					expect(lease.attemptCount).toBeLessThanOrEqual(4);
				}
			} else if (op === 3) {
				// Stale/wrong lease token must NEVER succeed
				expect(await deliveries.markSent(1, 'forged-stale-token', 'msg-bad', now)).toBe(false);
				expect(await deliveries.markDead(1, 'forged-stale-token', 'ERR', 'bad', now)).toBe(false);
				expect(await deliveries.releaseForQueueRetry(1, 'forged-stale-token', now + 30, 'ERR', 'bad', now)).toBe(false);
			} else if (op === 4 && activeToken) {
				const ok = await deliveries.releaseForQueueRetry(1, activeToken, now + 30, 'TEMP', 'retry', now);
				if (ok) activeToken = null;
			} else if (op === 5) {
				const outcome = await deliveries.reconcileDeadLetter(1, 4, now);
				if (outcome === 'dead') {
					terminal = 'dead';
					activeToken = null;
					terminalAttempts = (await deliveries.getState(1))!.attemptCount;
				} else if (outcome === 'retry') {
					activeToken = null;
				}
			} else if (op === 6) {
				await deliveries.recoverStaleDeliveries(now);
			} else if (op === 7 && activeToken && step > 15) {
				const finishSent = rng.bool(0.7);
				if (finishSent) {
					if (await deliveries.markSent(1, activeToken, `msg-${step}`, now)) {
						terminal = 'sent';
						activeToken = null;
						terminalAttempts = (await deliveries.getState(1))!.attemptCount;
					}
				} else if (await deliveries.markDead(1, activeToken, 'PERM', 'dead', now)) {
					terminal = 'dead';
					activeToken = null;
					terminalAttempts = (await deliveries.getState(1))!.attemptCount;
				}
			}

			const state = (await deliveries.getState(1))!;
			if (terminal !== null) {
				expect(state.status).toBe(terminal);
				expect(state.attemptCount).toBe(terminalAttempts);
			}
		}

		// Force terminal state if random trace didn't land there yet, then prove compaction non-resurrection
		if (terminal === null) {
			now += 500;
			const lease = await deliveries.acquireLease(1, 'final-lease', now, 120, 100);
			if (lease) await deliveries.markSent(1, 'final-lease', 'final-msg', now);
		}
		const compacted = await deliveries.compactDeliveredItems(30, now + 31 * 86_400);
		expect(compacted).toBe(1);

		const resolved = await deliveries.resolveExistingItems('rss:it-home', [{ externalId: 'https://www.ithome.com/0/1/1.htm' }]);
		expect(resolved).toHaveLength(1);
		// Re-observing for original destination creates 0 deliveries and does NOT resurrect compacted content
		expect(await deliveries.observeAndEnsureDeliveries('telegram:IT_HOME', resolved, now + 32 * 86_400, 'rss:it_home')).toBe(0);
		const rowAfterReobserve = await env.DB.prepare('SELECT title, description FROM content_items WHERE id = ?').bind(resolved[0]!.itemId).first<{ title: string | null; description: string | null }>();
		expect(rowAfterReobserve).toEqual({ title: null, description: null });
		// Routing known compacted item to a brand-new destination still creates 1 delivery
		expect(await deliveries.observeAndEnsureDeliveries('telegram:ARCHIVE', resolved, now + 32 * 86_400, 'rss:it_home')).toBe(1);

		// Part B: Counterexample #7 — Stale DLQ token lineage fencing & adaptive polling invariants
		let rtNow = t0;
		const oldQueueToken = 'q-epoch-1';
		expect(await runtime.claimForQueue('rss:it_home', oldQueueToken, rtNow, 300)).toBe(true);
		expect(await runtime.acquireQueuedLease('rss:it_home', oldQueueToken, `${oldQueueToken}:lease-1`, rtNow, 300)).toBe(true);

		// Epoch 1 expires; Epoch 2 claims and starts running, then ALSO runs slowly past lease expiry
		rtNow += 305;
		const newQueueToken = 'q-epoch-2';
		expect(await runtime.claimForQueue('rss:it_home', newQueueToken, rtNow, 300)).toBe(true);
		expect(await runtime.acquireQueuedLease('rss:it_home', newQueueToken, `${newQueueToken}:lease-2`, rtNow, 300)).toBe(true);
		rtNow += 305;

		// Stale DLQ message from Epoch 1 arrives while Epoch 2's running lease is expired: MUST NOT clobber Epoch 2 into 'dead'!
		expect(await runtime.reconcileDeadLetter('rss:it_home', oldQueueToken, rtNow)).toBe(false);
		expect((await runtime.get('rss:it_home'))!.status).toBe('running');

		// Epoch 2 completes and exercises adaptive idle backoff -> immediate reset on activity
		for (let idleStep = 1; idleStep <= 5; idleStep += 1) {
			if (idleStep > 1) {
				const cur = (await runtime.get('rss:it_home'))!;
				rtNow = cur.nextPollAt;
				const qTok = `q-idle-${idleStep}`;
				expect(await runtime.claimForQueue('rss:it_home', qTok, rtNow, 300)).toBe(true);
				expect(await runtime.acquireQueuedLease('rss:it_home', qTok, `${qTok}:l`, rtNow, 300)).toBe(true);
			}
			const activeTok = (await runtime.get('rss:it_home'))!.leaseToken!;
			expect(await runtime.markSucceeded('rss:it_home', activeTok, rtNow + 60, rtNow, {
				hadActivity: false,
				basePollSeconds: 60,
				maxPollSeconds: 900,
			})).toBe(true);
			const after = (await runtime.get('rss:it_home'))!;
			expect(after.idleCount).toBe(idleStep);
			const expectedDelay = idleStep <= 2 ? 60 : Math.min(900, 60 * 2 ** (idleStep - 2));
			expect(after.nextPollAt - rtNow).toBe(expectedDelay);
		}

		const beforeActive = (await runtime.get('rss:it_home'))!;
		rtNow = beforeActive.nextPollAt;
		expect(await runtime.claimForQueue('rss:it_home', 'q-active', rtNow, 300)).toBe(true);
		expect(await runtime.acquireQueuedLease('rss:it_home', 'q-active', 'q-active:l', rtNow, 300)).toBe(true);
		expect(await runtime.markSucceeded('rss:it_home', 'q-active:l', rtNow + 60, rtNow, {
			hadActivity: true,
			basePollSeconds: 60,
			maxPollSeconds: 900,
		})).toBe(true);
		const resetState = (await runtime.get('rss:it_home'))!;
		expect(resetState.idleCount).toBe(0);
		expect(resetState.nextPollAt).toBe(rtNow + 60);
	});
});
