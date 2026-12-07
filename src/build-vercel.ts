/**
 * build-vercel.ts — Vercel Production Build
 *
 * Produces a .vercel/output/ directory conforming to the Vercel Build Output
 * API v3.  Two serverless functions are emitted:
 *
 *   api.func/   ← single dispatcher bundling all API route handlers
 *   pages.func/ ← single dispatcher bundling all SSR page handlers
 *
 * Static assets (React runtime, client components, public files) go to
 * .vercel/output/static/ and are served by Vercel's CDN directly.
 *
 * Notes on bundling strategy:
 *   - npm packages are FULLY BUNDLED (no node_modules at Vercel runtime).
 *   - Node built-ins are kept external (available in the nodejs24.x runtime).
 *   - A createRequire banner lets CJS packages (mongoose, etc.) resolve Node
 *     built-ins correctly inside the ESM output bundle.
 */

import fs   from 'fs';
import path from 'path';
import { randomBytes } from 'node:crypto';
import { build }       from 'esbuild';

import { loadConfig } from './config';
import {
  walkFiles,
  analyzeFile,
  collectServerPages,
  collectGlobalClientRegistry,
  bundleClientComponents,
  findPageLayouts,
  buildPerPageRegistry,
  makePageAdapterSource,
  buildClientComponentTagImports,
  buildCombinedBundle,
  copyPublicFiles,
  FALLBACK_ERROR_PAGE_JS,
} from './build-common';

// ─── Output directories ───────────────────────────────────────────────────────

const OUTPUT_DIR    = path.resolve('.vercel/output');
const FUNCTIONS_DIR = path.join(OUTPUT_DIR, 'functions');
const STATIC_DIR    = path.join(OUTPUT_DIR, 'static');

// Clean the entire .vercel/output/ folder before building so stale function
// bundles, removed routes, and renamed pages don't linger in the output.
if (fs.existsSync(OUTPUT_DIR)) {
  fs.rmSync(OUTPUT_DIR, { recursive: true, force: true });
  console.log('🗑️  Cleaned .vercel/output/');
}

for (const dir of [FUNCTIONS_DIR, STATIC_DIR])
  fs.mkdirSync(dir, { recursive: true });

// ─── Config ───────────────────────────────────────────────────────────────────

const config     = await loadConfig();
const SERVER_DIR = path.resolve(config.serverDir);
const PAGES_DIR  = path.resolve('./app/pages');
const PUBLIC_DIR = path.resolve('./app/public');

// ─── Shared esbuild config ────────────────────────────────────────────────────

/**
 * Node built-ins that should never be bundled.
 * npm packages are intentionally absent — they must be bundled because
 * Vercel serverless functions have no node_modules at runtime.
 */
const NODE_BUILTINS = [
  'node:*',
  'http', 'https', 'fs', 'path', 'url', 'crypto', 'stream', 'buffer',
  'events', 'util', 'os', 'net', 'tls', 'child_process', 'worker_threads',
  'cluster', 'dgram', 'dns', 'readline', 'zlib', 'assert', 'module',
  'perf_hooks', 'string_decoder', 'timers', 'async_hooks', 'v8', 'vm',
];

/**
 * Banner injected at the top of every Vercel function bundle.
 *
 * Why it's needed: esbuild bundles CJS packages (mongoose, etc.) into ESM
 * output and replaces their require() calls with a __require2 shim.  That
 * shim cannot resolve Node built-ins on its own inside an ESM module scope.
 * Injecting a real require (backed by createRequire) fixes the shim so that
 * dynamic require('crypto'), require('stream'), etc. work correctly.
 */
