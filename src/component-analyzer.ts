/**
 * component-analyzer.ts — Static Import Analyzer & Client Component Registry
 *
 * This module solves a core problem in NukeJS's partial hydration model:
 * the server needs to know *at render time* which components in a page's
 * import tree are "use client" boundaries so it can:
 *
 *   1. Emit <span data-hydrate-id="…"> markers instead of rendering them.
 *   2. Inject the matching bundle URLs into the page's runtime data blob.
 *   3. Serialize the props passed to those components so the browser can
 *      reconstruct them after loading the bundle.
 *
 * How it works:
 *   - analyzeComponent()          checks whether a file starts with "use client"
 *                                  and assigns a stable content-hash ID if it does.
 *   - extractImports()            parses `import … from '…'` statements with a
 *                                  regex and resolves relative/absolute paths.
 *   - findClientComponentsInTree() recursively walks the import graph, stopping
 *                                  at client boundaries (they own their subtree).
 *
 * Results are memoised in `componentCache` (process-lifetime) so repeated SSR
 * renders don't re-read and re-hash files they've already seen.
 *
 * ID scheme:
 *   The ID for a client component is `cc_` + the first 8 hex chars of the MD5
 *   hash of its path relative to pagesDir.  This is stable across restarts and
 *   matches what the browser will request from /__client-component/<id>.js.
 */

import path from 'path';
import fs   from 'fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'url';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ComponentInfo {
  filePath:           string;
  /** True when the file's first non-comment line is "use client". */
  isClientComponent:  boolean;
  /** Stable hash-based ID, present only for client components. */
  clientComponentId?: string;
  /**
   * The name of the default-exported component function.
   * Handles both source format (`export default Link`) and esbuild's compiled
   * format (`var Link_default = Link; export { Link_default as default }`).
   */
  exportedName?:      string;
}

// ─── In-process cache ─────────────────────────────────────────────────────────

// Memoises analyze results for the lifetime of the dev server process.
// In production builds the analysis runs once per build, so no cache is needed.
const componentCache = new Map<string, ComponentInfo>();

// ─── tsconfig path-alias resolution ───────────────────────────────────────────

interface TsconfigPathsConfig {
  baseUrl: string;
  entries: { prefix: string; suffix: string; targets: string[] }[];
}

// Memoises the parsed tsconfig.json paths config per working directory (not
// just once for the process) — keyed by cwd rather than a single value so
// that test suites and programmatic/multi-project usage that change
// process.cwd() don't see a stale config from an earlier directory. A `null`
// entry means "no usable tsconfig found for this cwd".
const tsconfigPathsCache = new Map<string, TsconfigPathsConfig | null>();

/**
 * Loads `compilerOptions.baseUrl`/`paths` from the consuming project's
 * `tsconfig.json` (resolved from `process.cwd()`), so that import specifiers
 * using path aliases (e.g. `@/components/Button`) can be resolved the same
 * way TypeScript and bundlers resolve them.
 *
 * Strips `//` and `/* *\/` comments before parsing since tsconfig.json
 * commonly uses JSONC. Returns `null` (and caches that) when no tsconfig.json
 * exists or it can't be parsed, so callers silently fall back to
 * relative-only resolution.
 */
