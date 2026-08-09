/**
 * renderer.ts — Dev-Mode Async SSR Renderer
 *
 * Implements a recursive async renderer used in `nuke dev` to convert a React
 * element tree into an HTML string.  It is a lighter alternative to
 * react-dom/server.renderToString that:
 *
 *   - Supports async server components (components that return Promises).
 *   - Emits <span data-hydrate-id="…"> markers for "use client" boundaries
 *     instead of trying to render them server-side without their browser APIs.
 *   - Serializes props passed to client components into the marker's
 *     data-hydrate-props attribute so the browser can reconstruct them.
 *
 * In production (nuke build), the equivalent renderer is inlined into each
 * page's standalone bundle by build-common.ts (makePageAdapterSource).
 *
 * RenderContext:
 *   registry    — Map<id, filePath> of all client components for this page.
 *                 Populated by component-analyzer.ts before rendering.
 *   hydrated    — Set<id> populated during render; used to tell the browser
 *                 which components to hydrate on this specific request.
 *   skipClientSSR — When true (HMR request), client components emit an empty
 *                 marker instead of running renderToString (faster dev reload).
 *   getComponentCache — Resolves the id→ComponentInfo cache used to identify
 *                 client-component boundaries. Injected rather than imported
 *                 directly so this module never has a hard dependency on
 *                 component-analyzer.ts (which touches fs/path — see below).
 *
 * NOTE ON THE INDIRECTION ABOVE:
 *   component-analyzer.ts reads and hashes files off disk, so it can never be
 *   part of a browser/Cloudflare-Worker bundle. renderComponent() (see
 *   render-component.ts, exported from 'nukejs/server') reuses this same
 *   renderer for pure-SSR rendering outside app/pages, with an empty registry
 *   and no cache resolver — so this file must not statically import anything
 *   fs-touching, even for code paths that only run when registry is non-empty.
 */

import { createElement, Fragment } from 'react';
import { renderToString } from 'react-dom/server';
import { log } from './logger';
import type { ComponentInfo } from './component-analyzer';
import { escapeHtml } from './utils';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface RenderContext {
  /** id → absolute file path for every client component reachable from this page. */
  registry:       Map<string, string>;
  /** Populated during render: IDs of client components actually encountered. */
  hydrated:       Set<string>;
  /** When true, skip renderToString for client components (faster HMR). */
  skipClientSSR?: boolean;
  /**
   * Resolves the client-component cache. Omitted when there's no file-based
   * registry to look entries up against (e.g. renderComponent() outside
   * app/pages) — in that case `registry` is always empty anyway, so the
   * lookup loops below never run, but the *type* stays real either way.
   */
  getComponentCache?: () => Map<string, ComponentInfo>;
}

// ─── Wrapper attribute helpers ────────────────────────────────────────────────

/**
 * Attributes that belong on the hydration <span> wrapper rather than being
 * forwarded to the inner client component.  Includes className, style, id,
 * and any data-* / aria-* attributes.
 */
function isWrapperAttr(key: string): boolean {
  return (
    key === 'className' ||
    key === 'style'     ||
    key === 'id'        ||
    key.startsWith('data-') ||
    key.startsWith('aria-')
  );
}

/**
 * Splits props into two bags:
 *   wrapperAttrs   — keys destined for the <span> (className, style, id, data-*, aria-*)
 *   componentProps — everything else, forwarded to the actual component
 */
function splitWrapperAttrs(props: any): {
  wrapperAttrs:   Record<string, any>;
  componentProps: Record<string, any>;
} {
  const wrapperAttrs:   Record<string, any> = {};
  const componentProps: Record<string, any> = {};
  for (const [key, value] of Object.entries((props || {}) as Record<string, any>)) {
    if (isWrapperAttr(key)) wrapperAttrs[key]   = value;
    else                    componentProps[key] = value;
  }
  return { wrapperAttrs, componentProps };
}

/**
 * Converts a wrapper-attrs bag into an HTML attribute string (leading space
 * included when non-empty) suitable for direct interpolation into a tag.
 *
 *   className → class
 *   style obj → "prop:value;…" CSS string
 */
