/**
 * render-component.ts — render a component that isn't a page.
 *
 * serverSideRender() (ssr.ts) only renders files matchRoute() finds under
 * app/pages. Content resolved another way — a DB-driven webhook path, a CMS
 * route, or (the main use case this was built for) an app that has *itself*
 * installed nukejs and wants to render a NukeJS component from its own
 * endpoint — had no path to real React SSR before this.
 *
 * DEPLOYMENT NOTE — why this takes a component, not a file path:
 *   An earlier version took a file path and dynamically transpiled +
 *   imported it at request time (via tsx's tsImport). That only works in a
 *   long-running Node process with the real source tree on disk — it breaks
 *   on Vercel (functions are pre-bundled; no source files ship, and no raw
 *   filesystem read can find a path that wasn't statically discoverable at
 *   build time) and is fundamentally impossible on Cloudflare Workers (no
 *   filesystem, no dynamic code loading at all, ever).
 *
 *   Instead, renderComponent() takes an already-imported component. The
 *   calling app does a normal, static `import Widget from './Widget'` in
 *   its *own* endpoint file — a Vercel function, a Cloudflare Worker
 *   handler, a plain Node route, whatever. Because it's an ordinary static
 *   import in the caller's own code, the caller's own bundler resolves it
 *   at build time like any other module. renderComponent() never touches
 *   the filesystem, never dynamically imports anything, and has zero
 *   Node-only dependencies — so it works identically on all three targets.
 *
 * HYDRATION NOTE:
 *   This always renders pure server-side markup — no "use client" hydration
 *   wiring. Detecting hydration boundaries (component-analyzer.ts) requires
 *   reading and hashing source files off disk, which isn't available on
 *   Cloudflare and isn't reliable against a pre-bundled Vercel function
 *   either, so it's intentionally left out here rather than working on only
 *   one target. That's a fine trade-off for most uses of this function
 *   (webhook-rendered HTML, CMS content, server-rendered widgets/emails);
 *   pages under app/pages still get full hydration as usual. If you need an
 *   interactive island inside a renderComponent() result, boot it as a
 *   normal client-side widget the browser mounts separately, rather than via
 *   NukeJS's SSR hydration marker mechanism.
 *
 * SEO: renderComponent() always renders the full element tree to markup
 * server-side and returns one complete document — a crawler gets real,
 * populated HTML on the first response, same as any app/pages page.
 */

import { createElement, type ComponentType } from 'react';
import { renderDocument } from './render-document';

export interface RenderComponentOptions {
  /** Layout components to wrap the element in, outermost last. Each receives `{ children }` as props. Omit for no layout. */
  layouts?: ComponentType<{ children: unknown }>[];
  /** Exposed via useRequest()/useRouter() inside the component. Defaults to '/'. */
  url?: string;
  params?: Record<string, string | string[]>;
  query?: Record<string, string | string[]>;
  headers?: Record<string, string | string[] | undefined>;
  isDev?: boolean;
  /** Fallback title, used only if the component never calls useHtml({ title }). */
  title?: string;
}

/**
 * Renders `Component` to a full, standalone, server-rendered HTML document.
 * `Component` and any `options.layouts` must already be imported by the
 * caller (a plain, static ES import) — see the module doc above for why.
 */
export async function renderComponent(
  Component: ComponentType<any>,
  props: Record<string, unknown> = {},
  options: RenderComponentOptions = {},
): Promise<string> {
  const layouts = options.layouts ?? [];

  let element: unknown = createElement(Component, props);
  for (let i = layouts.length - 1; i >= 0; i--) {
    element = createElement(layouts[i], { children: element });
  }

  return renderDocument({
    element,
    // No clientRegistry / resolveComponentCache — pure SSR, see module doc.
    url: options.url ?? '/',
    params: options.params,
    query: options.query,
    headers: options.headers,
    isDev: options.isDev ?? process.env.ENVIRONMENT !== 'production',
    skipClientSSR: false,
    defaultTitle: options.title ?? 'NukeJS',
  });
}