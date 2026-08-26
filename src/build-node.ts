/**
 * build-node.ts — Node.js Production Build
 *
 * Produces a self-contained dist/ directory that runs with:
 *   node dist/index.mjs
 *
 * Output layout:
 *   dist/
 *     index.mjs          ← HTTP server entry point (routing: static → framework → api → pages)
 *     manifest.json      ← Route → handler mapping
 *     api/<route>.mjs    ← Bundled API handlers
 *     pages/<route>.mjs  ← Bundled page handlers
 *     static/            ← __n.js, client components, public files
 */

import fs   from 'fs';
import path from 'path';
import { build } from 'esbuild';

import { loadConfig } from './config';
import {
  analyzeFile,
  walkFiles,
  buildPages,
  bundleApiHandler,
  buildCombinedBundle,
  copyPublicFiles,
  FALLBACK_ERROR_PAGE_JS,
  type AnalyzedRoute,
} from './build-common';

// ─── Output directories ───────────────────────────────────────────────────────

const OUT_DIR    = path.resolve('dist');
const API_DIR    = path.join(OUT_DIR, 'api');
const PAGES_DIR_ = path.join(OUT_DIR, 'pages');
const STATIC_DIR = path.join(OUT_DIR, 'static');

// Clean the entire dist/ folder before building so stale bundles, removed
// routes, and renamed pages don't linger in the output.
if (fs.existsSync(OUT_DIR)) {
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  console.log('🗑️  Cleaned dist/');
}

for (const dir of [API_DIR, PAGES_DIR_, STATIC_DIR])
  fs.mkdirSync(dir, { recursive: true });

// ─── Config ───────────────────────────────────────────────────────────────────

const config     = await loadConfig();
const SERVER_DIR = path.resolve(config.serverDir);
const PAGES_DIR  = path.resolve('./app/pages');
const PUBLIC_DIR = path.resolve('./app/public');

// ─── Route manifest ───────────────────────────────────────────────────────────

interface ManifestEntry {
  /** Regex string matching the URL path, e.g. '^/users/([^/]+)$' */
  srcRegex:      string;
  /** Names of captured groups in srcRegex order */
  paramNames:    string[];
  /** Subset of paramNames whose runtime values are string[] (catch-all params) */
  catchAllNames: string[];
  /** Path to the bundled handler relative to dist/, e.g. 'api/users/[id].mjs' */
  handler:       string;
  type:          'api' | 'page';
}

const manifest: ManifestEntry[] = [];

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Converts a funcPath like '/api/users/[id]' to a filename 'users/[id].mjs'. */
function funcPathToFilename(funcPath: string, prefix: 'api' | 'page'): string {
  return funcPath.replace(new RegExp(`^\\/${prefix}\\/`), '') + '.mjs';
}

// ─── Middleware ───────────────────────────────────────────────────────────────

// If the user has a middleware.ts at the project root, compile it to
// dist/middleware.mjs so the production server can import it at startup.
const userMiddlewareSrc = path.resolve('middleware.ts');
const hasUserMiddleware = fs.existsSync(userMiddlewareSrc);

if (hasUserMiddleware) {
  const result = await build({
    entryPoints: [userMiddlewareSrc],
    bundle:      true,
    format:      'esm',
    platform:    'node',
    target:      'node20',
    packages:    'external',
    write:       false,
  });
  fs.writeFileSync(path.join(OUT_DIR, 'middleware.mjs'), result.outputFiles[0].text);
  console.log('  built     middleware.ts  →  dist/middleware.mjs');
}

// ─── API routes ───────────────────────────────────────────────────────────────

const apiFiles = walkFiles(SERVER_DIR);
if (apiFiles.length === 0) console.warn(`⚠  No server files found in ${SERVER_DIR}`);

const apiRoutes = apiFiles
  .map(relPath => ({ ...analyzeFile(relPath, 'api'), absPath: path.join(SERVER_DIR, relPath) }))
  .sort((a, b) => b.specificity - a.specificity);

for (const { srcRegex, paramNames, catchAllNames, funcPath, absPath } of apiRoutes) {
  console.log(`  building  ${path.relative(SERVER_DIR, absPath)}  →  ${funcPath}`);

  const filename = funcPathToFilename(funcPath, 'api');
  const outPath  = path.join(API_DIR, filename);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, await bundleApiHandler(absPath));

  manifest.push({ srcRegex, paramNames, catchAllNames, handler: path.join('api', filename), type: 'api' });
}

// ─── Page routes ──────────────────────────────────────────────────────────────

const { pages: builtPages, has404, has500 } = await buildPages(PAGES_DIR, STATIC_DIR, PAGES_DIR_);