function loadTsconfigPaths(): TsconfigPathsConfig | null {
  const cwd = process.cwd();
  if (tsconfigPathsCache.has(cwd)) return tsconfigPathsCache.get(cwd)!;

  let result: TsconfigPathsConfig | null;
  try {
    const tsconfigPath = path.resolve(cwd, 'tsconfig.json');
    const raw = fs
      .readFileSync(tsconfigPath, 'utf-8')
      .replace(/\/\*[\s\S]*?\*\//g, '')   // strip /* block comments */
      .replace(/(^|[^:])\/\/.*$/gm, '$1'); // strip // line comments (not inside URLs like https://)
    const json = JSON.parse(raw);
    const compilerOptions = json.compilerOptions || {};
    const baseUrl: string = compilerOptions.baseUrl || '.';
    const paths: Record<string, string[]> = compilerOptions.paths || {};

    const entries = Object.entries(paths).map(([pattern, targets]) => {
      const star = pattern.indexOf('*');
      return {
        prefix: star === -1 ? pattern : pattern.slice(0, star),
        suffix: star === -1 ? '' : pattern.slice(star + 1),
        targets,
      };
    });

    result = { baseUrl, entries };
  } catch {
    result = null;
  }

  tsconfigPathsCache.set(cwd, result);
  return result;
}

/**
 * Resolves an import specifier against the project's tsconfig `paths`
 * mapping (e.g. `"@/*": ["./*"]`), returning an absolute path when the
 * specifier matches an alias pattern, or `null` when it doesn't (npm
 * package, unmapped specifier, or no tsconfig paths configured).
 *
 * Only single-wildcard patterns are supported (`"@/*"`, `"~utils"`), which
 * covers the standard `paths` conventions used by TypeScript/bundler configs.
 */
function resolveAliasSpec(spec: string): string | null {
  const cfg = loadTsconfigPaths();
  if (!cfg) return null;

  for (const { prefix, suffix, targets } of cfg.entries) {
    if (
      spec.startsWith(prefix) &&
      spec.endsWith(suffix) &&
      spec.length >= prefix.length + suffix.length
    ) {
      const middle = spec.slice(prefix.length, spec.length - suffix.length);
      for (const target of targets) {
        const star = target.indexOf('*');
        const mapped = star === -1 ? target : target.slice(0, star) + middle + target.slice(star + 1);
        return path.resolve(process.cwd(), cfg.baseUrl, mapped);
      }
    }
  }

  return null;
}

// ─── Client boundary detection ────────────────────────────────────────────────

/**
 * Returns true when a file begins with a `"use client"` or `'use client'`
 * directive (ignoring blank lines and line/block comment prefixes).
 *
 * Only the first five lines are checked — the directive must appear before
 * any executable code.
 */
function isClientComponent(filePath: string): boolean {
  const content = fs.readFileSync(filePath, 'utf-8');
  for (const line of content.split('\n').slice(0, 5)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*')) continue;
    if (/^["']use client["'];?$/.test(trimmed)) return true;
    break; // First substantive line is not "use client"
  }
  return false;
}

/**
 * Generates a deterministic, short ID for a client component.
 * The path is made relative to pagesDir before hashing so the ID is
 * portable across machines (absolute paths differ per developer).
 */
function getClientComponentId(filePath: string, pagesDir: string): string {
  return 'cc_' + createHash('md5')
    .update(path.relative(pagesDir, filePath))
    .digest('hex')
    .substring(0, 8);
}

// ─── Default export name extraction ──────────────────────────────────────────

/**
 * Extracts the name of the default-exported function from a component file.
 *
 * Handles three formats:
 *   1. Source:   `export default function Link(…)` or `export default Link`
 *   2. esbuild:  `var Link_default = Link;`  (compiled arrow-function component)
 *   3. Re-export: `export { Link as default }`
 */
function getExportedDefaultName(filePath: string): string | undefined {
  const content = fs.readFileSync(filePath, 'utf-8');

  // Format 1 – source files: `export default function Foo` or `export default Foo`
  let m = content.match(/export\s+default\s+(?:function\s+)?(\w+)/);
  if (m?.[1]) return m[1];

  // Format 2 – esbuild compiled arrow components: `var Foo_default = Foo`
  // esbuild renames the variable to `<name>_default` and keeps the original name.
  m = content.match(/var\s+\w+_default\s*=\s*(\w+)/);
  if (m?.[1]) return m[1];

  // Format 3 – explicit re-export: `export { Foo as default }`
  m = content.match(/export\s*\{[^}]*\b(\w+)\s+as\s+default\b[^}]*\}/);
  if (m?.[1] && !m[1].endsWith('_default')) return m[1];

  return undefined;
}

// ─── Analysis ─────────────────────────────────────────────────────────────────

/**
 * Analyses a component file and returns cached results on subsequent calls.
 *
 * @param filePath  Absolute path to the source file.
 * @param pagesDir  Absolute path to the pages root (used for ID generation).
 */
export function analyzeComponent(filePath: string, pagesDir: string): ComponentInfo {
  if (componentCache.has(filePath)) return componentCache.get(filePath)!;

  const isClient = isClientComponent(filePath);
  const info: ComponentInfo = {
    filePath,
    isClientComponent:  isClient,
    clientComponentId: isClient ? getClientComponentId(filePath, pagesDir) : undefined,
    exportedName:      isClient ? getExportedDefaultName(filePath) : undefined,
  };

  componentCache.set(filePath, info);
  return info;
}

// ─── Import extraction ────────────────────────────────────────────────────────

/**
 * Parses `import … from '…'` and `export … from '…'` statements in a file
 * and returns a list of resolved absolute paths for all *local* imports.
 *
 * Non-local specifiers (npm packages) are skipped, except `nukejs` itself —
 * which is resolved to our own index file so built-in "use client" components
 * like `<Link>` are included in the client component discovery walk — and
 * specifiers matching the consuming project's tsconfig `paths` aliases (e.g.
 * `@/components/Button`), which are resolved via resolveAliasSpec() so the
 * walk can follow projects that use path aliases instead of relative imports.
 *
 * Extensions are tried in priority order if the specifier has none.
 */
function extractImports(filePath: string): string[] {
  const content = fs.readFileSync(filePath, 'utf-8');
  const dir     = path.dirname(filePath);
  const imports: string[] = [];

  const importRegex =
    /(?:import|export)\s+(?:(?:\{[^}]*\}|\*\s+as\s+\w+|\w+)\s+from\s+)?['"]([^'"]+)['"]/g;
  let match: RegExpExecArray | null;

  while ((match = importRegex.exec(content)) !== null) {
    const spec = match[1];

    // Special case: resolve the 'nukejs' package to our own source so
    // built-in "use client" exports (Link, useRouter, etc.) are discovered.
    if (spec === 'nukejs') {
      const selfDir = path.dirname(fileURLToPath(import.meta.url));
      for (const candidate of [
        path.join(selfDir, 'index.ts'),
        path.join(selfDir, 'index.js'),
      ]) {
        if (fs.existsSync(candidate)) { imports.push(candidate); break; }
      }
      continue;
    }

    // Resolve tsconfig path aliases (e.g. `@/components/Button`) up front —
    // these don't start with '.' or '/' but are still local to the project.
    const aliasResolved = resolveAliasSpec(spec);

    // Skip npm packages and other non-local, non-aliased specifiers.
    if (!spec.startsWith('.') && !spec.startsWith('/') && !aliasResolved) continue;

    // Resolve to an absolute path, trying extensions if needed.
    let resolved = aliasResolved ?? path.resolve(dir, spec);
    const EXTS = ['.tsx', '.ts', '.jsx', '.js'] as const;
    const isFile = (p: string) => fs.existsSync(p) && fs.statSync(p).isFile();

    if (!isFile(resolved)) {
      let found = false;

      // 1. Try appending an extension  (./Button → ./Button.tsx)
      for (const ext of EXTS) {
        if (isFile(resolved + ext)) { resolved += ext; found = true; break; }
      }

      // 2. Try an index file inside the directory  (./components → ./components/index.tsx)
      if (!found && fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        for (const ext of EXTS) {
          const candidate = path.join(resolved, `index${ext}`);
          if (isFile(candidate)) { resolved = candidate; found = true; break; }
        }
      }

      if (!found) continue; // Unresolvable — skip silently
    }

    imports.push(resolved);
  }

  return imports;
}

