/**
 * render-document.ts — Document Assembly (platform-agnostic)
 *
 * This is renderDocument(), factored out of ssr.ts on purpose: ssr.ts also
 * contains the dev-server's dynamic-import pipeline (tsImport, fs route
 * matching), which only works in a long-running Node process with the
 * source tree on disk. renderDocument() itself never needs any of that — it
 * just turns an already-constructed element tree into a full HTML document —
 * so it lives here, with zero fs/path/tsx imports, so it can be bundled for
 * *any* target: `nuke dev`, a Vercel Node function, or a Cloudflare Worker.
 *
 * This is what powers both:
 *   - ssr.ts's renderFile() (real app/pages routes, "use client" discovery
 *     done via component-analyzer.ts before calling in)
 *   - render-component.ts's renderComponent() (exported as 'nukejs/server',
 *     used to render arbitrary components outside app/pages — see there for
 *     why it always passes an empty client registry)
 */

import { renderElementToHtml, type RenderContext } from './renderer';
import { runWithRequestStore, normaliseHeaders, sanitiseHeaders } from './request-store';
import { runWithCacheStore } from './cache-store';
import {
    runWithHtmlStore,
    resolveTitle,
    type HtmlStore,
    type MetaTag,
    type LinkTag,
    type ScriptTag,
    type StyleTag,
} from './html-store';
import { getDebugLevel, type DebugLevel } from './logger';
import type { ComponentInfo } from './component-analyzer';

// ─── Debug level conversion ───────────────────────────────────────────────────

/**
 * Converts the server-side DebugLevel to the string format expected by the
 * browser's makeLogger() function in bundle.ts.
 */
function toClientDebugLevel(level: DebugLevel): string {
    if (level === true) return 'verbose';
    if (level === 'info') return 'info';
    if (level === 'error') return 'error';
    return 'silent';
}

// ─── HTML serialization helpers ───────────────────────────────────────────────

function escapeAttr(str: string): string {
    return str.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

/** Serializes an attribute map to `key="value" …`, omitting undefined/false values. */
function renderAttrs(attrs: Record<string, string | boolean | undefined>): string {
    return Object.entries(attrs)
        .filter(([, v]) => v !== undefined && v !== false)
        .map(([k, v]) => v === true ? k : `${k}="${escapeAttr(String(v))}"`)
        .join(' ');
}

/** Returns `<tag attrs>` or `<tag>` depending on whether attrs are non-empty. */
function openTag(tag: string, attrs: Record<string, string | undefined>): string {
    const str = renderAttrs(attrs);
    return str ? `<${tag} ${str}>` : `<${tag}>`;
}

// ─── Head tag renderers ───────────────────────────────────────────────────────

function metaKey(k: string): string {
    return k === 'httpEquiv' ? 'http-equiv' : k;
}

function linkKey(k: string): string {
    if (k === 'hrefLang') return 'hreflang';
    if (k === 'crossOrigin') return 'crossorigin';
    return k;
}

function renderMetaTag(tag: MetaTag): string {
    const attrs: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(tag)) if (v !== undefined) attrs[metaKey(k)] = v;
    return `  <meta ${renderAttrs(attrs)} />`;
}

function renderLinkTag(tag: LinkTag): string {
    const attrs: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(tag)) if (v !== undefined) attrs[linkKey(k)] = v;
    return `  <link ${renderAttrs(attrs)} />`;
}

function renderScriptTag(tag: ScriptTag): string {
    const attrs: Record<string, string | boolean | undefined> = {
        src: tag.src,
        type: tag.type,
        crossorigin: tag.crossOrigin,
        integrity: tag.integrity,
        defer: tag.defer,
        async: tag.async,
        nomodule: tag.noModule,
    };
    const attrStr = renderAttrs(attrs);
    const open = attrStr ? `<script ${attrStr}>` : '<script>';
    return `  ${open}${tag.src ? '' : (tag.content ?? '')}</script>`;
}

function renderStyleTag(tag: StyleTag): string {
    const media = tag.media ? ` media="${escapeAttr(tag.media)}"` : '';
    return `  <style${media}>${tag.content ?? ''}</style>`;
}

/**
 * Renders all useHtml()-sourced head tags wrapped in <!--n-head--> sentinels.
 * Scripts with position='body' are excluded here — they go in renderManagedBodyScripts().
 * Returns an empty array when none of the stores have any tags (no sentinels
 * emitted for pages that don't call useHtml).
 */
function renderManagedHeadTags(store: HtmlStore): string[] {
    const headScripts = store.script.filter(s => (s.position ?? 'head') === 'head');
    const tags = [
        ...store.meta.map(renderMetaTag),
        ...store.link.map(renderLinkTag),
        ...store.style.map(renderStyleTag),
        ...headScripts.map(renderScriptTag),
    ];
    if (tags.length === 0) return [];
    return ['  <!--n-head-->', ...tags, '  <!--/n-head-->'];
}

