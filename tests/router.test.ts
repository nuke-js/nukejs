import fs from 'fs';
import os from 'os';
import path from 'path';
import {
    findAllRoutes,
    matchDynamicRoute,
    getRouteSpecificity,
    matchRoute,
    findLayoutsForRoute,
} from '../src/router';

// ─── matchDynamicRoute() ────────────────────────────────────────────────────

describe('matchDynamicRoute()', () => {
    it('matches a static route with no dynamic segments', () => {
        expect(matchDynamicRoute(['about'], 'about')).toEqual({ params: {} });
    });

    it('returns null when a static segment does not match', () => {
        expect(matchDynamicRoute(['contact'], 'about')).toBeNull();
    });

    it('treats a trailing "index" segment as matching the parent directory URL', () => {
        expect(matchDynamicRoute(['users'], path.join('users', 'index'))).toEqual({ params: {} });
    });

    it('captures a single dynamic segment as a string', () => {
        expect(matchDynamicRoute(['users', '42'], path.join('users', '[id]'))).toEqual({
            params: { id: '42' },
        });
    });

    it('fails a single dynamic segment when the URL is missing that segment', () => {
        expect(matchDynamicRoute(['users'], path.join('users', '[id]'))).toBeNull();
    });

    it('captures a required catch-all as a string array', () => {
        expect(matchDynamicRoute(['a', 'b', 'c'], '[...path]')).toEqual({
            params: { path: ['a', 'b', 'c'] },
        });
    });

    it('rejects a required catch-all with zero remaining segments', () => {
        expect(matchDynamicRoute([], '[...path]')).toBeNull();
    });

    it('captures an optional single segment when present', () => {
        expect(matchDynamicRoute(['42'], '[[id]]')).toEqual({
            params: { id: '42' },
        });
    });

    it('captures an optional single segment as empty string when absent', () => {
        expect(matchDynamicRoute([], '[[id]]')).toEqual({
            params: { id: '' },
        });
    });

    it('captures an optional catch-all as an array when present', () => {
        expect(matchDynamicRoute(['a', 'b'], '[[...path]]')).toEqual({
            params: { path: ['a', 'b'] },
        });
    });

    it('captures an optional catch-all as an empty array when absent', () => {
        expect(matchDynamicRoute([], '[[...path]]')).toEqual({
            params: { path: [] },
        });
    });

    it('rejects a match when extra URL segments remain unconsumed', () => {
        expect(matchDynamicRoute(['users', '42', 'extra'], path.join('users', '[id]'))).toBeNull();
    });

    it('matches mixed static and dynamic segments in order', () => {
        expect(matchDynamicRoute(['blog', 'hello-world'], path.join('blog', '[slug]'))).toEqual({
            params: { slug: 'hello-world' },
        });
    });
});

// ─── getRouteSpecificity() ──────────────────────────────────────────────────

describe('getRouteSpecificity()', () => {
    it('scores a static segment as 5', () => {
        expect(getRouteSpecificity('about')).toBe(5);
    });

    it('scores a required dynamic segment as 4', () => {
        expect(getRouteSpecificity('[id]')).toBe(4);
    });

    it('scores an optional single segment as 3', () => {
        expect(getRouteSpecificity('[[id]]')).toBe(3);
    });

    it('scores a required catch-all as 2', () => {
        expect(getRouteSpecificity('[...slug]')).toBe(2);
    });

    it('scores an optional catch-all as 1', () => {
        expect(getRouteSpecificity('[[...path]]')).toBe(1);
    });

    it('sums scores across multiple segments', () => {
        // static(5) + dynamic(4) = 9
        expect(getRouteSpecificity(path.join('users', '[id]'))).toBe(9);
    });

    it('ranks routes so static beats dynamic beats optional beats catch-all', () => {
        const routes = [
            '[[...optionalCatchAll]]',
            '[...catchAll]',
            '[[optionalSingle]]',
            '[dynamic]',
            'static',
        ];
        const sorted = [...routes].sort(
            (a, b) => getRouteSpecificity(b) - getRouteSpecificity(a),
        );
        expect(sorted).toEqual([
            'static',
            '[dynamic]',
            '[[optionalSingle]]',
            '[...catchAll]',
            '[[...optionalCatchAll]]',
        ]);
    });
});

