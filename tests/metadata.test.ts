import {
  mergeMetadata,
  renderScriptTag,
  renderStyleTag,
} from '../src/metadata';

describe('mergeMetadata', () => {
  it('returns empty defaults for an empty input', () => {
    expect(mergeMetadata([])).toEqual({ title: '', scripts: [], styles: [] });
  });

  it('assigns the last non-empty title (page overrides layout)', () => {
    const merged = mergeMetadata([
      { title: 'Layout' },
      { title: 'Page' },
    ]);
    expect(merged.title).toBe('Page');
  });

  it('concatenates scripts and styles in render order', () => {
    const merged = mergeMetadata([
      { scripts: [{ src: '/a.js' }], styles: [{ content: '.a{}' }] },
      { scripts: [{ src: '/b.js' }], styles: [{ href: '/b.css' }] },
    ]);
    expect(merged.scripts).toHaveLength(2);
    expect(merged.scripts[0]).toEqual({ src: '/a.js' });
    expect(merged.styles).toHaveLength(2);
  });

  it('ignores empty entries', () => {
    const merged = mergeMetadata([
      { title: '', scripts: [], styles: [] },
      { title: 'Only' },
    ]);
    expect(merged.title).toBe('Only');
    expect(merged.scripts).toEqual([]);
  });
});

describe('renderScriptTag', () => {
  it('renders a script with a src and attributes', () => {
    expect(renderScriptTag({ src: '/a.js', defer: true, type: 'module' }))
      .toBe('<script src="/a.js" type="module" defer></script>');
  });

  it('renders an inline script with content', () => {
    expect(renderScriptTag({ content: 'console.log(1)' }))
      .toBe('<script>console.log(1)</script>');
  });

  it('escapes the src attribute', () => {
    expect(renderScriptTag({ src: '/x?a="b"' }))
      .toBe('<script src="/x?a=&quot;b&quot;"></script>');
  });
});

describe('renderStyleTag', () => {
  it('renders a link for an external stylesheet', () => {
    expect(renderStyleTag({ href: '/a.css' }))
      .toBe('<link rel="stylesheet" href="/a.css" />');
  });

  it('renders a style element for inline content', () => {
    expect(renderStyleTag({ content: '.x{}' }))
      .toBe('<style>.x{}</style>');
  });

  it('escapes the href attribute', () => {
    expect(renderStyleTag({ href: '/a?b="c"' }))
      .toBe('<link rel="stylesheet" href="/a?b=&quot;c&quot;" />');
  });
});