// ─── Tree walk ────────────────────────────────────────────────────────────────

/**
 * Recursively walks the import graph from `filePath`, collecting every
 * "use client" file encountered.
 *
 * The walk stops at client boundaries: a "use client" file is recorded and
 * its own imports are NOT walked (the client runtime handles their subtree).
 *
 * The `visited` set prevents infinite loops from circular imports.
 *
 * @returns  Map<id, absoluteFilePath> for every client component reachable
 *           from `filePath` (including `filePath` itself if it's a client).
 */
export function findClientComponentsInTree(
  filePath:  string,
  pagesDir:  string,
  visited  = new Set<string>(),
): Map<string, string> {
  const found = new Map<string, string>();
  if (visited.has(filePath)) return found;
  visited.add(filePath);

  const info = analyzeComponent(filePath, pagesDir);

  if (info.isClientComponent && info.clientComponentId) {
    found.set(info.clientComponentId, filePath);
    return found; // Stop — client boundary owns its subtree
  }

  for (const importPath of extractImports(filePath)) {
    for (const [id, p] of findClientComponentsInTree(importPath, pagesDir, visited)) {
      found.set(id, p);
    }
  }

  return found;
}

// ─── Cache access ─────────────────────────────────────────────────────────────

/**
 * Looks up the absolute file path for a client component by its ID.
 * Returns undefined when the ID is not in the cache.
 */
export function getComponentById(id: string): string | undefined {
  for (const [filePath, info] of componentCache) {
    if (info.clientComponentId === id) return filePath;
  }
  return undefined;
}

/** Returns the live component cache (used by bundler.ts for ID→path lookup). */
export function getComponentCache(): Map<string, ComponentInfo> {
  return componentCache;
}

/**
 * Removes a single file's analysis entry from the cache.
 * Call this whenever a source file changes in dev mode so the next render
 * re-analyses the file (picks up added/removed "use client" directives and
 * changed import graphs).
 */
export function invalidateComponentCache(filePath: string): void {
  componentCache.delete(filePath);
}