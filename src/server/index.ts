import http from 'http'
import fs from 'fs'
import path from 'path'
import { URL } from 'url'

import { setConfig, type AxiomConfig } from '../config/index.js'
import { getStatus, readPage } from '../core/wiki.js'
import { runMaintenance } from '../core/maintenance.js'
import { searchWiki } from '../core/search.js'
import { backlinksFromGraph, type WikiGraph } from '../core/graph.js'
import { buildWikiSnapshot, type WikiSnapshot } from '../core/snapshot.js'
import { openUrlInBrowser } from '../auth/command.js'
import {
  layout,
  renderDashboard,
  renderPageList,
  renderWikiPage,
  renderSearchResults,
  renderGraphPage,
  renderErrorPage,
} from './render.js'
import { handleApi, isSafeSegment, parseFrontmatter } from './api.js'
import { resolveWebDir, serveStatic } from './static.js'
import { WikiReadCache } from './cache.js'
import { JobManager } from './jobs.js'
import { WatchController } from './watch.js'
import { ScoutRunner } from '../core/scout-runner.js'
import { isLoopbackHostHeader } from '../core/host-header.js'

export { parseFrontmatter } from './api.js'
export { buildServeOptions, type ServeFlags } from './serve-options.js'
export { resolveWebDir } from './static.js'

export interface ServeOptions {
  config: AxiomConfig
  port?: number
  host?: string
  open?: boolean
  /** Suppress the startup log (used by tests). */
  quiet?: boolean
  /**
   * Directory with the built SPA. `false` disables the frontend and falls back
   * to the legacy server-rendered pages (used by the SSR integration tests).
   */
  staticDir?: string | false
  /** Enable POST/DELETE action routes. Read-only when false (the default). */
  allowWrite?: boolean
  /**
   * Run a deterministic maintenance pass at this interval, in minutes.
   * Requires `allowWrite`; the first pass starts shortly after boot.
   */
  maintainIntervalMinutes?: number
  /** Also run Scout (the always-on intake listener) inside this process. */
  scout?: boolean
  /** Scout listener port. Default 1719. */
  scoutPort?: number
  /** Persist settings changes (tests can inject a no-op/spy). */
  saveConfig?: (cfg: Partial<AxiomConfig>) => void
  /**
   * Reports the Scout listener's life cycle to an embedder (the desktop shell's
   * tray). Called with `starting`, then `listening` or `unavailable`.
   */
  onScoutState?: (state: ScoutListenerState) => void
}

export type ScoutListenerState =
  | { state: 'starting' }
  | { state: 'listening'; url: string; token: string }
  | { state: 'unavailable'; error: string }

function sendHtml(res: http.ServerResponse, status: number, html: string): void {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(html)
}

async function handlePage(
  config: AxiomConfig,
  url: URL,
  res: http.ServerResponse,
  graph: WikiGraph,
): Promise<void> {
  const segments = url.pathname.split('/').filter(Boolean).slice(1) // drop "page"
  if (segments.length < 2 || segments.some((s) => !isSafeSegment(s))) {
    sendHtml(res, 404, renderErrorPage('Not found', 'Unknown page address.'))
    return
  }
  const id = segments.join('/')
  const pagePath = path.join('wiki', 'pages', `${id}.md`)
  const abs = path.join(config.wikiDir, pagePath)
  if (!fs.existsSync(abs)) {
    sendHtml(res, 404, renderErrorPage('Page not found', `No wiki page at “${id}”.`))
    return
  }
  const raw = await readPage(config.wikiDir, pagePath)
  const { data, body } = parseFrontmatter(raw, segments[segments.length - 1])
  sendHtml(res, 200, renderWikiPage(id, data, body, backlinksFromGraph(graph, id)))
}

export { isLoopbackHostHeader }