for (const { srcRegex, paramNames, catchAllNames, funcPath, bundleText } of builtPages) {
  const filename = funcPathToFilename(funcPath, 'page');
  const outPath  = path.join(PAGES_DIR_, filename);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, bundleText);

  manifest.push({ srcRegex, paramNames, catchAllNames, handler: path.join('pages', filename), type: 'page' });
}

if (has404) console.log('  built     _404.tsx  →  pages/_404.mjs');
if (has500) console.log('  built     _500.tsx  →  pages/_500.mjs');

// ─── Manifest ─────────────────────────────────────────────────────────────────

// Entries are already sorted most-specific first (both loops sort before
// iterating), so the runtime can match top-to-bottom.
fs.writeFileSync(
  path.join(OUT_DIR, 'manifest.json'),
  JSON.stringify({ routes: manifest }, null, 2),
);

// ─── Static assets ────────────────────────────────────────────────────────────

await buildCombinedBundle(STATIC_DIR);
copyPublicFiles(PUBLIC_DIR, STATIC_DIR);

// ─── Server entry ─────────────────────────────────────────────────────────────
// A thin HTTP server that reads manifest.json at startup and dispatches
// incoming requests to the correct pre-built handler module.

const MIME_MAP_ENTRIES = `
  '.html': 'text/html; charset=utf-8',
  '.htm':  'text/html; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.mjs':  'application/javascript; charset=utf-8',
  '.cjs':  'application/javascript; charset=utf-8',
  '.map':  'application/json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml':  'application/xml; charset=utf-8',
  '.txt':  'text/plain; charset=utf-8',
  '.csv':  'text/csv; charset=utf-8',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif':  'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg':  'image/svg+xml',
  '.ico':  'image/x-icon',
  '.bmp':  'image/bmp',
  '.woff': 'font/woff',
  '.woff2':'font/woff2',
  '.ttf':  'font/ttf',
  '.otf':  'font/otf',
  '.mp4':  'video/mp4',
  '.webm': 'video/webm',
  '.mp3':  'audio/mpeg',
  '.wav':  'audio/wav',
  '.ogg':  'audio/ogg',
  '.pdf':  'application/pdf',
  '.wasm': 'application/wasm',
`.trim();

