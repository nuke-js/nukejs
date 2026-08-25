import {
  runWithHtmlStore,
  getHtmlStore,
  resolveTitle,
} from '../src/html-store';

describe('resolveTitle', () => {
  it('returns the fallback when there are no operations', () => {
    expect(resolveTitle([], 'Default')).toBe('Default');
    expect(resolveTitle([])).toBe('');
  });

  it('uses a literal string value directly', () => {
    expect(resolveTitle(['About'])).toBe('About');
  });

  it('resolves ops in reverse so the page title wins and layouts wrap outward', () => {
    const ops = [
      (p: string) => `${p} | Acme`, // layout pushed first
      'About',                      // page pushed last
    ];
    expect(resolveTitle(ops)).toBe('About | Acme');
  });

  it('chains multiple layout template functions', () => {
    const ops = [
      (p: string) => `(${p})`,
      (p: string) => `[${p}]`,
      'Home',
    ];
    expect(resolveTitle(ops)).toBe('([Home])');
  });
});

describe('runWithHtmlStore', () => {
  it('exposes a fresh, empty store inside the callback', async () => {
    await runWithHtmlStore(async () => {
      const store = getHtmlStore();
      expect(store).toBeDefined();
      expect(store!.titleOps).toEqual([]);
      expect(store!.meta).toEqual([]);
    });
  });

  it('collects writes made during the run and returns them', async () => {
    const result = await runWithHtmlStore(async () => {
      const store = getHtmlStore()!;
      store.titleOps.push('Page');
      store.meta.push({ name: 'description', content: 'x' });
    });
    expect(result.titleOps).toEqual(['Page']);
    expect(result.meta).toHaveLength(1);
  });

  it('clears the global store after completion so no leakage occurs', async () => {
    await runWithHtmlStore(async () => {
      getHtmlStore()!.script.push({ src: '/a.js' });
    });
    expect(getHtmlStore()).toBeUndefined();
  });

  it('clears the store even when the callback throws', async () => {
    await expect(
      runWithHtmlStore(async () => {
        getHtmlStore()!.link.push({ rel: 'icon', href: '/favicon.ico' });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(getHtmlStore()).toBeUndefined();
  });
});
