/**
 * render-component.ts — render a component that isn't a page.
 *
 * serverSideRender() (ssr.ts) only renders files matchRoute() finds under
 * app/pages. Content resolved another way at request time — a DB-driven
 * webhook path, a CMS route — had no path to real React SSR before this:
 * it either bypassed SSR entirely or used ReactDOMServer directly, which
 * produces markup with no hydration wiring, so any "use client" component
 * in the tree would silently never hydrate.
 *
 * SEO: renderComponent() always renders the full element tree to markup
 * server-side first (skipClientSSR defaults to false — see renderDocument
 * in ssr.ts) and returns one complete document. A crawler gets real,
 * populated HTML on the first response, same as any app/pages page; the
 * hydration script only makes that same markup interactive afterwards, it
 * doesn't produce it.
 */

import { createElement } from 'react';
import { pathToFileURL } from 'url';
import { tsImport } from 'tsx/esm/api';
import path from 'path';
import { renderDocument } from './ssr';

export interface RenderComponentOptions {
    /** Base dir hydrate IDs are hashed against. Only needs to be stable across renders — defaults to ./app/pages, the same base real pages use. */
    pagesDir?: string;
    /** Layout files to wrap the component in, outermost last. Omit for no layout. */
    layoutPaths?: string[];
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
 * Renders `filePath`'s default export to a full, standalone, server-rendered
 * HTML document. Any "use client" component reached from it hydrates for
 * real in the browser — same mechanism app/pages uses, just triggered by a
 * file path instead of a route match.
 */
export async function renderComponent(
    filePath: string,
    props: Record<string, unknown> = {},
    options: RenderComponentOptions = {},
): Promise<string> {
    const layoutPaths = options.layoutPaths ?? [];

    const { default: Component } = await tsImport(pathToFileURL(filePath).href, { parentURL: import.meta.url });
    let element: unknown = createElement(Component, props);
    for (let i = layoutPaths.length - 1; i >= 0; i--) {
        const { default: Layout } = await tsImport(pathToFileURL(layoutPaths[i]).href, { parentURL: import.meta.url });
        element = createElement(Layout, { children: element });
    }

    return renderDocument({
        registryEntryFiles: [filePath, ...layoutPaths],
        pagesDir: options.pagesDir ?? path.resolve('./app/pages'),
        element,
        url: options.url ?? '/',
        params: options.params,
        query: options.query,
        headers: options.headers,
        isDev: options.isDev ?? process.env.ENVIRONMENT !== 'production',
        // Always false here: the whole point is a real server-rendered
        // document for crawlers, not just a hydration target. skipClientSSR
        // exists in renderDocument only for ssr.ts's dev-mode HMR fast path.
        skipClientSSR: false,
        defaultTitle: options.title ?? 'NukeJS',
    });
}