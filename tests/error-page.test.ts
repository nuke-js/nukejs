import { renderFallbackErrorPage } from '../src/error-page';

describe('renderFallbackErrorPage', () => {
  it('returns a complete, standalone HTML document', () => {
    const html = renderFallbackErrorPage({ statusCode: 500 });
    expect(html).toMatch(/^<!doctype html>/i);
    expect(html).toContain('</html>');
    expect(html).toContain('<head>');
    expect(html).toContain('<body>');
  });

  it('sets the document title to "<code> <statusText>"', () => {
    const html = renderFallbackErrorPage({ statusCode: 404 });
    expect(html).toContain('<title>404 Not Found</title>');
  });

  it('uses a known status text for the title', () => {
    const html = renderFallbackErrorPage({ statusCode: 500 });
    expect(html).toContain('<title>500 Internal Server Error</title>');
  });

  it('falls back to a generic status text for unknown codes (5xx)', () => {
    const html = renderFallbackErrorPage({ statusCode: 599 });
    expect(html).toContain('<title>599 Server Error</title>');
  });

  it('falls back to a generic status text for unknown codes (4xx)', () => {
    const html = renderFallbackErrorPage({ statusCode: 451 });
    expect(html).toContain('<title>451 Client Error</title>');
  });

  it('shows a server heading for 5xx and a client heading for 4xx', () => {
    expect(renderFallbackErrorPage({ statusCode: 500 })).toContain('Something broke on the server');
    expect(renderFallbackErrorPage({ statusCode: 404 })).toContain("This request couldn't be handled");
  });

  it('escapes a provided message to prevent XSS', () => {
    const malicious = '<script>alert(1)</script>';
    const html = renderFallbackErrorPage({ statusCode: 500, message: malicious });
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('escapes a provided stack trace', () => {
    const stack = 'Error: boom\n  at <x> & "y"';
    const html = renderFallbackErrorPage({ statusCode: 500, stack, isDev: true });
    expect(html).not.toContain('<x>');
    expect(html).toContain('&lt;x&gt;');
  });

  it('uses a default message for 5xx when none provided', () => {
    const html = renderFallbackErrorPage({ statusCode: 500 });
    expect(html).toContain('An unexpected error occurred while handling this request.');
  });

  it('uses a default message for 4xx when none provided', () => {
    const html = renderFallbackErrorPage({ statusCode: 404 });
    expect(html).toContain('The page or resource you requested could not be found or was invalid.');
  });

  it('does not render a stack block in production', () => {
    const html = renderFallbackErrorPage({ statusCode: 500, stack: 'some stack', isDev: false });
    expect(html).not.toContain('<pre class="stack">');
  });

  it('renders a stack block in dev mode', () => {
    const html = renderFallbackErrorPage({ statusCode: 500, stack: 'some stack', isDev: true });
    expect(html).toContain('<pre class="stack">some stack</pre>');
  });

  it('shows the dev hint referencing the custom error page in dev mode', () => {
    const html = renderFallbackErrorPage({ statusCode: 404, isDev: true });
    expect(html).toContain('app/pages/_404.tsx');
    expect(html).toContain('This fallback only shows in development');
  });

  it('hides the dev hint in production', () => {
    const html = renderFallbackErrorPage({ statusCode: 404, isDev: false });
    expect(html).not.toContain('app/pages/_404.tsx');
  });

  it('returns full HTML rather than a bare "Internal Server Error" string', () => {
    const html = renderFallbackErrorPage({ statusCode: 500 });
    expect(html).not.toBe('Internal Server Error');
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html.length).toBeGreaterThan(200);
  });

  it('includes the status code in the visible code label', () => {
    const html = renderFallbackErrorPage({ statusCode: 403 });
    expect(html).toContain('403 · Forbidden');
  });
});
