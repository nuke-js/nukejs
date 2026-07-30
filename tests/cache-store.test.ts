import { cache, runWithCacheStore } from '../src/cache-store';

// ─── outside a request ─────────────────────────────────────────────────────

describe('cache() outside a request', () => {
    it('calls straight through with no memoization when there is no active request', async () => {
        let calls = 0;
        const load = cache(async (id: string) => { calls++; return `user-${id}`; });

        await load('1');
        await load('1');

        expect(calls).toBe(2); // no store active → no dedup
    });
});

// ─── within a single request ───────────────────────────────────────────────

describe('cache() within a request', () => {
    it('only calls the wrapped function once for repeated calls with identical arguments', async () => {
        let calls = 0;
        const load = cache(async (id: string) => { calls++; return `user-${id}`; });

        await runWithCacheStore(async () => {
            const a = await load('1');
            const b = await load('1');
            expect(a).toBe('user-1');
            expect(b).toBe('user-1');
        });

        expect(calls).toBe(1);
    });

    it('dedupes concurrent (not-yet-settled) calls by sharing the in-flight promise', async () => {
        let calls = 0;
        const load = cache(async (id: string) => {
            calls++;
            await new Promise(r => setTimeout(r, 5));
            return `user-${id}`;
        });

        await runWithCacheStore(async () => {
            const [a, b] = await Promise.all([load('1'), load('1')]);
            expect(a).toBe('user-1');
            expect(b).toBe('user-1');
        });

        expect(calls).toBe(1);
    });

    it('treats different arguments as different cache entries', async () => {
        let calls = 0;
        const load = cache(async (id: string) => { calls++; return `user-${id}`; });

        await runWithCacheStore(async () => {
            await load('1');
            await load('2');
        });

        expect(calls).toBe(2);
    });

    it('keeps two independently-declared cache()s separate even with identical arguments', async () => {
        let callsA = 0;
        let callsB = 0;
        const loadA = cache(async (id: string) => { callsA++; return `a-${id}`; });
        const loadB = cache(async (id: string) => { callsB++; return `b-${id}`; });

        await runWithCacheStore(async () => {
            await loadA('1');
            await loadB('1');
        });

        expect(callsA).toBe(1);
        expect(callsB).toBe(1);
    });

    it('does not memoize calls with non-serialisable arguments (e.g. functions)', async () => {
        let calls = 0;
        const load = cache(async (fn: () => void) => { calls++; fn(); return calls; });
        const noop = () => { };

        await runWithCacheStore(async () => {
            await load(noop);
            await load(noop);
        });

        expect(calls).toBe(2); // can't be keyed safely → always calls through
    });

    it('removes a rejected call from the cache so a later call in the same request retries', async () => {
        let attempt = 0;
        const load = cache(async (id: string) => {
            attempt++;
            if (attempt === 1) throw new Error('boom');
            return `user-${id}`;
        });

        await runWithCacheStore(async () => {
            await expect(load('1')).rejects.toThrow('boom');
            // Let the rejection's .catch() cleanup microtask run.
            await Promise.resolve();
            const result = await load('1');
            expect(result).toBe('user-1');
        });

        expect(attempt).toBe(2);
    });
});

// ─── across requests ────────────────────────────────────────────────────────

describe('cache() across requests', () => {
    it('does not leak entries from one request into the next', async () => {
        let calls = 0;
        const load = cache(async (id: string) => { calls++; return `user-${id}`; });

        await runWithCacheStore(async () => { await load('1'); });
        await runWithCacheStore(async () => { await load('1'); });

        expect(calls).toBe(2); // fresh store each request → no cross-request cache
    });
});