export function createHandler(
  config: AxiomConfig,
  webDir: string | null = null,
  cache?: WikiReadCache,
  options: {
    allowWrite?: boolean
    jobs?: JobManager
    watch?: WatchController
    saveConfig?: (cfg: Partial<AxiomConfig>) => void
    /**
     * The server is bound to a loopback address. Requests are then only served
     * for loopback Host names, which closes DNS-rebinding: a hostile page that
     * re-points its own domain at 127.0.0.1 still sends `Host: evil.example`.
     */
    loopbackOnly?: boolean
  } = {},
) {
  return async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    if (options.loopbackOnly && !isLoopbackHostHeader(req.headers.host)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Forbidden: unexpected Host header.')
      return
    }

    // Defense in depth behind the HTML sanitizer: nothing here needs inline
    // script, plugins, framing, or a <base> override.
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
        "img-src 'self' data: https: http:; connect-src 'self'; object-src 'none'; " +
        "base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    )
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Referrer-Policy', 'no-referrer')

    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://localhost')
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Bad request.')
      return
    }

    // One snapshot per request, shared by every route that needs pages/graph.
    let snapshotPromise: Promise<WikiSnapshot> | null = null
    const snapshot = () =>
      (snapshotPromise ??= cache
        ? cache.get()
        : Promise.resolve(buildWikiSnapshot(config.wikiDir)))

    try {
      if (url.pathname === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      // API routes own their own method checks (actions + SSE); everything
      // below is a read-only HTML surface.
      if (await handleApi(config, url, req, res, snapshot, {
        allowWrite: options.allowWrite,
        subscribe: cache ? (listener) => cache.onChange(listener) : undefined,
        linkIndex: cache ? () => cache.getLinkIndex() : undefined,
        onWrite: cache ? () => cache.refresh() : undefined,
        jobs: options.jobs,
        watch: options.watch,
        saveConfig: options.saveConfig,
      })) return

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD' })
        res.end('Method not allowed — the web UI is read-only.')
        return
      }

      // The built SPA owns every remaining route when it exists.
      if (webDir && serveStatic(webDir, url, req, res)) return

      // Legacy server-rendered fallback (used when `pnpm build:web` has not run).
      if (url.pathname === '/') {
        const snap = await snapshot()
        const status = await getStatus(config, snap.pages, snap.wikiSizeBytes)
        const recent = [...snap.pages]
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .slice(0, 10)
        sendHtml(res, 200, renderDashboard(status, recent))
        return
      }

      if (url.pathname === '/pages') {
        const snap = await snapshot()
        sendHtml(res, 200, renderPageList(snap.pages))
        return
      }

      if (url.pathname === '/search') {
        const q = (url.searchParams.get('q') ?? '').trim()
        if (!q) {
          sendHtml(res, 200, renderSearchResults('', []))
          return
        }
        const results = await searchWiki(config.wikiDir, q, { limit: 25, config })
        sendHtml(res, 200, renderSearchResults(q, results))
        return
      }

      if (url.pathname === '/graph') {
        const snap = await snapshot()
        sendHtml(res, 200, renderGraphPage(snap.graph))
        return
      }

      if (url.pathname.startsWith('/page/')) {
        const snap = await snapshot()
        await handlePage(config, url, res, snap.graph)
        return
      }

      sendHtml(res, 404, renderErrorPage('Not found', `No route for “${url.pathname}”.`))
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (!res.headersSent) {
        sendHtml(res, 500, renderErrorPage('Something went wrong', message))
      } else {
        res.end()
      }
    }
  }
}

const teardowns = new WeakMap<http.Server, Promise<unknown>>()

/**
 * Stops a server from `startServer` and everything it started (Scout listener,
 * `wiki/` watcher, maintenance timer). Open connections, including SSE streams,
 * are dropped so the close cannot hang on an idle browser tab.
 */
export async function closeServer(server: http.Server): Promise<void> {
  if (server.listening) {
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  }
  await teardowns.get(server)
}

