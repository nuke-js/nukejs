/**
 * worker-assets.ts — Automatic Web Worker Bundling
 *
 * Problem
 * -------
 * Nothing in the framework previously understood Web Workers at all. The only
 * way to get a worker running in a NukeJS app was the "classic" pattern:
 *
 *   const worker = new Worker("/worker.js");
 *
 * That requires the compiled worker script to already exist at a fixed,
 * absolute path under the site root — which means a developer had to build
 * worker.js by hand (or with a side build step) and copy it into app/public/
 * themselves, then keep it in sync forever. It also completely bypasses
 * esbuild: the worker's own imports are never bundled, transpiled, or
 * type-checked, and there's no cache-busting when its contents change.
 *
 * esbuild has no built-in equivalent of Vite's `new URL(url, import.meta.url)`
 * asset handling — given that expression, esbuild treats it as opaque runtime
 * code, not a reference to another file, so it never discovers, bundles, or
 * emits the target. That behaviour has to be implemented by the framework.
 *
 * Solution
 * --------
 * This module provides an esbuild plugin that:
 *
 *   1. Scans every JS/TS file esbuild loads — app source *and* installed
 *      packages alike — for the modern pattern:
 *
 *        new URL("./parser.worker.ts", import.meta.url)
 *
 *      This has to include node_modules: a package frequently ships its own
 *      worker right next to the file that constructs it (e.g. `voiceClient.js`
 *      sitting beside `workers/stt-worker.js`) and references it with the
 *      exact same relative-path convention app code would use. Skipping
 *      node_modules would leave every such package's worker unresolved.
 *
 *      — the target can also live inside an installed package while being
 *      referenced from your own app code via a bare specifier:
 *
 *        new URL("monaco-editor/esm/vs/language/json/json.worker.js", import.meta.url)
 *
 *   2. Resolves the string literal: a relative path is resolved against the
 *      file that contains it (extension-guessing included, so both
 *      `./worker` and the compiled-looking `./worker.js` resolve to an
 *      on-disk `worker.ts`); a bare specifier is resolved through Node's own
 *      module resolution (via `createRequire`), so package.json `exports`/
 *      `main` and any nested subpath are honoured exactly the way a real
 *      `import` of that specifier would be.
 *   3. Bundles that file as its own standalone ESM entry point (browser
 *      platform, own dependency graph — a worker cannot share the main
 *      thread's module instances) with a content hash in the filename.
 *   4. Rewrites the matched expression in-place to point at the emitted,
 *      hashed public URL, e.g.:
 *
 *        new URL("/__worker/parser.worker-4f8a1c2e.js", import.meta.url)
 *
 * The rewritten expression is still a real `new URL(...)` call, so it keeps
 * working exactly the way `new Worker(new URL(...), { type: "module" })`
 * expects — the only thing that changed is which file it points at.
 *
 * A single WorkerAssetRegistry is shared across one esbuild pass (one dev
 * split-build, or one production `bundleClientComponents` call) so a worker
 * imported from several components — or the same package worker imported by
 * several components — is only ever compiled once.
 *
 * User overrides (e.g. `options.workerUrls?.parser`) are untouched by design:
 * this plugin only ever rewrites literal `new URL("<path-or-specifier>", import.meta.url)`
 * expressions where the literal isn't a URL (no `http:`, `data:`, etc. scheme)
 * and isn't a site-root-absolute path (`/...`). A plain string coming from
 * user config never matches that shape, so existing "bring your own URL" code
 * keeps working unmodified — see the `resolve()` doc comment below for the
 * precise fallback rule.
 *
 * Limitation: esbuild's `bundle: true` still fully bundles a package's own
 * dependency graph as usual — nothing here changes that. What's out of
 * reach is a worker a package never spells out as a specifier anywhere (no
 * relative path, no subpath export) — e.g. one it locates via some entirely
 * dynamic, runtime-only scheme. That's not something a static, build-time
 * plugin can resolve for any bundler, not just this one.
 */

