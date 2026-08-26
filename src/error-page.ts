/**
 * error-page.ts — Built-in fallback error page
 *
 * Previously, whenever a project didn't ship a custom `_404.tsx` /
 * `_500.tsx` (or any other `_<status>.tsx`) page, NukeJS fell back to
 * either:
 *   - a bare `res.end('Internal Server Error')` text response, or
 *   - (client-side errors) a full-page `window.location.href = href`
 *     reload, because the bare text response isn't `text/html`, so the
 *     SPA navigation in bundle.ts couldn't render it in place and had to
 *     bail out to a real navigation — which is what looked like a
 *     "redirect to nowhere": the URL changed, but there was nothing
 *     informative to look at.
 *
 * This module replaces both failure modes with a single, self-contained
 * HTML page that:
 *   - always renders in place (it's real `text/html`, so the client's
 *     SPA navigation can swap it into #app without a hard reload),
 *   - always explains what happened (status, message, and — in dev —
 *     the stack trace), instead of a blank/generic string,
 *   - never depends on the project's pages, layouts, or client bundles,
 *     so it can't itself fail to render.
 *
 * Used as the last line of defence in `ssr.ts` (dev). Production builds
 * (`build-node.ts`, `build-vercel.ts`, `build-cloudflare.ts`) inline an
 * equivalent plain-JS version — see `FALLBACK_ERROR_PAGE_JS` in
 * `build-common.ts` — because those targets emit self-contained runtime
 * bundles that can't `import` from `src/` at runtime.
 */

export interface FallbackErrorInfo {
  statusCode: number;
  message?: string;
  stack?: string;
  isDev?: boolean;
}

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const STATUS_TEXT: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  408: 'Request Timeout',
  409: 'Conflict',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
};

/**
 * Renders a complete, self-contained HTML document for an error response.
 * No external assets, no framework runtime, no client components — this
 * must always be renderable even when the rest of the app build is broken.
 */
export function renderFallbackErrorPage(info: FallbackErrorInfo): string {
  const { statusCode, isDev } = info;
  const statusText =
    STATUS_TEXT[statusCode] ??
    (statusCode >= 500 ? 'Server Error' : statusCode >= 400 ? 'Client Error' : 'Error');

  const heading = statusCode >= 500 ? 'Something broke on the server' : "This request couldn't be handled";

  const message = info.message
    ? escapeHtml(info.message)
    : statusCode >= 500
      ? 'An unexpected error occurred while handling this request.'
      : 'The page or resource you requested could not be found or was invalid.';

  const stackBlock =
    isDev && info.stack
      ? `<pre class="stack">${escapeHtml(info.stack)}</pre>`
      : '';

  const hint = isDev
    ? `<p class="hint">Add <code>app/pages/_${statusCode}.tsx</code> to customize this screen. This fallback only shows in development — set <code>NODE_ENV=production</code> to hide stack traces.</p>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>${statusCode} ${escapeHtml(statusText)}</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    background: #0b0d12; color: #e6e8eb; padding: 24px;
  }
  .card { max-width: 640px; width: 100%; }
  .code { font-size: 14px; letter-spacing: .08em; text-transform: uppercase; color: #ff5c5c; font-weight: 600; margin: 0 0 8px; }
  h1 { font-size: 28px; margin: 0 0 12px; line-height: 1.25; }
  p { font-size: 15px; line-height: 1.6; color: #a7adb8; margin: 0 0 16px; }
  .hint code { background: #171a21; padding: 2px 6px; border-radius: 4px; font-size: 13px; }
  .stack {
    margin-top: 16px; padding: 16px; background: #14161c; border: 1px solid #23262f; border-radius: 8px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px; line-height: 1.55;
    color: #ff9d9d; overflow-x: auto; white-space: pre-wrap; word-break: break-word; max-height: 360px; overflow-y: auto;
  }
</style>
</head>
<body>
  <div class="card">
    <p class="code">${statusCode} · ${escapeHtml(statusText)}</p>
    <h1>${heading}</h1>
    <p>${message}</p>
    ${stackBlock}
    ${hint}
  </div>
</body>
</html>`;
}
