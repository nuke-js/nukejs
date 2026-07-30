/**
 * cache-store.ts — Per-Request Data Cache
 *
 * Implements `cache()`, a request-scoped memoization wrapper for async data
 * loaders — same call signature as React's built-in `cache()`, but backed by
 * NukeJS's own request lifecycle instead of the RSC/Flight renderer.
 *
 * Why not just re-export React's cache()?
 *   React's `cache()` relies on the React Server Components renderer to
 *   signal "this is a new request, reset the memoization table". NukeJS does
 *   not run the RSC protocol — it renders the whole tree to a single HTML
 *   string per request (see renderer.ts / ssr.ts). Without that signal,
 *   React's cache() has no reliable reset boundary here, and reusing it would
 *   risk leaking cached data from one user's request into another's response.
 *   So NukeJS ties memoization to the same request-scoped store that already
 *   backs useRequest() and useHtml() (see request-store.ts / html-store.ts).
 *
 * Why globalThis?
 *   Same reason as request-store.ts and html-store.ts: dev mode may load this
 *   module more than once (page/layout modules resolving to a different copy
 *   than the nukejs package). A well-known Symbol on globalThis guarantees
 *   every copy reads and writes the same store.
 *
 * Request isolation:
 *   runWithCacheStore() installs a fresh, empty cache before rendering starts
 *   and clears it in a `finally` block once rendering settles — mirroring
 *   runWithRequestStore() / runWithHtmlStore() exactly, so it inherits the
 *   same guarantees (and the same "synchronous phase" caveat documented in
 *   request-store.ts) rather than introducing a second, inconsistent model.
 *
 * Scope:
 *   The cache lives only for the current request. There is no invalidation
 *   API and no cross-request persistence by design — once the response is
 *   sent, the entries are discarded. If you need data to survive across
 *   requests, put it behind your own cache layer (Redis, etc.) and call that
 *   from inside the cached function.
 */

// ─── GlobalThis storage ───────────────────────────────────────────────────────

interface CacheStore {
    /** `${cacheId}:${serialisedArgs}` → the in-flight/settled result promise. */
    entries: Map<string, Promise<unknown>>;
}

const KEY = Symbol.for('__nukejs_cache_store__');

const getGlobal = (): CacheStore | null => (globalThis as any)[KEY] ?? null;
const setGlobal = (store: CacheStore | null): void => { (globalThis as any)[KEY] = store; };

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Runs `fn` inside a fresh cache store, then clears it. Every `cache()`-wrapped
 * function called anywhere in the tree during `fn` shares this store, so two
 * components requesting the same data (same function, same arguments) within
 * one request only pay for the underlying call once.
 *
 * Called once per request by ssr.ts, nested alongside runWithRequestStore()
 * and runWithHtmlStore().
 */
export async function runWithCacheStore<T>(fn: () => Promise<T>): Promise<T> {
    setGlobal({ entries: new Map() });
    try {
        return await fn();
    } finally {
        // Always clear, even on error, so nothing survives into the next request
        // handled by this process.
        setGlobal(null);
    }
}

/** Monotonic id so two separately-declared cache()s never collide on key, even with identical args. */
let cacheIdCounter = 0;

/**
 * Best-effort stable serialisation of an argument list for use as a cache
 * key. Returns `null` (meaning "don't cache this call") when the arguments
 * contain something that can't be safely/deterministically serialised, such
 * as a function, a class instance with cyclic references, or a Symbol —
 * rather than throwing and breaking the request.
 */
function serialiseArgs(args: unknown[]): string | null {
    try {
        return JSON.stringify(args, (_key, value) => {
            if (typeof value === 'function' || typeof value === 'symbol') {
                throw new Error('non-serialisable value');
            }
            return value;
        });
    } catch {
        return null;
    }
}

/**
 * Wraps an async function so repeated calls with the same arguments, within
 * the same request, resolve to a single shared call — subsequent callers
 * await the same in-flight promise instead of triggering a duplicate
 * database query / fetch / computation.
 *
 * Same signature and mental model as React's `cache()`:
 *
 * ```ts
 * import { cache } from 'nukejs';
 *
 * export const getUser = cache(async (id: string) => {
 *   return db.getUser(id); // only runs once per request, however many
 *                          // components call getUser(id) with that id
 * });
 * ```
 *
 * Notes:
 * - Scope is one request (see runWithCacheStore). There is no cross-request
 *   caching and no manual invalidation — the entry simply doesn't exist for
 *   the next request.
 * - Outside of an active request (e.g. called from a script or a test, or
 *   from client-side code) the wrapped function just calls straight through
 *   with no memoization — it's always safe to call.
 * - If the call rejects, the failed entry is removed so a later call with the
 *   same arguments in the same request retries instead of replaying the same
 *   rejection for the rest of the request.
 * - Arguments must be JSON-serialisable to be deduped. Calls with
 *   non-serialisable arguments (functions, Symbols, cyclic objects) still
 *   work — they just aren't memoized for that particular call.
 */
export function cache<Args extends unknown[], R>(
    fn: (...args: Args) => Promise<R>,
): (...args: Args) => Promise<R> {
    const cacheId = `c${++cacheIdCounter}`;

    return function cached(...args: Args): Promise<R> {
        const store = getGlobal();

        // No active request scope — call straight through, unmemoized.
        if (!store) return fn(...args);

        const argsKey = serialiseArgs(args);
        // Can't be safely keyed — call straight through rather than caching
        // under a lossy/incorrect key.
        if (argsKey === null) return fn(...args);

        const key = `${cacheId}:${argsKey}`;
        const existing = store.entries.get(key);
        if (existing) return existing as Promise<R>;

        const result = fn(...args);
        store.entries.set(key, result);
        // Drop failed calls so a retry within the same request isn't stuck
        // replaying the same rejection.
        result.catch(() => { store.entries.delete(key); });
        return result;
    };
}