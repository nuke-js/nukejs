/**
 * server.ts — server-only public API.
 *
 * Kept separate from index.ts on purpose: index.ts is the entry point the
 * client component bundler (bundler.ts, platform: 'browser') resolves
 * whenever a "use client" file imports from 'nukejs'. renderComponent()
 * pulls in tsx/esm/api and, transitively, ssr.ts's Node built-ins (fs,
 * node:worker_threads, …) — none of which esbuild can (or should) resolve
 * for a browser bundle. Anything server-only belongs here, under
 * 'nukejs/server', not in the shared index.
 */

export { renderComponent } from './render-component';
export type { RenderComponentOptions } from './render-component';