function buildWrapperAttrString(attrs: Record<string, any>): string {
  const parts = Object.entries(attrs)
    .map(([key, value]) => {
      if (key === 'className') key = 'class';

      if (key === 'style' && typeof value === 'object') {
        // Always prepend display:contents so the wrapper span is invisible to
        // layout, then layer any caller-supplied style properties on top.
        const css = 'display:contents;' + Object.entries(value as Record<string, any>)
          .map(([k, v]) => {
            const prop    = k.replace(/[A-Z]/g, m => `-${m.toLowerCase()}`);
            const safeVal = String(v).replace(/[<>"'`\\]/g, '');
            return `${prop}:${safeVal}`;
          })
          .join(';');
        return `style="${css}"`;
      }

      if (typeof value === 'boolean') return value ? key : '';
      if (value == null) return '';
      return `${key}="${escapeHtml(String(value))}"`;
    })
    .filter(Boolean);

  // When no style prop was passed by the caller we still need display:contents.
  if (!('style' in attrs)) parts.push('style="display:contents"');

  return parts.length ? ' ' + parts.join(' ') : '';
}

// ─── Top-level renderer ───────────────────────────────────────────────────────

/**
 * Recursively renders a React element (or primitive) to an HTML string.
 *
 * Handles:
 *   null / undefined / boolean  → ''
 *   string / number             → HTML-escaped text
 *   array                       → rendered in parallel, joined
 *   Fragment                    → renders children directly
 *   HTML element string         → renderHtmlElement()
 *   function component          → renderFunctionComponent()
 */
export async function renderElementToHtml(
  element: any,
  ctx: RenderContext,
): Promise<string> {
  if (element === null || element === undefined || typeof element === 'boolean') return '';
  if (typeof element === 'string' || typeof element === 'number')
    return escapeHtml(String(element));

  if (Array.isArray(element)) {
    const parts = await Promise.all(element.map(e => renderElementToHtml(e, ctx)));
    return parts.join('');
  }

  if (!element.type) return '';

  const { type, props } = element;

  if (type === Fragment)              return renderElementToHtml(props.children, ctx);
  if (typeof type === 'string')       return renderHtmlElement(type, props, ctx);
  if (typeof type === 'function')     return renderFunctionComponent(type, props, ctx);

  return '';
}

// ─── HTML element renderer ────────────────────────────────────────────────────

/**
 * Renders a native HTML element (e.g. `<div className="foo">`).
 *
 * Attribute conversion:
 *   className → class
 *   htmlFor   → for
 *   style     → converted from camelCase object to CSS string
 *   boolean   → omitted when false, rendered as name-only attribute when true
 *   dangerouslySetInnerHTML → inner HTML set verbatim (no escaping)
 *
 * Void elements (img, br, input, etc.) are self-closed.
 */
async function renderHtmlElement(
  type: string,
  props: any,
  ctx: RenderContext,
): Promise<string> {
  const { children, ...attributes } = (props || {}) as Record<string, any>;

  const attrs = Object.entries(attributes as Record<string, any>)
    .map(([key, value]) => {
      // React prop name → HTML attribute name.
      if (key === 'className')              key = 'class';
      if (key === 'htmlFor')                key = 'for';
      if (key === 'dangerouslySetInnerHTML') return ''; // handled separately below

      if (typeof value === 'boolean') return value ? key : '';

      // camelCase style object → "prop:value;…" CSS string.
      if (key === 'style' && typeof value === 'object') {
        const styleStr = Object.entries(value)
          .map(([k, v]) => {
            const prop    = k.replace(/[A-Z]/g, m => `-${m.toLowerCase()}`);
            // Strip characters that could break out of the attribute value.
            const safeVal = String(v).replace(/[<>"'`\\]/g, '');
            return `${prop}:${safeVal}`;
          })
          .join(';');
        return `style="${styleStr}"`;
      }

      return `${key}="${escapeHtml(String(value))}"`;
    })
    .filter(Boolean)
    .join(' ');

  const attrStr = attrs ? ` ${attrs}` : '';

  if (props?.dangerouslySetInnerHTML) {
    return `<${type}${attrStr}>${props.dangerouslySetInnerHTML.__html}</${type}>`;
  }

  // Void elements cannot have children.
  if (['img', 'br', 'hr', 'input', 'meta', 'link'].includes(type)) {
    return `<${type}${attrStr} />`;
  }

  const childrenHtml = children ? await renderElementToHtml(children, ctx) : '';
  return `<${type}${attrStr}>${childrenHtml}</${type}>`;
}

// ─── Function component renderer ──────────────────────────────────────────────

/**
 * Renders a function (or class) component.
 *
 * Client boundary detection:
 *   The component cache maps file paths to ComponentInfo.  We match the
 *   component's function name against the default export of each registered
 *   client file to determine whether this component is a client boundary.
 *
 *   If it is, we emit a hydration marker and optionally run renderToString
 *   to produce the initial HTML inside the marker (skipped when skipClientSSR
 *   is set, e.g. during HMR navigation).
 *
 * Class components:
 *   Instantiated via `new type(props)` and their render() method called.
 *
 * Async components:
 *   Awaited if the return value is a Promise (standard server component pattern).
 */
async function renderFunctionComponent(
  type: Function,
  props: any,
  ctx: RenderContext,
): Promise<string> {
  const componentCache = ctx.getComponentCache ? ctx.getComponentCache() : new Map<string, ComponentInfo>();

  // Check whether this component function is a registered client component.
  // We prefer an identity tag stamped onto the function object itself (see
  // buildClientComponentTagImports in build-common.ts, used by production
  // builds) because matching by `type.name` is fragile — it breaks the
  // moment two components share a name, and breaks entirely once a bundler
  // renames colliding identifiers. Dev mode never bundles, so name-matching
  // still works here, but we tag on first match so any downstream code
  // (or a future render of the same component) can rely on the tag too.
  for (const [id, filePath] of ctx.registry.entries()) {
    const info = componentCache.get(filePath);
    if (!info?.isClientComponent) continue;

    if ((type as any).__nukeClientId === id) {
      // Already tagged — fast, unambiguous match.
    } else {
      // Match by default export function name (cached — handles both source and
      // esbuild-compiled formats; see component-analyzer.getExportedDefaultName).
      if (!info.exportedName || type.name !== info.exportedName) continue;
      (type as any).__nukeClientId = id;
    }

    // This is a client boundary.
    try {
      ctx.hydrated.add(id);

      // Split props: wrapper attrs go on the <span>, the rest reach the component.
      const { wrapperAttrs, componentProps } = splitWrapperAttrs(props);
      const wrapperAttrStr = buildWrapperAttrString(wrapperAttrs);

      // Resolve props once into a matched pair: `real` (actual React nodes,
      // used to produce the initial SSR markup below) and `json` (the
      // JSON-safe payload embedded in data-hydrate-props). Deriving both from
      // the same pass guarantees any server-rendered content they contain is
      // identical in both places — required for hydrateRoot() to reconcile
      // without a mismatch. See prepareProps() for details.
      const { real: hydrationSafeProps, json: serializedProps } =
        await prepareProps(componentProps, ctx);
      log.verbose(`Client component rendered for hydration: ${id} (${filePath.split(/[\\/]/).pop()})`);

      // Optionally SSR the component so the initial HTML is meaningful
      // (improves perceived performance and avoids layout shift).
      const html = ctx.skipClientSSR
        ? ''
        : renderToString(createElement(type as React.ComponentType<any>, hydrationSafeProps));

      return `<span data-hydrate-id="${id}"${wrapperAttrStr} data-hydrate-props="${escapeHtml(
        JSON.stringify(serializedProps),
      )}">${html}</span>`;
    } catch (err) {
      log.error('Error rendering client component:', err);
      return `<div style="color:red">Error rendering client component: ${escapeHtml(String(err))}</div>`;
    }
  }

  // Server component — call it and recurse into the result.
  // Do NOT catch here: errors must propagate up so serverSideRender can
  // render _500.tsx. The client-component catch above is kept because those
  // errors are hydration failures, not page-level errors.
  const result   = type(props);
  const resolved = result?.then ? await result : result;
  return renderElementToHtml(resolved, ctx);
}

// ─── Prop resolution ──────────────────────────────────────────────────────────

/**
 * Resolves a props object into a matched pair:
 *
 *   real  — the same props, but with any embedded *server*-component React
 *           elements (see prepareElement) replaced by an opaque static-HTML
 *           wrapper. Passed to `renderToString` to build the client boundary's
 *           initial SSR markup.
 *   json  — a JSON-safe version of the same tree for the data-hydrate-props
 *           attribute, so the browser can reconstruct equivalent props when it
 *           hydrates the component.
 *
 * Deriving both from a single pass — and rendering each server component's
 * HTML exactly once — guarantees the two stay in sync. Previously these were
 * produced independently: the "real" props kept the original, unserialized
 * children (so SSR markup looked correct), while the serialized props simply
 * dropped any server component it found (they aren't function components the
 * client can construct on its own). That meant `data-hydrate-props` silently
 * lost content like `<Link><Posts /></Link>`'s children, so hydrateRoot()
 * mounted the client with no children while the DOM it was reconciling
 * against had real content in it — a hydration mismatch. Text children never
 * hit this path (strings serialize as themselves), which is why the bug only
 * showed up with a component child.
 */
async function prepareProps(
  props: any,
  ctx: RenderContext,
): Promise<{ real: any; json: any }> {
  if (!props || typeof props !== 'object') return { real: props, json: props };
  const real: any = {};
  const json: any = {};
  for (const [key, value] of Object.entries(props as Record<string, any>)) {
    const p = await prepareValue(value, ctx);
    real[key] = p.real;
    if (p.json !== undefined) json[key] = p.json;
  }
  return { real, json };
}

async function prepareValue(value: any, ctx: RenderContext): Promise<{ real: any; json: any }> {
  if (value === null || value === undefined) return { real: value, json: value };
  if (typeof value === 'function')           return { real: value, json: undefined }; // not serializable
  if (typeof value !== 'object')             return { real: value, json: value };

  if (Array.isArray(value)) {
    const items = await Promise.all(value.map(v => prepareValue(v, ctx)));
    return {
      real: items.map(i => i.real),
      json: items.map(i => i.json).filter(i => i !== undefined),
    };
  }

  if ((value as any).$$typeof) return prepareElement(value, ctx);

  const real: any = {};
  const json: any = {};
  for (const [k, v] of Object.entries(value as Record<string, any>)) {
    const p = await prepareValue(v, ctx);
    real[k] = p.real;
    if (p.json !== undefined) json[k] = p.json;
  }
  return { real, json };
}

/**
 * Resolves a single React element found inside a client component's props.
 *
 *   Native element (<div>, <a>, …) → recurse into its props; wire format
 *                                     { __re: 'html', tag, props }.
 *   Fragment (<>…</>)              → recurse into its props; wire format
 *                                     { __re: 'fragment', props }.
 *   Client component               → left as-is for `real` (React renders it
 *                                     normally inside the boundary's own
 *                                     renderToString call); wire format
 *                                     { __re: 'client', componentId, props }
 *                                     so the browser can mount it for real.
 *   Server component                → cannot run in the browser at all, so
 *                                     it's rendered to a plain HTML string
 *                                     with the framework's own renderer
 *                                     (handles async components and any
 *                                     nested client boundaries inside it) and
 *                                     wrapped in an inert
 *                                     `<span style="display:contents">`
 *                                     carrying that HTML — identically on
 *                                     both `real` and `json`, so the server
 *                                     markup and the client's reconstructed
 *                                     tree have the same shape. Wire format
 *                                     { __re: 'static', html }.
 */
async function prepareElement(element: any, ctx: RenderContext): Promise<{ real: any; json: any }> {
  const { type, props } = element;

  if (type === Fragment) {
    const p = await prepareProps(props, ctx);
    return { real: createElement(Fragment, p.real), json: { __re: 'fragment', props: p.json } };
  }

  if (typeof type === 'string') {
    const p = await prepareProps(props, ctx);
    return { real: createElement(type, p.real), json: { __re: 'html', tag: type, props: p.json } };
  }

  if (typeof type === 'function') {
    const componentCache = ctx.getComponentCache ? ctx.getComponentCache() : new Map<string, ComponentInfo>();
    for (const [id, filePath] of ctx.registry.entries()) {
      const info = componentCache.get(filePath);
      if (!info?.isClientComponent) continue;
      if ((type as any).__nukeClientId === id || (info.exportedName && type.name === info.exportedName)) {
        (type as any).__nukeClientId = id;
        const p = await prepareProps(props, ctx);
        return {
          real: element, // untouched — React renders it directly within the outer renderToString call
          json: { __re: 'client', componentId: id, props: p.json },
        };
      }
    }

    // Server component — pre-render once and reuse the same markup on both sides.
    const html = await renderElementToHtml(element, ctx);
    const wrapperProps = {
      style: { display: 'contents' },
      'data-n-static': true,
      dangerouslySetInnerHTML: { __html: html },
    };
    return { real: createElement('span', wrapperProps), json: { __re: 'static', html } };
  }

  return { real: element, json: undefined };
}