/**
 * Renders all useHtml()-sourced scripts with position='body', wrapped in
 * <!--n-body-scripts-->…<!--/n-body-scripts--> sentinels.
 * Injected just before </body> so scripts execute after page content is in the DOM.
 * Returns an empty array when there are no body-position scripts.
 */
function renderManagedBodyScripts(store: HtmlStore): string[] {
    const bodyScripts = store.script.filter(s => s.position === 'body');
    if (bodyScripts.length === 0) return [];
    return ['  <!--n-body-scripts-->', ...bodyScripts.map(renderScriptTag), '  <!--/n-body-scripts-->'];
}

// ─── Core render helper ───────────────────────────────────────────────────────

/**
 * Document assembly, driven by an already-constructed element tree — the
 * caller (ssr.ts's renderFile, or render-component.ts's renderComponent)
 * owns discovering that tree and any "use client" registry beforehand.
 */
export interface RenderDocumentOptions {
    /** The already-wrapped element to render. */
    element: unknown;
    /**
     * id → absolute file path of every "use client" component reachable in
     * this tree. Omit (or leave empty) for pure SSR with no hydration wiring —
     * that's the only safe default outside app/pages, since discovering this
     * map requires reading source files off disk (see component-analyzer.ts),
     * which isn't available on every deploy target.
     */
    clientRegistry?: Map<string, string>;
    /**
     * Resolves the client-component cache used to match tree entries against
     * `clientRegistry`. Required only when `clientRegistry` is non-empty.
     */
    resolveComponentCache?: () => Map<string, ComponentInfo>;
    url: string;
    params?: Record<string, string | string[]>;
    query?: Record<string, string | string[]>;
    headers?: Record<string, string | string[] | undefined>;
    isDev?: boolean;
    skipClientSSR?: boolean;
    /** Used only if the tree never calls useHtml({ title }). */
    defaultTitle?: string;
}

export async function renderDocument(options: RenderDocumentOptions): Promise<string> {
    const {
        element,
        clientRegistry,
        resolveComponentCache,
        url,
        params = {},
        query = {},
        headers = {},
        isDev = false,
        skipClientSSR = false,
        defaultTitle = 'NukeJS',
    } = options;

    const cleanUrl = url.split('?')[0];

    const normHeaders = normaliseHeaders(headers);
    const safeHeaders = sanitiseHeaders(headers);

    // ── Client component registry ────────────────────────────────────────────────
    const registry = clientRegistry ?? new Map<string, string>();

    // ── Rendering ─────────────────────────────────────────────────────────────────
    const ctx: RenderContext = {
        registry,
        hydrated: new Set(),
        skipClientSSR,
        getComponentCache: resolveComponentCache,
    };

    let appHtml = '';
    const store: HtmlStore = await runWithRequestStore(
        {
            url,
            pathname: cleanUrl,
            params,
            query,
            headers: normHeaders,
        },
        () => runWithCacheStore(() => runWithHtmlStore(async () => {
            appHtml = await renderElementToHtml(element, ctx);
        })),
    );

    // ── Head assembly ─────────────────────────────────────────────────────────────
    const pageTitle = resolveTitle(store.titleOps, defaultTitle);

    const headLines: string[] = [
        '  <meta charset="utf-8" />',
        '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
        `  <title>${escapeAttr(pageTitle)}</title>`,
        ...renderManagedHeadTags(store),
    ];

    // ── Runtime data blob ─────────────────────────────────────────────────────────
    const runtimeData = JSON.stringify({
        hydrateIds: [...ctx.hydrated],
        allIds: [...registry.keys()],
        url,
        params,
        query,
        headers: safeHeaders,
        debug: toClientDebugLevel(getDebugLevel()),
    })
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026');

    // ── Body scripts ──────────────────────────────────────────────────────────────
    const bodyScriptLines = renderManagedBodyScripts(store);
    const bodyScriptsHtml = bodyScriptLines.length > 0
        ? '\n' + bodyScriptLines.join('\n') + '\n'
        : '';

    // ── Full document ─────────────────────────────────────────────────────────────
    return `<!DOCTYPE html>
${openTag('html', store.htmlAttrs)}
<head>
${headLines.join('\n')}
</head>
${openTag('body', store.bodyAttrs)}
  <div id="app">${appHtml}</div>

  <script id="__n_data" type="application/json">${runtimeData}</script>

  <script type="importmap">
{
  "imports": {
    "react":             "/__react.js",
    "react-dom/client":  "/__react.js",
    "react/jsx-runtime": "/__react.js",
    "nukejs":            "/__n.js"
  }
}
  </script>

  <script type="module">
    await import('react');
    const { initRuntime } = await import('nukejs');
    const data = JSON.parse(document.getElementById('__n_data').textContent);
    initRuntime(data);
  </script>

  ${isDev ? '<script type="module" src="/__hmr.js"></script>' : ''}
${bodyScriptsHtml}</body>
</html>`;
}