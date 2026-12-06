/**
 * Built-in static pages shown instead of the web app (no server, no script).
 * They are loaded as data URLs, so they carry their own strict CSP.
 */

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

interface MessagePage {
  title: string
  /** Plain text. Escaped here. */
  detail?: string
  /** Plain text lines rendered as a code block. Escaped here. */
  command?: string
  note?: string
}

export function renderMessagePage(page: MessagePage): string {
  const detail = page.detail ? `<p class="detail">${escapeHtml(page.detail)}</p>` : ''
  const command = page.command ? `<pre><code>${escapeHtml(page.command)}</code></pre>` : ''
  const note = page.note ? `<p class="note">${escapeHtml(page.note)}</p>` : ''
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Axiom Wiki</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0;
         min-height: 100vh; display: grid; place-items: center; background: Canvas; color: CanvasText; }
  main { max-width: 34rem; padding: 2rem; }
  h1 { font-size: 1.35rem; margin: 0 0 .75rem; }
  pre { background: color-mix(in srgb, CanvasText 8%, transparent); padding: .75rem 1rem;
        border-radius: 6px; overflow-x: auto; }
  .detail, .note { opacity: .75; }
</style>
</head>
<body>
<main>
<h1>${escapeHtml(page.title)}</h1>
${detail}
${command}
${note}
</main>
</body>
</html>`
}

export function setupPage(reason: string): string {
  return renderMessagePage({
    title: 'Run `axiom-wiki init` first',
    detail: reason,
    command: 'axiom-wiki init',
    note: 'Guided setup is coming. Until then, configure a wiki from the terminal, then relaunch Axiom Wiki.',
  })
}

export function errorPage(title: string, detail: string): string {
  return renderMessagePage({ title, detail })
}

export function toDataUrl(html: string): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
}