// ─── findAllRoutes() / matchRoute() / findLayoutsForRoute() ────────────────

describe('findAllRoutes(), matchRoute() and findLayoutsForRoute()', () => {
    let dir: string;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nukejs-router-'));
        const write = (rel: string) => {
            const full = path.join(dir, rel);
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, '// route stub');
        };
        write('layout.tsx');
        write('index.tsx');
        write('about.tsx');
        write('users/index.tsx');
        write('users/[id].tsx');
        write('users/profile.tsx');
        write('blog/layout.tsx');
        write('blog/[slug].tsx');
        write('docs/[...path].tsx');
    });

    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('excludes layout.tsx files from the discovered route list', () => {
        const routes = findAllRoutes(dir);
        expect(routes).not.toContain('layout');
        expect(routes).not.toContain(path.join('blog', 'layout'));
    });

    it('returns an empty list for a directory that does not exist', () => {
        expect(findAllRoutes(path.join(dir, 'does-not-exist'))).toEqual([]);
    });

    it('resolves the root URL to index.tsx', () => {
        const match = matchRoute('/', dir);
        expect(match?.filePath).toBe(path.join(dir, 'index.tsx'));
        expect(match?.params).toEqual({});
    });

    it('resolves a static route by exact file match', () => {
        const match = matchRoute('/about', dir);
        expect(match?.filePath).toBe(path.join(dir, 'about.tsx'));
    });

    it('never resolves a URL directly to a layout.tsx file', () => {
        // There is no top-level "layout" URL segment matching a page route,
        // so this must fall through to null rather than the layout file.
        expect(matchRoute('/layout', dir)).toBeNull();
    });

    it('prefers a more specific static route over a dynamic sibling', () => {
        const match = matchRoute('/users/profile', dir);
        expect(match?.filePath).toBe(path.join(dir, 'users', 'profile.tsx'));
    });

    it('falls back to a dynamic route when no static file matches', () => {
        const match = matchRoute('/users/42', dir);
        expect(match?.filePath).toBe(path.join(dir, 'users', '[id].tsx'));
        expect(match?.params).toEqual({ id: '42' });
    });

    it('matches a catch-all route and captures all remaining segments', () => {
        const match = matchRoute('/docs/a/b/c', dir);
        expect(match?.filePath).toBe(path.join(dir, 'docs', '[...path].tsx'));
        expect(match?.params).toEqual({ path: ['a', 'b', 'c'] });
    });

    it('normalises a trailing slash before matching', () => {
        const match = matchRoute('/about/', dir);
        expect(match?.filePath).toBe(path.join(dir, 'about.tsx'));
    });

    it('rejects URL segments containing ".." as a path traversal attempt', () => {
        expect(matchRoute('/../secrets', dir)).toBeNull();
    });

    it('returns null when nothing matches', () => {
        expect(matchRoute('/nope/not/a/route', dir)).toBeNull();
    });

    it('collects layouts outermost-first for a nested route', () => {
        const routeFile = path.join(dir, 'blog', '[slug].tsx');
        const layouts = findLayoutsForRoute(routeFile, dir);
        expect(layouts).toEqual([
            path.join(dir, 'layout.tsx'),
            path.join(dir, 'blog', 'layout.tsx'),
        ]);
    });

    it('returns only the root layout for a top-level route', () => {
        const routeFile = path.join(dir, 'about.tsx');
        expect(findLayoutsForRoute(routeFile, dir)).toEqual([path.join(dir, 'layout.tsx')]);
    });

    it('returns an empty array when no layouts exist', () => {
        const bareDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nukejs-router-bare-'));
        try {
            fs.writeFileSync(path.join(bareDir, 'about.tsx'), '// stub');
            expect(findLayoutsForRoute(path.join(bareDir, 'about.tsx'), bareDir)).toEqual([]);
        } finally {
            fs.rmSync(bareDir, { recursive: true, force: true });
        }
    });
});