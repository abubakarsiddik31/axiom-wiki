import crypto from 'crypto'
import http from 'http'
import os from 'os'

import type { AxiomConfig } from '../config/index.js'
import { VERSION } from '../version.js'
import { isLoopbackBindHost, isLoopbackHostHeader } from './host-header.js'
import {
  DEFAULT_SCOUT_PORT,
  SCOUT_DROP_DIR,
  SCOUT_MENTION,
  SCOUT_NAME,
  clearScoutHeartbeat,
  drainScout,
  publicScoutItem,
  queueShare,
  scanScoutDrop,
  scoutSummary,
  scoutToken,
  writeScoutHeartbeat,
  loadScoutItems,
  findScoutItem,
  pendingNoteSyncs,
  requeueScoutItem,
  scoutDrainActive,
  shareMetaFromBody,
  type ScoutDrainResult,
  type ScoutItem,
} from './scout.js'
import { contentFromBody } from './scout-content.js'

/**
 * The always-on side of Scout: a tiny HTTP listener for share sheets, curl,
 * shortcuts, and the bookmarklet, plus a timer that drains the queue.
 *
 * It is deliberately not the web server. The listener stays up when the UI is
 * closed, and it can run on the LAN (`--host 0.0.0.0`) so a phone can hand it
 * a link. Every mutating request needs the token from `scout/token`.
 *
 * Browser-facing security:
 * - DNS rebinding: when bound to a loopback address, only loopback Host names
 *   (127.0.0.1, localhost, [::1], any port) are served; everything else gets
 *   403 before any route runs. Not applied when bound to 0.0.0.0 or ::, since
 *   a LAN listener is reached by arbitrary names (a phone uses the LAN IP).
 * - CORS: `Access-Control-Allow-Origin: *` stays on purpose. The listener is a
 *   target for browser-side hand-offs (a bookmarklet runs on whatever page the
 *   user is reading, and a browser extension has the same shape), and neither
 *   has an origin we could name in advance. It is safe here because nothing
 *   is ambient: no cookies, and every route except /healthz needs the token in
 *   a header or query string that a third-party page does not have. Native
 *   callers (Shortcuts, curl) ignore CORS entirely. /healthz is therefore kept
 *   to non-sensitive fields, since any page can read it.
 */

export interface ScoutRunnerOptions {
  port?: number
  host?: string
  /** Compile sources into the wiki. False only clips them into raw/. */
  ingest?: boolean
  /** Also scan `scout/drop/` for files. */
  drop?: boolean
  pollMs?: number
  onStatus?: (line: string) => void
  onDrain?: (result: ScoutDrainResult) => void
  /**
   * Base URL of the Axiom web UI, when this process knows it (`serve --scout`).
   * Done items then carry `result.webUrl`. A function is accepted because the
   * web server learns its port after it starts listening.
   */
  webUrl?: string | (() => string | undefined)
}

export interface ScoutRunnerInfo {
  host: string
  port: number
  token: string
  url: string
  /** Reachable LAN address when bound to 0.0.0.0/::. */
  lanUrl?: string
}

function lanAddress(): string | null {
  const interfaces = os.networkInterfaces()
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address
    }
  }
  return null
}

const MAX_BODY_BYTES = 1_000_000
/** `POST /share` may carry a transcript or an article body from a browser extension. */
export const MAX_SHARE_BODY_BYTES = 8 * 1024 * 1024
/** An oversized body is read and discarded up to this much beyond its limit so the 400 can be delivered. */
const OVERFLOW_DRAIN_BYTES = 16 * 1024 * 1024
/** Most ids one `GET /queue?ids=` call answers for. */
export const MAX_QUEUE_IDS = 50
const ITEM_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

export class ScoutRunner {
  readonly config: AxiomConfig
  private readonly options: ScoutRunnerOptions
  private server: http.Server | null = null
  private timer: NodeJS.Timeout | null = null
  private draining: Promise<ScoutDrainResult> | null = null
  private startedAt = new Date().toISOString()
  private info: ScoutRunnerInfo | null = null
  private lastHeartbeatAt: string | null = null

  constructor(config: AxiomConfig, options: ScoutRunnerOptions = {}) {
    this.config = config
    this.options = options
  }

  get running(): boolean {
    return this.server !== null
  }