const CJS_COMPAT_BANNER = {
  js: `import { createRequire } from 'module';\nconst require = createRequire(import.meta.url);`,
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

type VercelRoute = { src: string; dest: string } | { handle: 'filesystem' };

/** Writes a bundled dispatcher into a Vercel .func directory. */
function emitVercelFunction(name: string, bundleText: string): void {
  const funcDir = path.join(FUNCTIONS_DIR, `${name}.func`);
  fs.mkdirSync(funcDir, { recursive: true });
  fs.writeFileSync(path.join(funcDir, 'index.mjs'), bundleText);
  fs.writeFileSync(
    path.join(funcDir, '.vc-config.json'),
    JSON.stringify({ runtime: 'nodejs24.x', handler: 'index.mjs', launcherType: 'Nodejs' }, null, 2),
  );
}

// ─── API dispatcher source ────────────────────────────────────────────────────

/**
 * Generates a single TypeScript dispatcher that imports every API route module,
 * matches the incoming URL against each route's regex, injects captured params,
 * and calls the right HTTP-method export (GET, POST, …) or default export.
 */
function makeApiDispatcherSource(
  routes: Array<{ absPath: string; srcRegex: string; paramNames: string[] }>,
  middlewarePath?: string,
): string {
  const middlewareImport = middlewarePath
    ? `import __userMiddleware__ from ${JSON.stringify(middlewarePath)};`
    : '';

  const middlewareRun = middlewarePath
    ? `
  // Run user middleware before routing.  If it ends the response, bail out.
  await __userMiddleware__(req, res);
  if ((res as any).writableEnded || (res as any).headersSent) return;
`
    : '';

  const imports = routes
    .map((r, i) => `import * as __api_${i}__ from ${JSON.stringify(r.absPath)};`)
    .join('\n');

  const routeEntries = routes
    .map((r, i) =>
      `  { regex: ${JSON.stringify(r.srcRegex)}, params: ${JSON.stringify(r.paramNames)}, mod: __api_${i}__ },`,
    )
    .join('\n');

  return `\
import type { IncomingMessage, ServerResponse } from 'http';
${imports}
${middlewareImport}

function enhance(res: ServerResponse) {
  (res as any).json = function(data: any, status = 200) {
    this.statusCode = status;
    this.setHeader('Content-Type', 'application/json');
    this.end(JSON.stringify(data));
  };
  (res as any).status = function(code: number) { this.statusCode = code; return this; };
  return res;
}

async function parseBody(req: IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk: any) => { body += chunk.toString(); });
    req.on('end', () => {
      try {
        resolve(
          body && req.headers['content-type']?.includes('application/json')
            ? JSON.parse(body)
            : body,
        );
      } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

const ROUTES = [
${routeEntries}
];

export default async function handler(req: IncomingMessage, res: ServerResponse) {
${middlewareRun}
  const url      = new URL(req.url || '/', 'http://localhost');
  const pathname = url.pathname;

  for (const route of ROUTES) {
    const m = pathname.match(new RegExp(route.regex));
    if (!m) continue;

    const method = (req.method || 'GET').toUpperCase();
    const apiRes = enhance(res);
    const apiReq = req as any;

    apiReq.body   = await parseBody(req);
    apiReq.query  = Object.fromEntries(url.searchParams);
    apiReq.params = {};
    route.params.forEach((name: string, i: number) => { apiReq.params[name] = m[i + 1]; });

    const fn = (route.mod as any)[method] ?? (route.mod as any)['default'];
    if (typeof fn !== 'function') {
      (apiRes as any).json({ error: \`Method \${method} not allowed\` }, 405);
      return;
    }
    await fn(apiReq, apiRes);
    return;
  }

  res.statusCode = 404;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ error: 'Not Found' }));
}
`;
}

// ─── Pages dispatcher source ──────────────────────────────────────────────────

/**
 * Generates a TypeScript dispatcher that imports each page's pre-generated
 * adapter, matches the incoming URL, encodes captured dynamic params as
 * query-string values (catch-all params use repeated keys), then delegates
 * to the matching handler.
 */
function makePagesDispatcherSource(
  routes: Array<{
    adapterPath:   string;
    srcRegex:      string;
    paramNames:    string[];
    catchAllNames: string[];
  }>,
  errorAdapters: { adapter404?: string; adapter500?: string } = {},
  middlewarePath?: string,
): string {
  const middlewareImport = middlewarePath
    ? `import __userMiddleware__ from ${JSON.stringify(middlewarePath)};`
    : '';

  const middlewareRun = middlewarePath
    ? `
  // Run user middleware before routing.  If it ends the response, bail out.
  await __userMiddleware__(req, res);
  if ((res as any).writableEnded || (res as any).headersSent) return;
`
    : '';

  const imports = routes
    .map((r, i) => `import __page_${i}__ from ${JSON.stringify(r.adapterPath)};`)
    .join('\n');

  const routeEntries = routes
    .map((r, i) =>
      `  { regex: ${JSON.stringify(r.srcRegex)}, params: ${JSON.stringify(r.paramNames)}, catchAll: ${JSON.stringify(r.catchAllNames)}, handler: __page_${i}__ },`,
    )
    .join('\n');

  const error404Import = errorAdapters.adapter404
    ? `import __error_404__ from ${JSON.stringify(errorAdapters.adapter404)};`
    : '';
  const error500Import = errorAdapters.adapter500
    ? `import __error_500__ from ${JSON.stringify(errorAdapters.adapter500)};`
    : '';

  const notFoundHandler = errorAdapters.adapter404
    ? `  try { return await __error_404__(req, res); } catch(e) { console.error('[_404 error]', e); __nukeSendErrorPage__(res, 404, undefined, undefined, __NUKE_DEV__); }`
    : `  __nukeSendErrorPage__(res, 404, undefined, undefined, __NUKE_DEV__);`;

  const clientErrorHandler = errorAdapters.adapter500
    ? `    try {
      const eq = new URLSearchParams();
      eq.set('__errorMessage', url.searchParams.get('__clientError') || 'Client error');
      const stack = url.searchParams.get('__clientStack');
      if (stack) eq.set('__errorStack', stack);
      req.url = '/_500?' + eq.toString();
      return await __error_500__(req, res);
    } catch(e) {
      console.error('[_500 client error]', e);
      __nukeSendErrorPage__(res, 500, url.searchParams.get('__clientError') || 'Client error', url.searchParams.get('__clientStack') || undefined, __NUKE_DEV__);
    }`
    : `    __nukeSendErrorPage__(res, 500, url.searchParams.get('__clientError') || 'Client error', url.searchParams.get('__clientStack') || undefined, __NUKE_DEV__);`;

  const errorHandler = errorAdapters.adapter500
    ? `    {
      const errMsg    = err instanceof Error ? err.message : String(err);
      const errStack  = err instanceof Error ? err.stack   : undefined;
      const errStatus = err?.status ?? err?.statusCode;
      try {
        const eq = new URLSearchParams();
        eq.set('__errorMessage', errMsg);
        if (errStack)  eq.set('__errorStack',  errStack);
        if (errStatus) eq.set('__errorStatus', String(errStatus));
        req.url = '/_500?' + eq.toString();
        return await __error_500__(req, res);
      } catch(e) {
        console.error('[_500 error]', e);
        __nukeSendErrorPage__(res, 500, errMsg, errStack, __NUKE_DEV__);
      }
    }`
    : `    {
      const errMsg   = err instanceof Error ? err.message : String(err);
      const errStack = err instanceof Error ? err.stack   : undefined;
      __nukeSendErrorPage__(res, 500, errMsg, errStack, __NUKE_DEV__);
    }`;

  return `\
import type { IncomingMessage, ServerResponse } from 'http';
${imports}
${error404Import}
${error500Import}
${middlewareImport}

const __NUKE_DEV__ = process.env.NODE_ENV !== 'production';
${FALLBACK_ERROR_PAGE_JS}

const ROUTES: Array<{
  regex:    string;
  params:   string[];
  catchAll: string[];
  handler:  (req: IncomingMessage, res: ServerResponse) => Promise<void>;
}> = [
${routeEntries}
];

export default async function handler(req: IncomingMessage, res: ServerResponse) {
${middlewareRun}
  const url      = new URL(req.url || '/', 'http://localhost');
  const pathname = url.pathname;

  // Client-side error — navigate directly to _500 handler.
  if (url.searchParams.has('__clientError')) {
${clientErrorHandler}
  }

  for (const route of ROUTES) {
    const m = pathname.match(new RegExp(route.regex));
    if (!m) continue;

    const catchAllSet = new Set(route.catchAll);
    route.params.forEach((name, i) => {
      const raw = m[i + 1] ?? '';
      if (catchAllSet.has(name)) {
        raw.split('/').filter(Boolean).forEach(seg => url.searchParams.append(name, seg));
      } else {
        url.searchParams.set(name, raw);
      }
    });
    req.url = pathname + (url.search || '');

    try {
      return await route.handler(req, res);
    } catch (err) {
      console.error('[handler error]', err);
${errorHandler}
      return;
    }
  }

${notFoundHandler}
}
`;
}

// ─── Middleware ───────────────────────────────────────────────────────────────

// Resolve user middleware (if present) once so both function bundles can
// import it.  The .ts source is bundled by esbuild as part of each dispatcher.
const userMiddlewareSrc  = path.resolve('middleware.ts');
const vercelMiddlewarePath = fs.existsSync(userMiddlewareSrc) ? userMiddlewareSrc : undefined;
if (vercelMiddlewarePath) console.log('  found     middleware.ts  (will be bundled into functions)');

// ─── Build API function ───────────────────────────────────────────────────────

const vercelRoutes: VercelRoute[] = [];

const apiFiles = walkFiles(SERVER_DIR);
if (apiFiles.length === 0) console.warn(`⚠  No server files found in ${SERVER_DIR}`);

const apiRoutes = apiFiles
  .map(relPath => ({ ...analyzeFile(relPath, 'api'), absPath: path.join(SERVER_DIR, relPath) }))
  .sort((a, b) => b.specificity - a.specificity);

if (apiRoutes.length > 0) {
  const dispatcherPath = path.join(SERVER_DIR, `_api_dispatcher_${randomBytes(4).toString('hex')}.ts`);
  fs.writeFileSync(dispatcherPath, makeApiDispatcherSource(apiRoutes, vercelMiddlewarePath));

  try {
    const result = await build({
      entryPoints: [dispatcherPath],
      bundle:      true,
      format:      'esm',
      platform:    'node',
      target:      'node20',
      banner:      CJS_COMPAT_BANNER,
      external:    NODE_BUILTINS,
      write:       false,
    });
    emitVercelFunction('api', result.outputFiles[0].text);
    console.log(`  built     API dispatcher → api.func  (${apiRoutes.length} route(s))`);
  } finally {
    fs.unlinkSync(dispatcherPath);
  }

  // API routes are listed before pages in config.json so they win on any
  // URL collision.  Static files in .vercel/output/static/ (app/public +
  // framework bundles) are served by Vercel's CDN before any route is checked.
  for (const { srcRegex } of apiRoutes)
    vercelRoutes.push({ src: srcRegex, dest: '/api' });
}

// ─── Build Pages function ─────────────────────────────────────────────────────

const serverPages = collectServerPages(PAGES_DIR);
const hasErrorPages = ['_404.tsx', '_500.tsx'].some(f => fs.existsSync(path.join(PAGES_DIR, f)));

if (serverPages.length > 0 || hasErrorPages) {
  // Pass 1 — bundle all client components to static files.
  const globalRegistry  = collectGlobalClientRegistry(serverPages, PAGES_DIR);
  const prerenderedHtml = await bundleClientComponents(globalRegistry, PAGES_DIR, STATIC_DIR);
  const prerenderedRecord = Object.fromEntries(prerenderedHtml);

  // Pass 2 — write one temp adapter per page next to its source file (so
  //           relative imports resolve correctly), then bundle everything in
  //           one esbuild pass via the dispatcher.
  const tempAdapterPaths: string[] = [];

  for (const page of serverPages) {
    const adapterDir  = path.dirname(page.absPath);
    const adapterPath = path.join(adapterDir, `_page_adapter_${randomBytes(4).toString('hex')}.ts`);

    const layoutPaths = findPageLayouts(page.absPath, PAGES_DIR);
    const { registry, clientComponentNames } = buildPerPageRegistry(page.absPath, layoutPaths, PAGES_DIR);

    const layoutImports = layoutPaths
      .map((lp, i) => {
        const rel = path.relative(adapterDir, lp).replace(/\\/g, '/');
        return `import __layout_${i}__ from ${JSON.stringify(rel.startsWith('.') ? rel : './' + rel)};`;
      })
      .join('\n');

    fs.writeFileSync(
      adapterPath,
      makePageAdapterSource({
        pageImport:                JSON.stringify('./' + path.basename(page.absPath)),
        layoutImports,
        clientComponentNames,
        clientComponentTagImports: buildClientComponentTagImports(registry, adapterDir),
        allClientIds:              [...registry.keys()],
        layoutArrayItems:          layoutPaths.map((_, i) => `__layout_${i}__`).join(', '),
        prerenderedHtml:           prerenderedRecord,
        routeParamNames:           page.paramNames,
        catchAllNames:             page.catchAllNames,
      }),
    );

    tempAdapterPaths.push(adapterPath);
    console.log(`  prepared  ${path.relative(PAGES_DIR, page.absPath)}  →  ${page.funcPath}  [page]`);
  }

  const dispatcherRoutes = serverPages.map((page, i) => ({
    adapterPath:   tempAdapterPaths[i],
    srcRegex:      page.srcRegex,
    paramNames:    page.paramNames,
    catchAllNames: page.catchAllNames,
  }));

  // Build error page adapters and include them in the dispatcher.
  const errorAdapters: { adapter404?: string; adapter500?: string } = {};
  const errorAdapterPaths: string[] = [];
  for (const [statusCode, key] of [[404, 'adapter404'], [500, 'adapter500']] as const) {
    const src = path.join(PAGES_DIR, `_${statusCode}.tsx`);
    if (!fs.existsSync(src)) continue;

    console.log(`  building  _${statusCode}.tsx  \u2192  pages.func  [error page]`);
    const adapterDir  = path.dirname(src);
    const adapterPath = path.join(adapterDir, `_error_adapter_${randomBytes(4).toString('hex')}.ts`);

    const layoutPaths = findPageLayouts(src, PAGES_DIR);
    const { registry, clientComponentNames } = buildPerPageRegistry(src, layoutPaths, PAGES_DIR);
    const layoutImports = layoutPaths
      .map((lp, i) => {
        const rel = path.relative(adapterDir, lp).replace(/\\/g, '/');
        return `import __layout_${i}__ from ${JSON.stringify(rel.startsWith('.') ? rel : './' + rel)};`;
      })
      .join('\n');

    fs.writeFileSync(adapterPath, makePageAdapterSource({
      pageImport:                JSON.stringify('./' + path.basename(src)),
      layoutImports,
      clientComponentNames,
      clientComponentTagImports: buildClientComponentTagImports(registry, adapterDir),
      allClientIds:              [...registry.keys()],
      layoutArrayItems:          layoutPaths.map((_, i) => `__layout_${i}__`).join(', '),
      prerenderedHtml:           prerenderedRecord,
      routeParamNames:           [],
      catchAllNames:             [],
      statusCode,
    }));

    errorAdapters[key] = adapterPath;
    errorAdapterPaths.push(adapterPath);
  }

  const dispatcherPath = path.join(PAGES_DIR, `_pages_dispatcher_${randomBytes(4).toString('hex')}.ts`);
  fs.writeFileSync(dispatcherPath, makePagesDispatcherSource(dispatcherRoutes, errorAdapters, vercelMiddlewarePath));

  try {
    const result = await build({
      entryPoints: [dispatcherPath],
      bundle:      true,
      format:      'esm',
      platform:    'node',
      target:      'node20',
      jsx:         'automatic',
      banner:      CJS_COMPAT_BANNER,
      external:    NODE_BUILTINS,
      define:      { 'process.env.NODE_ENV': '"production"' },
      write:       false,
    });
    emitVercelFunction('pages', result.outputFiles[0].text);
    console.log(`  built     Pages dispatcher → pages.func  (${serverPages.length} page(s))`);
  } finally {
    fs.unlinkSync(dispatcherPath);
    for (const p of tempAdapterPaths) if (fs.existsSync(p)) fs.unlinkSync(p);
    for (const p of errorAdapterPaths) if (fs.existsSync(p)) fs.unlinkSync(p);
  }

  for (const { srcRegex } of serverPages)
    vercelRoutes.push({ src: srcRegex, dest: '/pages' });
}

// ─── Vercel config ────────────────────────────────────────────────────────────

// `{ handle: 'filesystem' }` instructs Vercel's routing layer to check
// .vercel/output/static/ BEFORE evaluating any of our dynamic route rules.
// Without this, an optional catch-all like [[page]].tsx would intercept
// /__n.js, /__react.js, and app/public/* before the CDN can serve them.
fs.writeFileSync(
  path.join(OUTPUT_DIR, 'config.json'),
  JSON.stringify({ version: 3, routes: [{ handle: 'filesystem' }, ...vercelRoutes] }, null, 2),
);
fs.writeFileSync(
  path.resolve('vercel.json'),
  JSON.stringify({ runtime: 'nodejs24.x' }, null, 2),
);

// ─── Static assets ────────────────────────────────────────────────────────────

await buildCombinedBundle(STATIC_DIR);
copyPublicFiles(PUBLIC_DIR, STATIC_DIR);

const fnCount = (apiRoutes.length > 0 ? 1 : 0) + (serverPages.length > 0 ? 1 : 0);
console.log(`\n✓ Vercel build complete — ${fnCount} function(s) → .vercel/output`);