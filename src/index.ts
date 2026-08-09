// ─── Client state management ────────────────────────────────────────────────
export { createStore, createPersistedStore, useStore } from './store';
export type { Store } from './store';

// ─── Client-side hooks & components ────────────────────────────────────────
export { useHtml } from './use-html';
export type { HtmlOptions } from './use-html';

// Head types — exported directly from their source so the public API is
// unambiguous and the generated .d.ts barrel resolves them without hopping
// through use-html as an intermediary.
export type {
    TitleValue,
    HtmlAttrs,
    BodyAttrs,
    MetaTag,
    LinkTag,
    ScriptTag,
    StyleTag,
} from './html-store';

export { default as useRouter } from './use-router';

export { useRequest } from './use-request';
export type { RequestContext } from './use-request';

export { normaliseHeaders, sanitiseHeaders, getRequestStore } from './request-store';

// ─── Request-scoped data cache ─────────────────────────────────────────────
export { cache } from './cache-store';

export { default as Link } from './Link';

// ─── Rendering content outside the file-based page router ─────────────────
export { renderComponent } from './render-component';
export type { RenderComponentOptions } from './render-component';

// ─── Client runtime (browser bootstrap) ────────────────────────────────────
export { setupLocationChangeMonitor, initRuntime } from './bundle';
export type { RuntimeData } from './bundle';

// ─── Shared utilities ───────────────────────────────────────────────────────
export { escapeHtml } from './utils';

export { ansi, c, log, setDebugLevel, getDebugLevel } from './logger';
export type { DebugLevel } from './logger';