  async start(): Promise<ScoutRunnerInfo> {
    if (this.server) return this.info as ScoutRunnerInfo

    const host = this.options.host ?? '127.0.0.1'
    const port = this.options.port ?? DEFAULT_SCOUT_PORT
    const token = scoutToken(this.config.wikiDir)

    const loopbackOnly = isLoopbackBindHost(host)
    this.server = http.createServer((req, res) => {
      if (loopbackOnly && !isLoopbackHostHeader(req.headers.host)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Forbidden: unexpected Host header.')
        return
      }
      this.handle(req, res, token).catch(() => {
        // A malformed request must never take the always-on listener down.
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Internal error.')
      })
    })

    await new Promise<void>((resolve, reject) => {
      const server = this.server as http.Server
      const onError = (err: Error) => {
        server.off('listening', onListening)
        reject(err)
      }
      const onListening = () => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, host)
    })

    const bound = this.server.address()
    const boundPort = typeof bound === 'object' && bound ? bound.port : port
    const printableHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host
    const lan = host === '0.0.0.0' || host === '::' ? lanAddress() : null
    this.info = {
      host,
      port: boundPort,
      token,
      url: `http://${printableHost}:${boundPort}`,
      ...(lan ? { lanUrl: `http://${lan}:${boundPort}` } : {}),
    }
    this.startedAt = new Date().toISOString()
    this.heartbeat()

    const pollMs = Math.max(1000, this.options.pollMs ?? 5000)
    this.timer = setInterval(() => {
      void this.tick()
    }, pollMs)
    this.timer.unref?.()

