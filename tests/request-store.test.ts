import {
    normaliseHeaders,
    sanitiseHeaders,
    runWithRequestStore,
    getRequestStore,
} from '../src/request-store';
import type { RequestContext } from '../src/request-store';

// ─── normaliseHeaders() ──────────────────────────────────────────────────────
// Used server-side, where ALL headers (including cookies/auth) must survive —
// this is what server components read via useRequest().

describe('normaliseHeaders()', () => {
    it('passes single-value headers through unchanged', () => {
        expect(normaliseHeaders({ 'content-type': 'application/json' })).toEqual({
            'content-type': 'application/json',
        });
    });

    it('joins multi-value (array) headers with ", "', () => {
        expect(normaliseHeaders({ 'set-cookie': ['a=1', 'b=2'] })).toEqual({
            'set-cookie': 'a=1, b=2',
        });
    });

    it('drops headers with an undefined value', () => {
        expect(normaliseHeaders({ 'x-missing': undefined, host: 'example.com' })).toEqual({
            host: 'example.com',
        });
    });

    it('keeps sensitive headers — this is the server-side, trusted path', () => {
        const out = normaliseHeaders({
            cookie: 'session=abc123',
            authorization: 'Bearer secret-token',
        });
        expect(out.cookie).toBe('session=abc123');
        expect(out.authorization).toBe('Bearer secret-token');
    });

    it('returns an empty object for an empty input', () => {
        expect(normaliseHeaders({})).toEqual({});
    });

    it('handles an empty array value as an empty string, not a dropped key', () => {
        expect(normaliseHeaders({ 'x-empty': [] })).toEqual({ 'x-empty': '' });
    });
});

// ─── sanitiseHeaders() ───────────────────────────────────────────────────────
// This is the security boundary: it strips credential-bearing headers before
// they are embedded in the __n_data blob inside the HTML document, which may
// be cached by proxies or logged by analytics tools. A regression here is a
// credential leak, so every sensitive header is checked individually.

describe('sanitiseHeaders()', () => {
    it('strips "cookie"', () => {
        expect(sanitiseHeaders({ cookie: 'session=abc123' })).toEqual({});
    });

    it('strips "authorization"', () => {
        expect(sanitiseHeaders({ authorization: 'Bearer secret-token' })).toEqual({});
    });

    it('strips "proxy-authorization"', () => {
        expect(sanitiseHeaders({ 'proxy-authorization': 'Basic xyz' })).toEqual({});
    });

    it('strips "set-cookie"', () => {
        expect(sanitiseHeaders({ 'set-cookie': 'a=1' })).toEqual({});
    });

    it('strips "x-api-key"', () => {
        expect(sanitiseHeaders({ 'x-api-key': 'sk-live-12345' })).toEqual({});
    });

    it('is case-insensitive when matching sensitive header names', () => {
        expect(sanitiseHeaders({ Cookie: 'session=abc123', AUTHORIZATION: 'Bearer x' })).toEqual({});
    });

    it('keeps every non-sensitive header untouched', () => {
        const out = sanitiseHeaders({
            'accept-language': 'en-US',
            'user-agent': 'Mozilla/5.0',
            host: 'example.com',
        });
        expect(out).toEqual({
            'accept-language': 'en-US',
            'user-agent': 'Mozilla/5.0',
            host: 'example.com',
        });
    });

    it('strips only the sensitive subset from a mixed header set', () => {
        const out = sanitiseHeaders({
            cookie: 'session=abc123',
            authorization: 'Bearer secret-token',
            'accept-language': 'en-US',
            host: 'example.com',
        });
        expect(out).toEqual({
            'accept-language': 'en-US',
            host: 'example.com',
        });
        expect(out).not.toHaveProperty('cookie');
        expect(out).not.toHaveProperty('authorization');
    });

    it('joins multi-value non-sensitive headers with ", " same as normaliseHeaders', () => {
        expect(sanitiseHeaders({ vary: ['Accept', 'Accept-Encoding'] })).toEqual({
            vary: 'Accept, Accept-Encoding',
        });
    });

    it('drops headers with an undefined value', () => {
        expect(sanitiseHeaders({ 'x-missing': undefined, host: 'example.com' })).toEqual({
            host: 'example.com',
        });
    });

    it('returns an empty object when every header is sensitive', () => {
        expect(
            sanitiseHeaders({
                cookie: 'a=1',
                authorization: 'Bearer x',
                'proxy-authorization': 'Basic y',
                'set-cookie': 'b=2',
                'x-api-key': 'sk-live',
            }),
        ).toEqual({});
    });

    it('returns an empty object for an empty input', () => {
        expect(sanitiseHeaders({})).toEqual({});
    });
});

// ─── runWithRequestStore() / getRequestStore() ──────────────────────────────
// The per-request lifecycle: the store must be visible during fn(), and must
// always be cleared afterwards — including when fn() throws — so one
// request's context can never leak into the next.

describe('runWithRequestStore() and getRequestStore()', () => {
    const ctxFor = (pathname: string): RequestContext => ({
        url: pathname,
        pathname,
        params: {},
        query: {},
        headers: {},
    });

    it('returns null when called outside any active request store', () => {
        expect(getRequestStore()).toBeNull();
    });

    it('exposes the context to code running inside fn()', async () => {
        let seen: RequestContext | null = null;
        await runWithRequestStore(ctxFor('/inside'), async () => {
            seen = getRequestStore();
        });
        expect(seen).toEqual(ctxFor('/inside'));
    });

    it('clears the store after fn() resolves normally', async () => {
        await runWithRequestStore(ctxFor('/done'), async () => {});
        expect(getRequestStore()).toBeNull();
    });

    it('clears the store even when fn() throws', async () => {
        await expect(
            runWithRequestStore(ctxFor('/boom'), async () => {
                throw new Error('render failed');
            }),
        ).rejects.toThrow('render failed');

        expect(getRequestStore()).toBeNull();
    });

    it('returns the value produced by fn()', async () => {
        const result = await runWithRequestStore(ctxFor('/x'), async () => 42);
        expect(result).toBe(42);
    });

    it('does not leak one request context into a sequential later request', async () => {
        await runWithRequestStore(ctxFor('/first'), async () => {
            expect(getRequestStore()?.pathname).toBe('/first');
        });

        await runWithRequestStore(ctxFor('/second'), async () => {
            expect(getRequestStore()?.pathname).toBe('/second');
        });

        expect(getRequestStore()).toBeNull();
    });
});