import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { build, type Plugin } from 'esbuild';
import { log } from './logger';

// ─── Constants ──────────────────────────────────────────────────────────────

/**
 * Public URL prefix every bundled worker/asset is served under, in both dev
 * (served dynamically, see serveWorkerAsset in bundler.ts) and production
 * (a real file written under `<staticDir>/__worker/`, served like any other
 * static asset). Keeping the prefix identical in both modes means app code
 * never needs to know which mode it's running in.
 */
export const WORKER_URL_PREFIX = '/__worker/';

/**
 * Matches `new URL("<anything>", import.meta.url)`.
 *
 * Deliberately broad at the regex level — it also matches bare package
 * specifiers and absolute/URL literals that resolve() below will reject.
 * Dynamic expressions (`new URL(someVariable, import.meta.url)`) never
 * match at all, since esbuild's static analysis can't know what a variable
 * will evaluate to at runtime; those are left completely alone.
 */
const NEW_URL_RE = /new\s+URL\s*\(\s*(['"`])([^'"`]+)\1\s*,\s*import\.meta\.url\s*\)/g;

const RESOLVABLE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs'];

/** Matches a URL scheme prefix, e.g. "http:", "data:", "blob:". */
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/**
 * True for specifiers this plugin should even attempt to resolve: relative
 * paths (`./x`, `../x`) and bare package specifiers (`some-pkg/worker.js`).
 * False for anything that already looks like a real, usable URL on its own
 * — a site-root-absolute path (`/worker.js`, already unambiguous) or a
 * literal with a URL scheme (`https://...`, `data:...`) — since rewriting
 * those would change already-correct, deliberate app code.
 */
function isCandidateSpecifier(spec: string): boolean {
  if (spec.startsWith('/')) return false;
  if (URL_SCHEME_RE.test(spec)) return false;
  return true;
}

// ─── Registry ─────────────────────────────────────────────────────────────────

export interface WorkerBuildResult {
  /** Absolute path to the worker source file on disk. */
  sourcePath: string;
  /** Absolute path to the bundled, hashed output file esbuild wrote. */
  outputPath: string;
  /** Public URL the browser should request, e.g. '/__worker/foo-4f8a1c2e.js'. */
  publicUrl: string;
}

export interface WorkerRegistryOptions {
  /** Directory the bundled worker file(s) are written to. */
  outDir: string;
  /** Minify worker output. Production: true. Dev: false (readable, faster). */
  minify: boolean;
}

/**
 * Discovers, bundles, and caches worker (or any local `new URL(x,
 * import.meta.url)`) entry points referenced from application source.
 *
 * Create one instance per esbuild pass and pass it to createWorkerUrlPlugin.
 * Reusing the same instance across a whole run means a worker referenced
 * from N components is only ever bundled once.
 */
export class WorkerAssetRegistry {
  private built = new Map<string, WorkerBuildResult>();
  private pending = new Map<string, Promise<WorkerBuildResult>>();

  constructor(private readonly opts: WorkerRegistryOptions) {}

  /** Number of distinct worker assets bundled so far in this registry. */
  get size(): number {
    return this.built.size;
  }

  /**
   * Resolves `rawSpecifier` (e.g. './parser.worker.ts', or a bare package
   * specifier like 'monaco-editor/esm/.../json.worker.js') against the file
   * that referenced it, bundling it on first use, and returns the public URL
   * to substitute into the rewritten `new URL(...)` call.
   *
   * Returns null when the specifier isn't a candidate at all (see
   * isCandidateSpecifier) or doesn't resolve to a real file on disk. The
   * caller leaves the original expression untouched in that case — this is
   * the mechanism that keeps non-local / dynamic `new URL(..., import.meta.url)`
   * usages (including anything not meant to be a worker) working exactly as
   * before.
   */
  async resolve(rawSpecifier: string, importerPath: string): Promise<string | null> {
    if (!isCandidateSpecifier(rawSpecifier)) return null;

    const absPath = resolveWorkerSpecifier(importerPath, rawSpecifier);
    if (!absPath) return null;

    const cached = this.built.get(absPath);
    if (cached) return cached.publicUrl;

    let inflight = this.pending.get(absPath);
    if (!inflight) {
      inflight = this.buildOne(absPath);
      this.pending.set(absPath, inflight);
    }

    try {
      const result = await inflight;
      return result.publicUrl;
    } finally {
      this.pending.delete(absPath);
    }
  }

  private async buildOne(absPath: string): Promise<WorkerBuildResult> {
    fs.mkdirSync(this.opts.outDir, { recursive: true });

    log.verbose(`[worker-assets] bundling ${path.relative(process.cwd(), absPath)}`);

    // Each worker is bundled as its own entry point with its own dependency
    // graph. Workers run on a separate thread with no access to the page's
    // module instances (React included), so nothing is marked `external`
    // here the way the main client-component build externalises React.
    const result = await build({
      entryPoints: [absPath],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2020',
      jsx: 'automatic',
      minify: this.opts.minify,
      write: true,
      outdir: this.opts.outDir,
      // esbuild computes [hash] from the output contents, so the filename
      // — and therefore the emitted URL — changes automatically whenever the
      // worker's own source (or anything it imports) changes. That's the
      // "hashing/versioning" the rest of the framework's asset pipeline
      // already relies on (see chunkNames in bundler.ts / build-common.ts).
      entryNames: '[name]-[hash]',
      metafile: true,
      define: { 'process.env.NODE_ENV': this.opts.minify ? '"production"' : '"development"' },
      conditions: ['module', 'browser', 'import'],
    });

    const outputEntry = Object.entries(result.metafile!.outputs).find(([, o]) => o.entryPoint);
    if (!outputEntry) {
      throw new Error(`[worker-assets] esbuild produced no output for ${absPath}`);
    }

    const outputPath = path.resolve(outputEntry[0]);
    const publicUrl = WORKER_URL_PREFIX + path.basename(outputPath);

    const info: WorkerBuildResult = { sourcePath: absPath, outputPath, publicUrl };
    this.built.set(absPath, info);
    log.verbose(`[worker-assets] ${path.relative(process.cwd(), absPath)} -> ${publicUrl}`);
    return info;
  }
}

/**
 * Resolves a worker specifier to an absolute file path on disk.
 *
 *  - Relative (`./x`, `../x`): resolved against the importing file's own
 *    directory, trying the literal path first and then every supported
 *    extension. This covers both `new URL('./worker', import.meta.url)` and
 *    the common TS-ESM habit of writing the compiled `.js` extension in
 *    source even though the file on disk is `.ts`.
 *  - Bare (`some-pkg/worker.js`): resolved through Node's own `require.resolve`
 *    algorithm, rooted at the importing file, so package.json `exports`/
 *    `main` maps and nested subpaths resolve exactly the way an `import` of
 *    that specifier would — including when the worker lives inside an
 *    installed package rather than the project itself.
 */
function resolveWorkerSpecifier(importerPath: string, rawSpecifier: string): string | null {
  if (rawSpecifier.startsWith('./') || rawSpecifier.startsWith('../')) {
    return resolveRelativeWorkerFile(path.dirname(importerPath), rawSpecifier);
  }
  return resolvePackageWorkerFile(importerPath, rawSpecifier);
}

function resolveRelativeWorkerFile(importerDir: string, rawSpecifier: string): string | null {
  const ext = path.extname(rawSpecifier);
  const withoutExt = ext ? rawSpecifier.slice(0, -ext.length) : rawSpecifier;

  const candidates = [rawSpecifier, ...RESOLVABLE_EXTENSIONS.map(e => withoutExt + e)];
  const tried = new Set<string>();

  for (const candidate of candidates) {
    if (tried.has(candidate)) continue;
    tried.add(candidate);
    const abs = path.resolve(importerDir, candidate);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return abs;
  }
  return null;
}

/**
 * Resolves a bare package specifier (e.g. 'some-pkg/dist/worker.js') via
 * Node's module resolution, rooted at the importing file so the correct
 * installed copy is found in monorepos / nested node_modules alike.
 *
 * Returns null on any resolution failure — an unresolvable bare specifier is
 * exactly as likely to be a typo as it is to be an unrelated, non-file use
 * of `new URL(x, import.meta.url)`, so it's left untouched rather than
 * throwing and breaking the build.
 */
function resolvePackageWorkerFile(importerPath: string, rawSpecifier: string): string | null {
  try {
    const resolve = createRequire(importerPath).resolve;
    const resolved = resolve(rawSpecifier);
    return fs.existsSync(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

// ─── esbuild plugin ─────────────────────────────────────────────────────────

/**
 * Creates an esbuild plugin that rewrites `new URL(..., import.meta.url)`
 * expressions to bundled, hashed asset URLs, building each target on first
 * encounter via `registry`.
 *
 * Deliberately NOT restricted to project source: a package can ship its own
 * worker right next to the file that constructs it (e.g. `voiceClient.js`
 * sitting beside `workers/stt-worker.js` inside node_modules) and reference
 * it with exactly the same relative-path convention as app code. If this
 * plugin only scanned project source, every such package's `new
 * URL('./workers/x.js', import.meta.url)` would sail through untouched,
 * survive bundling unresolved, and 404 at runtime once the code is merged
 * into the app's own bundle (its `import.meta.url` no longer points anywhere
 * near the original package directory). Scanning node_modules too is what
 * makes "the worker lives inside an installed package" actually work, not
 * just "the worker is one specifier lookup away from an installed package"
 * (see resolvePackageWorkerFile above for that second, narrower case).
 *
 * This stays safe because resolve() below only ever rewrites an expression
 * whose literal resolves to a real file on disk — a dependency's unrelated
 * use of `new URL(x, import.meta.url)` for something that isn't a static
 * asset (rare, but possible) simply won't resolve and is left untouched.
 */
export function createWorkerUrlPlugin(registry: WorkerAssetRegistry): Plugin {
  return {
    name: 'nukejs-worker-url',
    setup(pluginBuild) {
      pluginBuild.onLoad({ filter: /\.[jt]sx?$/ }, async args => {
        const source = await fs.promises.readFile(args.path, 'utf8');
        // Cheap bail-out: skip the regex scan entirely for the vast majority
        // of files that never reference import.meta.url at all.
        if (!source.includes('import.meta.url')) return null;

        const matches = [...source.matchAll(NEW_URL_RE)];
        if (matches.length === 0) return null;

        let contents = source;
        // Walk matches back-to-front so earlier match indices stay valid as
        // later-in-the-file matches are replaced first.
        for (let i = matches.length - 1; i >= 0; i--) {
          const match = matches[i];
          const [full, , rawSpecifier] = match;
          const publicUrl = await registry.resolve(rawSpecifier, args.path);
          if (!publicUrl) continue; // not a local file — leave the original expression as-is

          const start = match.index!;
          const end = start + full.length;
          const replacement = `new URL(${JSON.stringify(publicUrl)}, import.meta.url)`;
          contents = contents.slice(0, start) + replacement + contents.slice(end);
        }

        if (contents === source) return null;

        const ext = path.extname(args.path).slice(1);
        const loader: 'ts' | 'tsx' | 'js' | 'jsx' =
          ext === 'ts' || ext === 'tsx' || ext === 'jsx' ? ext : 'js'; // 'mjs' (and anything else) -> 'js'

        return { contents, loader, resolveDir: path.dirname(args.path) };
      });
    },
  };
}