    // Pick up anything queued before the process started.
    void this.tick()
    return this.info
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    const server = this.server
    this.server = null
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    clearScoutHeartbeat(this.config.wikiDir)
    this.info = null
  }

  /** Drains the queue immediately, coalescing concurrent callers. */
  drainNow(): Promise<ScoutDrainResult> {
    if (this.draining) return this.draining
    this.draining = drainScout(this.config, {
      ingest: this.options.ingest !== false,
      onStatus: this.options.onStatus,
    })
      .then((result) => {
        this.options.onDrain?.(result)
        return result
      })
      .finally(() => {
        this.draining = null
      })
    return this.draining
  }

  private webBase(): string | undefined {
    const value = typeof this.options.webUrl === 'function' ? this.options.webUrl() : this.options.webUrl
    return value ? value.replace(/\/+$/, '') : undefined
  }

  /** Item JSON for clients: the public view plus a page link when the web UI's address is known. */
  private describe(item: ScoutItem): ReturnType<typeof publicScoutItem> & { result?: ScoutItem['result'] & { webUrl?: string } } {
    const view = publicScoutItem(item)
    const base = this.webBase()
    const result = view.result
    const pageId = result?.notePages?.[0] ?? result?.pages?.find((id) => id.startsWith('sources/')) ?? result?.pages?.[0]
    if (!base || !result || !pageId) return view
    const encoded = pageId.split('/').map(encodeURIComponent).join('/')
    return { ...view, result: { ...result, webUrl: `${base}/page/${encoded}` } }
  }

  private heartbeat(): void {
    if (!this.info) return
    this.lastHeartbeatAt = new Date().toISOString()
    writeScoutHeartbeat(this.config.wikiDir, {
      pid: process.pid,
      host: this.info.host,
      port: this.info.port,
      startedAt: this.startedAt,
      heartbeatAt: this.lastHeartbeatAt,
      ...(this.info.lanUrl ? { lanUrl: this.info.lanUrl } : {}),
    })
  }

  private async tick(): Promise<void> {
    this.heartbeat()
    try {
      if (this.options.drop !== false) scanScoutDrop(this.config.wikiDir)
    } catch {
      /* an unreadable drop stays put for the next pass */
    }
    // Notes that a later share added to an already-compiled item also need a pass.
    if (scoutSummary(this.config.wikiDir).pending === 0 && pendingNoteSyncs(this.config.wikiDir) === 0) return
    await this.drainNow()
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse, token: string): Promise<void> {
    let url: URL
    try {
      // Fixed base: the client-controlled Host header must not reach the parser.
      url = new URL(req.url ?? '/', 'http://localhost')
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Bad request.')
      return
    }
    const send = (status: number, body: unknown) => {
      const payload = JSON.stringify(body, null, 2)
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, X-Scout-Token, Authorization',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Content-Length': Buffer.byteLength(payload),
      })
      res.end(payload)
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, X-Scout-Token, Authorization',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      })
      res.end()
      return
    }

    if (req.method === 'GET' && url.pathname === '/healthz') {
      const summary = scoutSummary(this.config.wikiDir)
      // Readable by any web page (CORS is open), so only non-sensitive fields.
      send(200, { ok: true, name: SCOUT_NAME, mention: SCOUT_MENTION, version: VERSION, pending: summary.pending })
      return
    }

    if (req.method === 'GET' && url.pathname === '/') {
      const text = [
        `${SCOUT_NAME} — always-on intake for Axiom Wiki`,
        '',
        'POST /share   {"url": "https://…", "tags": ["read-later"], "note": "why" }',
        '              optional: "title", "capturedAt" (ISO), "anchor": {"kind":"time","seconds":754}',
        '              optional: "content": {"kind":"transcript"|"article", "segments":[{"startMs":0,"text":"…"}], "markdown":"…"}',
        'POST /text    {"text": "a pasted thread #tag @scout"}',
        'GET  /queue?token=…            (&ids=a,b,c for just those items)',
        'GET  /items/:id',
        'POST /items/:id/retry',
        'GET  /status                   (full detail with the token, {ok, version} without)',
        'GET  /healthz',
        '',
        'Every request except /healthz needs the token from scout/token.',
        `Drop files into ${SCOUT_DROP_DIR}/ to queue them without HTTP.`,
        '',
      ].join('\n')
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(text)
      return
    }

    const authorized = authorize(req, url, token)

    // Readable by any page (CORS is open), so an unauthenticated call learns
    // only what /healthz already says. The detail needs the token.
    if (req.method === 'GET' && url.pathname === '/status') {
      if (!authorized) {
        send(200, { ok: true, version: VERSION })
        return
      }
      const wikiDir = this.config.wikiDir
      const draining = this.draining !== null || scoutDrainActive(wikiDir)
      const running = draining ? loadScoutItems(wikiDir).filter((item) => item.status === 'running').at(-1) : undefined
      send(200, {
        ok: true,
        version: VERSION,
        worker: {
          pid: process.pid,
          ...(this.lastHeartbeatAt ? { heartbeatAt: this.lastHeartbeatAt } : {}),
          ingest: this.options.ingest !== false,
        },
        draining,
        current: running
          ? { id: running.id, phase: running.phase ?? null, message: running.message ?? null }
          : null,
        summary: scoutSummary(wikiDir),
      })
      return
    }

    if (!authorized) {
      send(401, { error: 'Missing or invalid Scout token.' })
      return
    }

    if (req.method === 'GET' && url.pathname === '/queue') {
      const summary = scoutSummary(this.config.wikiDir)
      const idsParam = url.searchParams.get('ids')
      if (idsParam !== null) {
        const requested = [...new Set(idsParam.split(',').map((id) => id.trim()).filter(Boolean))]
        const ids = requested.slice(0, MAX_QUEUE_IDS)
        const byId = new Map(loadScoutItems(this.config.wikiDir).map((item) => [item.id, item]))
        const items = ids.flatMap((id) => {
          const item = byId.get(id)
          return item ? [this.describe(item)] : []
        })
        send(200, {
          summary,
          items,
          missing: ids.filter((id) => !byId.has(id)),
          ...(requested.length > ids.length ? { capped: MAX_QUEUE_IDS } : {}),
        })
        return
      }
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 50) || 50, 1), 200)
      const items = loadScoutItems(this.config.wikiDir)
        .slice(-limit)
        .reverse()
        .map((item) => this.describe(item))
      send(200, { summary, items })
      return
    }

    const itemRoute = /^\/items\/([^/]+?)(\/retry)?$/.exec(url.pathname)
    if (itemRoute) {
      let id = ''
      try {
        id = decodeURIComponent(itemRoute[1] as string)
      } catch {
        /* an undecodable id matches nothing */
      }
      const retry = Boolean(itemRoute[2])
      if ((!retry && req.method === 'GET') || (retry && req.method === 'POST')) {
        const item = ITEM_ID_RE.test(id) ? findScoutItem(this.config.wikiDir, id) : null
        if (!item) {
          send(404, { error: `No Scout item “${id.slice(0, 80)}”.` })
          return
        }
        if (!retry) {
          send(200, { item: this.describe(item) })
          return
        }
        if (item.status === 'running' || item.status === 'done') {
          send(409, { error: `A ${item.status} item cannot be retried.`, item: this.describe(item) })
          return
        }
        const requeued = item.status === 'queued' ? item : requeueScoutItem(this.config.wikiDir, id)
        send(202, { ok: true, item: this.describe(requeued ?? item), summary: scoutSummary(this.config.wikiDir) })
        setImmediate(() => {
          void this.drainNow().catch(() => {})
        })
        return
      }
    }

    if (req.method === 'POST' && (url.pathname === '/share' || url.pathname === '/text')) {
      let body: Record<string, unknown>
      try {
        body = await readBody(req, url.pathname === '/share' ? MAX_SHARE_BODY_BYTES : MAX_BODY_BYTES)
      } catch (err) {
        send(400, { error: err instanceof Error ? err.message : String(err) })
        return
      }

      try {
        const meta = shareMetaFromBody(body)
        // Only /share takes client-supplied content; /text ignores the field.
        const content = url.pathname === '/share' ? contentFromBody(body) : undefined
        const contentInput = content ? { content } : {}
        const input =
          url.pathname === '/text'
            ? { text: stringField(body, 'text'), tags: tagField(body['tags']), note: stringField(body, 'note'), source: 'text', ...meta }
            : {
                url: stringField(body, 'url'),
                text: stringField(body, 'text'),
                tags: tagField(body['tags']),
                note: stringField(body, 'note'),
                source: 'share',
                ...meta,
                ...contentInput,
              }
        const outcome = queueShare(this.config.wikiDir, input)
        send(202, {
          ok: true,
          added: outcome.added.map((item) => this.describe(item)),
          duplicates: outcome.duplicates.map((item) => this.describe(item)),
          parsed: outcome.parsed,
          summary: scoutSummary(this.config.wikiDir),
        })
        // Let the request settle, then work through the queue.
        setImmediate(() => {
          void this.drainNow().catch(() => {})
        })
      } catch (err) {
        send(400, { error: err instanceof Error ? err.message : String(err) })
      }
      return
    }

    if (req.method === 'POST' && url.pathname === '/drain') {
      try {
        const result = await this.drainNow()
        send(202, result)
      } catch (err) {
        send(500, { error: err instanceof Error ? err.message : String(err) })
      }
      return
    }

    send(404, { error: `Unknown Scout path “${url.pathname}”.` })
  }
}

