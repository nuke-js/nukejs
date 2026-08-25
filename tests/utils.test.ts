import { escapeHtml, getMimeType } from '../src/utils';

describe('escapeHtml', () => {
  it('escapes the five special HTML characters', () => {
    expect(escapeHtml(`&<>"'`)).toBe('&amp;&lt;&gt;&quot;&#039;');
  });

  it('does not double-escape an already escaped string', () => {
    expect(escapeHtml('&amp;')).toBe('&amp;amp;');
  });

  it('returns plain text unchanged', () => {
    expect(escapeHtml('hello world')).toBe('hello world');
  });

  it('handles empty input', () => {
    expect(escapeHtml('')).toBe('');
  });
});

describe('getMimeType', () => {
  it('returns html content type with charset', () => {
    expect(getMimeType('.html')).toBe('text/html; charset=utf-8');
    expect(getMimeType('.htm')).toBe('text/html; charset=utf-8');
  });

  it('returns js content type with charset', () => {
    expect(getMimeType('.js')).toBe('application/javascript; charset=utf-8');
  });

  it('returns image types', () => {
    expect(getMimeType('.png')).toBe('image/png');
    expect(getMimeType('.svg')).toBe('image/svg+xml');
  });

  it('is case-insensitive', () => {
    expect(getMimeType('.PNG')).toBe('image/png');
    expect(getMimeType('.JS')).toBe('application/javascript; charset=utf-8');
  });

  it('falls back to octet-stream for unknown extensions', () => {
    expect(getMimeType('.unknownext')).toBe('application/octet-stream');
  });
});
