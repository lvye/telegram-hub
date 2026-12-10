import { env } from 'cloudflare:workers';
import { applyD1Migrations } from 'cloudflare:test';
import { afterEach, beforeEach, vi } from 'vitest';

if (!env.TEST_MIGRATIONS) throw new Error('Missing TEST_MIGRATIONS binding');
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

beforeEach(() => {
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const request = new Request(input, init);
		throw new Error(`Unexpected outbound fetch: ${request.method} ${new URL(request.url).hostname}`);
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});