function authorize(req: http.IncomingMessage, url: URL, token: string): boolean {
  const header = req.headers['x-scout-token']
  const bearer = req.headers['authorization']
  const provided =
    (Array.isArray(header) ? header[0] : header) ??
    (typeof bearer === 'string' && bearer.toLowerCase().startsWith('bearer ')
      ? bearer.slice(7).trim()
      : undefined) ??
    url.searchParams.get('token') ??
    ''
  if (!provided || provided.length !== token.length) return false
  try {
    return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(token))
  } catch {
    return false
  }
}

function stringField(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key]
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function tagField(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).filter(Boolean)
  if (typeof value === 'string') {
    return value
      .split(/[,\s]+/)
      .map((tag) => tag.replace(/^#/, '').trim())
      .filter(Boolean)
  }
  return []
}

async function readBody(req: http.IncomingMessage, limit = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  let tooLarge = false
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > limit) {
      // Keep reading (and dropping) a little further: stopping at once would
      // reset the connection and the client would never see the 400.
      tooLarge = true
      chunks.length = 0
      if (total > limit + OVERFLOW_DRAIN_BYTES) break
      continue
    }
    if (!tooLarge) chunks.push(buffer)
  }
  if (tooLarge) throw new Error(`Body is too large (limit ${Math.round(limit / (1024 * 1024) * 10) / 10} MB).`)
  const raw = Buffer.concat(chunks).toString('utf-8').trim()
  if (!raw) return {}

  const type = String(req.headers['content-type'] ?? '')
  if (type.includes('application/json')) {
    try {
      const parsed = JSON.parse(raw) as unknown
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {}
    } catch {
      throw new Error('Body is not valid JSON.')
    }
  }

  if (type.includes('application/x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(raw))
  }

  // A share sheet that sends the URL as a plain body is the common case.
  return { text: raw }
}