export function startServer(options: ServeOptions): Promise<http.Server> {
  const { config, port = 1717, host = '127.0.0.1', open = false, quiet = false, allowWrite = false } = options

  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1'
  if (allowWrite && !loopback) {
    return Promise.reject(
      new Error('--allow-write only works with a loopback --host (127.0.0.1, localhost, or ::1).'),
    )
  }
  if (options.maintainIntervalMinutes != null && !allowWrite) {
    return Promise.reject(
      new Error('--maintain-interval requires --allow-write (maintenance edits pages).'),
    )
  }

  const explicitWebDir = options.staticDir === false ? '' : options.staticDir
  const webDir = options.staticDir === false ? null : resolveWebDir(explicitWebDir)
  const cache = new WikiReadCache(config.wikiDir)
  cache.start()
  const jobManager = new JobManager()
  const watch = new WatchController(config, jobManager)

  return new Promise((resolve, reject) => {
    let listening = false
    const handler = createHandler(config, webDir, cache, {
      allowWrite,
      jobs: jobManager,
      watch,
      saveConfig: options.saveConfig ?? setConfig,
      loopbackOnly: loopback,
    })
    const server = http.createServer((req, res) => {
      handler(req, res).catch(() => {
        // A request must never take the server down.
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Internal error.')
      })
    })

    let stopped = false
    let maintainTimer: NodeJS.Timeout | null = null
    const intervalMinutes = Math.floor(options.maintainIntervalMinutes ?? 0)
    if (allowWrite && intervalMinutes > 0) {
      const intervalMs = Math.max(1, intervalMinutes) * 60_000
      const firstDelay = Math.min(intervalMs, 30_000)
      const tick = () => {
        if (stopped) return
        void runMaintenance(config, { apply: true, onWrite: () => cache.refresh() })
          .then((result) => {
            if (result.status !== 'ok' || !result.applied) return
            const applied = result.applied
            const changed = applied.summaries + applied.staleSummaries + applied.links + applied.stubs
            if (changed > 0 && !quiet) {
              console.log(
                `[maintenance] ${applied.summaries} summaries, ${applied.links} links, ` +
                  `${applied.stubs} stubs${result.committed ? ' (committed)' : ''}`,
              )
            }
          })
          .catch((err: unknown) => {
            if (!quiet) {
              console.error('[maintenance]', err instanceof Error ? err.message : String(err))
            }
          })
          .finally(() => {
            if (stopped) return
            maintainTimer = setTimeout(tick, intervalMs)
            maintainTimer.unref?.()
          })
      }
      maintainTimer = setTimeout(tick, firstDelay)
      maintainTimer.unref?.()
    }

    const teardown = (): Promise<unknown> => {
      stopped = true
      if (maintainTimer) clearTimeout(maintainTimer)
      return Promise.allSettled([
        scout ? scout.stop() : Promise.resolve(),
        watch.stop(),
        cache.close(),
      ])
    }

    server.on('close', () => {
      teardowns.set(server, teardown())
    })

    let scout: ScoutRunner | null = null
    let webUrl: string | undefined
    if (options.scout) {
      scout = new ScoutRunner(config, {
        port: options.scoutPort ?? 1719,
        host: '127.0.0.1',
        webUrl: () => webUrl,
        onStatus: quiet ? undefined : (line) => console.log(`[scout] ${line}`),
      })
      options.onScoutState?.({ state: 'starting' })
      void scout
        .start()
        .then((info) => {
          if (!quiet) console.log(`[scout] share endpoint ${info.url}/share`)
          options.onScoutState?.({ state: 'listening', url: info.url, token: info.token })
        })
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err)
          if (!quiet) {
            console.error(
              `[scout] listener unavailable (${message}); the queue and web UI still work.`,
            )
          }
          scout = null
          options.onScoutState?.({ state: 'unavailable', error: message })
        })
    }

    server.listen(port, host, () => {
      const addr = server.address()
      const actualPort = typeof addr === 'object' && addr ? addr.port : port
      const url = `http://${host === '0.0.0.0' ? 'localhost' : host}:${actualPort}`
      webUrl = url
      if (!quiet) {
        const mode = webDir ? 'web UI' : 'read-only fallback UI'
        const write = allowWrite ? ' · write enabled' : ' · read-only'
        console.log(`Axiom Wiki ${mode} at ${url}${write}  (Ctrl+C to stop)`)
      }
      if (open) openUrlInBrowser(url)
      listening = true
      resolve(server)
    })

    // Before the socket is bound a failure rejects, so the caller decides what
    // to do (the CLI prints it and exits; an embedder shows it). The server
    // must never end the host process. Later errors are not fatal.
    server.on('error', (err) => {
      if (listening) return
      const message = err instanceof Error ? err.message : String(err)
      // `close` is not emitted for a server that never listened, so tear down
      // the watchers and the Scout listener started above by hand.
      void teardown()
      reject(new Error(`Failed to start server: ${message}`))
    })
  })
}
