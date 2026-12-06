/**
 * The Scout listener client. It only needs `fetch`, so it runs in the service
 * worker and in Node (the integration test passes Node's fetch).
 */
import { ScoutHttpError, ScoutNetworkError } from './errors.js'
import type { ShareBody } from './share.js'
import { withoutContent } from './share.js'

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export type ItemStatus = 'queued' | 'running' | 'done' | 'failed' | 'skipped'
const STATUSES: readonly string[] = ['queued', 'running', 'done', 'failed', 'skipped']

/** The part of a Scout item the extension reads. */
export interface ItemView {
  id: string
  url?: string
  status: ItemStatus
  phase?: string
  message?: string
  lastError?: string
  title?: string
  pages?: string[]
  webUrl?: string
}

export interface QueueSummary {
  pending?: number
  [key: string]: unknown
}

export interface ShareResult {
  /** New and merged items, in that order. Duplicates are a success. */
  items: ItemView[]
  added: number
  duplicates: number
}

export interface QueueResult {
  items: ItemView[]
  missing: string[]
}

export type TokenCheck = 'ok' | 'rejected'

export interface ClientOptions {
  baseUrl: string
  token?: string
  fetch?: FetchLike
  timeoutMs?: number
}

export function scoutBaseUrl(port: number): string {
  return `http://127.0.0.1:${port}`
}

const ITEM_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

function str(value: unknown, max = 400): string | undefined {
  return typeof value === 'string' && value ? value.slice(0, max) : undefined
}

/** Reads one item from untrusted JSON. Returns null when it is not an item. */
export function parseItem(raw: unknown): ItemView | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Record<string, unknown>
  const id = item['id']
  const status = item['status']
  if (typeof id !== 'string' || !ITEM_ID_RE.test(id)) return null
  if (typeof status !== 'string' || !STATUSES.includes(status)) return null

  const meta = item['meta'] && typeof item['meta'] === 'object' ? (item['meta'] as Record<string, unknown>) : {}
  const result = item['result'] && typeof item['result'] === 'object' ? (item['result'] as Record<string, unknown>) : {}
  const pages = Array.isArray(result['pages'])
    ? (result['pages'] as unknown[]).filter((page): page is string => typeof page === 'string').slice(0, 10)
    : undefined

  const view: ItemView = { id, status: status as ItemStatus }
  const url = str(item['url'], 2000)
  const phase = str(item['phase'], 40)
  const message = str(item['message'])
  const lastError = str(item['lastError'])
  const title = str(meta['title'], 300)
  const webUrl = str(result['webUrl'], 2000)
  if (url) view.url = url
  if (phase) view.phase = phase
  if (message) view.message = message
  if (lastError) view.lastError = lastError
  if (title) view.title = title
  if (pages?.length) view.pages = pages
  if (webUrl) view.webUrl = webUrl
  return view
}

function parseItems(raw: unknown): ItemView[] {
  return Array.isArray(raw) ? raw.map(parseItem).filter((item): item is ItemView => item !== null) : []
}

export class ScoutClient {
  private readonly baseUrl: string
  private readonly token: string
  private readonly doFetch: FetchLike
  private readonly timeoutMs: number

  constructor(options: ClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.token = options.token ?? ''
    this.doFetch = options.fetch ?? ((input, init) => fetch(input, init))
    this.timeoutMs = options.timeoutMs ?? 8000
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    options: { body?: unknown; authenticated?: boolean } = {},
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const headers: Record<string, string> = {}
    if (options.authenticated !== false && this.token) headers['X-Scout-Token'] = this.token
    if (options.body !== undefined) headers['Content-Type'] = 'application/json'

    let response: Response
    try {
      response = await this.doFetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        cache: 'no-store',
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (error) {
      const name = error instanceof Error ? error.name : ''
      throw new ScoutNetworkError(error instanceof Error ? error.message : 'Network error', name === 'TimeoutError' || name === 'AbortError')
    }

    let json: Record<string, unknown> = {}
    try {
      const parsed: unknown = await response.json()
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) json = parsed as Record<string, unknown>
    } catch {
      /* a non-JSON reply (the 403 text page) still carries a useful status */
    }
    if (!response.ok) throw new ScoutHttpError(response.status, str(json['error'], 300))
    return { status: response.status, json }
  }

  /** Is anything listening? Needs no token, and returns only `{ok, version}`. */
  async health(): Promise<{ version?: string }> {
    const { json } = await this.request('GET', '/status', { authenticated: false })
    return { ...(str(json['version'], 40) ? { version: str(json['version'], 40) as string } : {}) }
  }

  /**
   * Does the listener accept this token? An unauthenticated or wrong-token
   * `/status` answers 200 with no `worker`, so the presence of `worker` is the proof.
   */
  async verifyToken(): Promise<TokenCheck> {
    if (!this.token) return 'rejected'
    const { json } = await this.request('GET', '/status')
    return json['worker'] && typeof json['worker'] === 'object' ? 'ok' : 'rejected'
  }

  async share(body: ShareBody): Promise<ShareResult> {
    const { json } = await this.request('POST', '/share', { body })
    const added = parseItems(json['added'])
    const duplicates = parseItems(json['duplicates'])
    return { items: [...added, ...duplicates], added: added.length, duplicates: duplicates.length }
  }

  /**
   * Shares with `content`; if the listener rejects the body as invalid (400)
   * or too large (413), tries once more without it so the link and note are
   * never lost to an optional field.
   */
  async shareWithFallback(body: ShareBody): Promise<ShareResult & { droppedContent: boolean }> {
    try {
      return { ...(await this.share(body)), droppedContent: false }
    } catch (error) {
      const retryable = error instanceof ScoutHttpError && (error.status === 400 || error.status === 413)
      if (!body.content || !retryable) throw error
      return { ...(await this.share(withoutContent(body))), droppedContent: true }
    }
  }

  async queue(ids: readonly string[]): Promise<QueueResult> {
    const wanted = ids.filter((id) => ITEM_ID_RE.test(id)).slice(0, 50)
    if (wanted.length === 0) return { items: [], missing: [] }
    const { json } = await this.request('GET', `/queue?ids=${wanted.map(encodeURIComponent).join(',')}`)
    const missing = Array.isArray(json['missing'])
      ? (json['missing'] as unknown[]).filter((id): id is string => typeof id === 'string')
      : []
    return { items: parseItems(json['items']), missing }
  }

  async item(id: string): Promise<ItemView | null> {
    if (!ITEM_ID_RE.test(id)) return null
    const { json } = await this.request('GET', `/items/${encodeURIComponent(id)}`)
    return parseItem(json['item'])
  }

  async retry(id: string): Promise<ItemView | null> {
    if (!ITEM_ID_RE.test(id)) return null
    const { json } = await this.request('POST', `/items/${encodeURIComponent(id)}/retry`)
    return parseItem(json['item'])
  }
}