const serverEntry = `\
import http from 'http';
import path from 'path';
import fs   from 'fs';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const { routes } = JSON.parse(fs.readFileSync(path.join(__dirname, 'manifest.json'), 'utf-8'));
const compiled   = routes.map(r => ({ ...r, regex: new RegExp(r.srcRegex) }));

const STATIC_DIR  = path.join(__dirname, 'static');
const MIME_MAP    = { ${MIME_MAP_ENTRIES} };
const __NUKE_DEV__ = process.env.NODE_ENV !== 'production';

// ── Fallback error page ───────────────────────────────────────────────────────
// Used whenever the project doesn't ship a _404.tsx / _500.tsx page (or that
// page itself fails to render), so an error always shows real HTML explaining
// what happened instead of a bare "Internal Server Error" string.
${FALLBACK_ERROR_PAGE_JS}

// ── Middleware ──────────────────────────────────────────────────────────────
// Load user middleware (compiled from middleware.ts at build time) once at
// startup.  The variable stays null if no middleware was built.
let __middleware__ = null;
{
  const mwPath = path.join(__dirname, 'middleware.mjs');
  if (fs.existsSync(mwPath)) {
    try {
      const mod = await import(pathToFileURL(mwPath).href);
      if (typeof mod.default === 'function') {
        __middleware__ = mod.default;
        console.log('nukejs: middleware loaded');
      } else {
        console.warn('nukejs: middleware.mjs does not export a default function, skipping');
      }
    } catch(e) { console.error('[middleware load error]', e); }
  }
}

const server = http.createServer(async (req, res) => {
  // 0. User middleware — runs before every request (static files included).
  //    May mutate req.url (e.g. locale rewrites) — read it AFTER this runs.
  //    If it ends the response, skip all framework handling.
  if (__middleware__) {
    try {
      await __middleware__(req, res);
      if (res.writableEnded || res.headersSent) return;
    } catch(e) {
      console.error('[middleware error]', e);
      if (!res.headersSent) {
        __nukeSendErrorPage__(res, 500, e instanceof Error ? e.message : String(e), e instanceof Error ? e.stack : undefined, __NUKE_DEV__);
      }
      return;
    }
  }

  const url   = req.url || '/';
  const clean = url.split('?')[0];

  // 1. Static files — app/public/ files are copied into STATIC_DIR last at
  //    build time (after framework bundles), so they take priority over
  //    framework files on name collision.  path.join normalises '..' segments
  //    before the startsWith guard, preventing directory traversal.
  {
    const candidate  = path.join(STATIC_DIR, clean);
    const staticBase = STATIC_DIR.endsWith(path.sep) ? STATIC_DIR : STATIC_DIR + path.sep;
    if (
      candidate.startsWith(staticBase) &&
      candidate !== STATIC_DIR &&
      fs.existsSync(candidate) &&
      fs.statSync(candidate).isFile()
    ) {
      res.setHeader('Content-Type', MIME_MAP[path.extname(candidate)] ?? 'application/octet-stream');
      res.end(fs.readFileSync(candidate));
      return;
    }
  }

  // 2. Client-side error — render the matching error page in place. Always
  //    resolves to real HTML (either the project's _500.mjs or the built-in
  //    fallback), never a bare string, so the client's SPA navigation can
  //    swap it into #app instead of falling back to a full-page reload.
  {
    const qs = new URL(url, 'http://localhost').searchParams;
    if (qs.has('__clientError')) {
      const errMsg   = qs.get('__clientError') || 'Client error';
      const errStack = qs.get('__clientStack') || undefined;
      const e500 = path.join(__dirname, 'pages', '_500.mjs');
      if (fs.existsSync(e500)) {
        try {
          const m500 = await import(pathToFileURL(e500).href);
          const eq = new URLSearchParams();
          eq.set('__errorMessage', errMsg);
          if (errStack) eq.set('__errorStack', errStack);
          req.url = '/_500?' + eq.toString();
          await m500.default(req, res);
          return;
        } catch (e) { console.error('[_500 render error]', e); }
      }
      __nukeSendErrorPage__(res, 500, errMsg, errStack, __NUKE_DEV__);
      return;
    }
  }

  // 3. Route dispatch — API routes appear before page routes in the manifest
  //    (built in build-node.ts), so they are matched first.
  for (const { regex, paramNames, catchAllNames, handler } of compiled) {
    const m = clean.match(regex);
    if (!m) continue;

    const catchAllSet = new Set(catchAllNames);
    const qs = new URLSearchParams(Object.fromEntries(new URL(url, 'http://localhost').searchParams));
    paramNames.forEach((name, i) => {
      const raw = m[i + 1] ?? '';
      if (catchAllSet.has(name)) {
        raw.split('/').filter(Boolean).forEach(seg => qs.append(name, seg));
      } else {
        qs.set(name, raw);
      }
    });
    req.url = clean + (qs.toString() ? '?' + qs.toString() : '');

    try {
      const mod = await import(pathToFileURL(path.join(__dirname, handler)).href);
      await mod.default(req, res);
    } catch (err) {
      console.error('[handler error]', err);
      // Inject error info as query params so _500 page receives them as props.
      const errMsg   = err instanceof Error ? err.message : String(err);
      const errStack = err instanceof Error ? err.stack   : undefined;
      const e500 = path.join(__dirname, 'pages', '_500.mjs');
      if (fs.existsSync(e500)) {
        try {
          const m500 = await import(pathToFileURL(e500).href);
          const errStatus = err?.status ?? err?.statusCode;
          const eq = new URLSearchParams();
          eq.set('__errorMessage', errMsg);
          if (errStack)  eq.set('__errorStack',  errStack);
          if (errStatus) eq.set('__errorStatus', String(errStatus));
          req.url = '/_500?' + eq.toString();
          await m500.default(req, res);
          return;
        } catch (e) { console.error('[_500 render error]', e); }
      }
      // No _500.tsx (or it failed) — always answer with real, informative
      // HTML rather than a bare "Internal Server Error" string.
      __nukeSendErrorPage__(res, 500, errMsg, errStack, __NUKE_DEV__);
    }
    return;
  }

  // 3. 404 — serve _404.mjs if built, otherwise the built-in fallback page.
  const e404 = path.join(__dirname, 'pages', '_404.mjs');
  if (fs.existsSync(e404)) {
    try {
      const m404 = await import(pathToFileURL(e404).href);
      await m404.default(req, res);
      return;
    } catch (err) { console.error('[_404 render error]', err); }
  }
  __nukeSendErrorPage__(res, 404, undefined, undefined, __NUKE_DEV__);
});

const PORT = Number(process.env.PORT ?? 3000);
server.listen(PORT, () => console.log('nukejs built server listening on http://localhost:' + PORT));
`;

fs.writeFileSync(path.join(OUT_DIR, 'index.mjs'), serverEntry);

console.log(`\n✓ Node build complete — ${manifest.length} route(s) → dist/`);
console.log('  run with: node dist/index.mjs');