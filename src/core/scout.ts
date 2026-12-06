import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import matter from 'gray-matter'

import type { AxiomConfig } from '../config/index.js'
import { clipUrl } from './clip.js'
import { capture } from './inbox.js'
import { ingest, LockBusyError } from './ingest.js'
import { acquireLock, getLockInfo, releaseLock } from './lock.js'
import { idFromPagePath, isValidPageId, pagePathForId } from './page-ops.js'
import { commitPaths } from './git.js'
import { appendLog, updateIndex, updateMOC } from './wiki.js'
import { indexWikiPage, persistOrama } from './indexing.js'
import { parseYouTubeUrl } from './youtube.js'
import {
  deletePayload,
  normalizeContent,
  readPayload,
  sweepOrphanPayloads,
  writeContentRawFile,
  writePayload,
  type ScoutContent,
  type ScoutContentKind,
} from './scout-content.js'

/**
 * Scout — the always-on intake agent.
 *
 * Scout is the wiki's front door: you hand it a link or a note, wherever you
 * are, and it lands in the queue, gets clipped, and is compiled into the wiki.
 * There is no platform integration to maintain. A share sheet, a curl call, a
 * dropped file, an agent tool call, or a pasted thread all become the same
 * thing: a queue item.
 *
 * The queue is an append-only event log (`scout/queue.jsonl`), so a crash mid
 * drain cannot lose a share or leave a half-written status. Replaying the log
 * gives the current view; compaction rewrites it as one event per live item.
 */

export const SCOUT_NAME = 'Scout'
export const SCOUT_MENTION = '@scout'
export const SCOUT_DIR = 'scout'
export const SCOUT_DROP_DIR = 'scout/drop'
export const DEFAULT_SCOUT_PORT = 1719

const QUEUE_FILE = 'scout/queue.jsonl'
const WORKER_FILE = 'scout/worker.json'
const TOKEN_FILE = 'scout/token'
const SCOUT_LOCK_FILE = 'scout/lock'
const DROP_PROCESSED = 'scout/processed'
const MAX_ITEMS = 400
const MAX_EVENTS_BYTES = 2_000_000
const MAX_TEXT_PREVIEW = 600
const MAX_NOTE = 4000
const MAX_TITLE = 300
const MAX_ANCHOR_LABEL = 120
/** Notes/anchors kept per item; further distinct ones are dropped. */
export const MAX_SCOUT_ENTRIES = 50
/** Upper bound for an anchor, in seconds (100 hours covers any live stream). */
export const MAX_ANCHOR_SECONDS = 100 * 3600
/** Longest note line rendered onto a wiki page. */
const MAX_RENDERED_NOTE = 2000
const NOTES_START = '<!-- scout:notes -->'
const NOTES_END = '<!-- /scout:notes -->'
const WAITING_MESSAGE = 'waiting for another job'

/**
 * A `running` item older than this is assumed to belong to a drain that crashed
 * or was killed. Recovery only happens while holding the Scout drain lock, so a
 * live drain can never be requeued out from under itself.
 */
export const SCOUT_STALE_RUNNING_MS = 15 * 60 * 1000

const TRACKING_PARAMS = new Set([
  'fbclid',
  'gclid',
  'igshid',
  'mc_cid',
  'mc_eid',
  'ref',
  'ref_src',
  'ref_url',
  'si',
  'spm',
  'utm_campaign',
  'utm_content',
  'utm_medium',
  'utm_source',
  'utm_term',
])

export type ScoutKind = 'url' | 'text' | 'file'
export type ScoutStatus = 'queued' | 'running' | 'done' | 'failed' | 'skipped'

/** Where a queued or running item is, for clients that show progress. */
export const SCOUT_PHASES = ['fetching', 'transcribing', 'compiling', 'indexing', 'waiting'] as const
export type ScoutPhase = (typeof SCOUT_PHASES)[number]

/** A position inside the shared thing. Only `time` exists today (seconds into a video). */
export interface ScoutAnchor {
  kind: 'time'
  seconds: number
  label?: string
}

/** One thing the user said about an item, optionally pinned to an anchor. */
export interface ScoutEntry {
  /** When the user captured it (the share's `capturedAt`, or when Scout received it). */
  at: string
  note?: string
  anchor?: ScoutAnchor
}

export interface ScoutMeta {
  /** Title the sharer saw, for example the browser tab title. */
  title?: string
  capturedAt?: string
  /** Notes and anchors, oldest first, bounded by MAX_SCOUT_ENTRIES. */
  entries?: ScoutEntry[]
}

export interface ScoutItem {
  id: string
  /** Dedupe key: `url:<normalized>` or `text:<sha1>`. */
  key: string
  kind: ScoutKind
  url?: string
  text?: string
  /** Absolute path for a dropped file. */
  file?: string
  tags: string[]
  note?: string
  /** Where the share came from: share, text, drop, cli, agent, api. */
  source: string
  addedAt: string
  status: ScoutStatus
  attempts: number
  startedAt?: string
  finishedAt?: string
  lastError?: string
  /** Current step while queued or running (see SCOUT_PHASES). */
  phase?: ScoutPhase
  /** Last human-readable line: the current step, why it is waiting, or why it failed. */
  message?: string
  meta?: ScoutMeta
  /**
   * The share carried client-supplied content (see `scout-content.ts`). The
   * payload lives in `scout/payloads/<id>.json`, never on the item, and is
   * deleted once the item is done.
   */
  hasContent?: boolean
  contentKind?: ScoutContentKind
  result?: ScoutResult
}

export interface ScoutResult {
  pages?: string[]
  inbox?: string
  filename?: string
  reused?: boolean
  tags?: string[]
  message?: string
  /** How many `meta.entries` are already written to the pages in `notePages`. */
  notesApplied?: number
  /** Pages that carry the `## My notes` block. */
  notePages?: string[]
}

export interface ScoutShareInput {
  url?: string
  text?: string
  file?: string
  tags?: string[]
  note?: string
  source?: string
  /** Title the sharer saw (capped). */
  title?: string
  /** ISO timestamp of when the sharer captured it. */
  capturedAt?: string
  /** Position inside the primary link. A YouTube `?t=` is used when this is absent. */
  anchor?: ScoutAnchor
  /** Text the sharer already extracted. Needs `url`; stored outside the queue. */
  content?: ScoutContent
}

export interface ScoutShareOutcome {
  added: ScoutItem[]
  duplicates: ScoutItem[]
  parsed: ParsedShare
}

export interface ParsedShare {
  urls: string[]
  tags: string[]
  /** Text with the URLs, mentions, and tags removed. */
  text: string
  mentioned: boolean
}

export type ScoutEvent =
  | { type: 'share'; at: string; item: ScoutItem }
  | { type: 'start'; at: string; id: string }
  | { type: 'progress'; at: string; id: string; phase: ScoutPhase; message?: string }
  | { type: 'done'; at: string; id: string; result?: ScoutResult }
  | { type: 'failed'; at: string; id: string; error: string }
  | { type: 'skip'; at: string; id: string; reason: string }
  // `undoAttempt`: the attempt never really ran (the wiki lock was busy), so it does not count.
  // `message`: why it went back, shown as the item's waiting message.
  | { type: 'requeue'; at: string; id: string; undoAttempt?: boolean; message?: string }
  | { type: 'remove'; at: string; id: string }
  // A later share of the same thing added notes or anchors to an existing item.
  | { type: 'annotate'; at: string; id: string; entries?: ScoutEntry[]; title?: string }
  // The item's `## My notes` block was written to its pages.
  | { type: 'notes'; at: string; id: string; applied: number; pages?: string[] }
  // A later share attached client-supplied content (the payload is stored beside the queue).
  | { type: 'content'; at: string; id: string; kind: ScoutContentKind }

export interface ScoutSummary {
  name: string
  mention: string
  pending: number
  running: number
  done: number
  failed: number
  total: number
  lastAddedAt: string | null
}

// ── Parsing ───────────────────────────────────────────────────────────────

function sha1(value: string): string {
  return crypto.createHash('sha1').update(value).digest('hex')
}

function trimUrlPunctuation(value: string): string {
  return value.replace(/[.,;:!?)\]}>'"]+$/u, '')
}

function isColorLike(tag: string): boolean {
  return /^[0-9a-f]{3,8}$/i.test(tag) && !/[g-z]/i.test(tag)
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))]
}

/**
 * Pulls links, hashtags, and the `@scout` mention out of arbitrary pasted text
 * — a thread, a doc, a chat message. URLs and tags are masked before the tag
 * scan so `https://x/#section` never becomes a `#section` tag.
 */
export function parseShareText(raw: string): ParsedShare {
  const text = (raw ?? '').replace(/\r\n/g, '\n')
  const urls: string[] = []

  let masked = text.replace(/\b(?:https?:\/\/|www\.)[^\s<>"'`]+/giu, (match) => {
    const cleaned = trimUrlPunctuation(match)
    if (cleaned) {
      urls.push(/^www\./i.test(cleaned) ? `https://${cleaned}` : cleaned)
    }
    return ' '.repeat(match.length)
  })

  const tags: string[] = []
  masked = masked.replace(/(^|\s)#([\p{L}\p{N}][\p{L}\p{N}_/-]{0,40})/gu, (_match, lead: string, tag: string) => {
    const normalized = tag.toLowerCase()
    if (!isColorLike(normalized)) tags.push(normalized)
    return lead
  })

  const mentionRe = /(^|\s)@(scout|axiom|wiki)\b/iu
  const mentioned = mentionRe.test(masked)
  masked = masked.replace(/(^|\s)@(scout|axiom|wiki)\b/giu, '$1')

  const body = masked
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  return {
    urls: unique(urls),
    tags: unique(tags).slice(0, 8),
    text: body,
    mentioned,
  }
}

/** Canonicalizes a link so the same share twice is one queue item. */
export function normalizeUrl(raw: string): string {
  let value = raw.trim()
  if (!value) throw new Error('Empty URL.')
  if (/^www\./i.test(value)) value = `https://${value}`

  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(`Not a valid URL: ${raw}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Only http(s) links can be shared: ${raw}`)
  }

  const hostname = url.hostname.toLowerCase().replace(/^www\./i, '')
  // Keep a non-default port: `http://127.0.0.1:8899/a` is not the same link as
  // `http://127.0.0.1/a`, and local servers are a real use case.
  const host = url.port ? `${hostname}:${url.port}` : hostname
  let pathname = url.pathname

  // YouTube has several share shapes; keep one canonical watch URL.
  if (hostname === 'youtu.be' || hostname === 'youtube.com' || hostname === 'm.youtube.com' || hostname === 'music.youtube.com') {
    const id =
      hostname === 'youtu.be'
        ? pathname.slice(1).split('/')[0]
        : url.searchParams.get('v') ??
          (pathname.match(/^\/(?:shorts|live|embed)\/([\w-]+)/)?.[1] ?? '')
    if (id) return `https://youtube.com/watch?v=${id}`
  }

  const params = new URLSearchParams(url.search)
  for (const key of [...params.keys()]) {
    if (TRACKING_PARAMS.has(key.toLowerCase()) || key.toLowerCase().startsWith('utm_')) {
      params.delete(key)
    }
  }
  const query = params.toString()
  pathname = pathname.replace(/\/+$/, '') || '/'

  return `${url.protocol}//${host}${pathname}${query ? `?${query}` : ''}`
}

function textKey(text: string): string {
  return `text:${sha1(text.replace(/\s+/g, ' ').trim().toLowerCase())}`
}

// ── Notes and anchors ─────────────────────────────────────────────────────

function fail(message: string): never {
  throw new Error(message)
}

/** Validates an `anchor` from the outside world. Throws a user-facing Error. */
export function normalizeAnchor(raw: unknown): ScoutAnchor {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('“anchor” must be an object like {"kind":"time","seconds":90}.')
  const value = raw as Record<string, unknown>
  if (value['kind'] !== 'time') fail('“anchor.kind” must be "time".')
  const seconds = value['seconds']
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
    fail('“anchor.seconds” must be a non-negative number.')
  }
  if (seconds > MAX_ANCHOR_SECONDS) fail(`“anchor.seconds” must be at most ${MAX_ANCHOR_SECONDS}.`)
  const label = value['label']
  if (label !== undefined && label !== null && typeof label !== 'string') fail('“anchor.label” must be a string.')
  const cleanLabel = typeof label === 'string' ? label.replace(/\s+/g, ' ').trim().slice(0, MAX_ANCHOR_LABEL) : ''
  return { kind: 'time', seconds: Math.floor(seconds), ...(cleanLabel ? { label: cleanLabel } : {}) }
}

/** Validates `capturedAt` and returns it as a canonical ISO string. */
export function normalizeCapturedAt(raw: unknown): string {
  if (typeof raw !== 'string') fail('“capturedAt” must be an ISO 8601 date string.')
  const value = raw.trim()
  const parsed = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}.*)?$/.test(value) ? Date.parse(value) : Number.NaN
  if (!Number.isFinite(parsed)) fail('“capturedAt” must be an ISO 8601 date string.')
  return new Date(parsed).toISOString()
}

function normalizeTitle(raw: unknown): string | undefined {
  if (typeof raw !== 'string') fail('“title” must be a string.')
  return raw.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE) || undefined
}

/**
 * Reads `title`, `capturedAt`, and `anchor` from an untrusted JSON body.
 * Absent (or null) fields are skipped; present-but-invalid ones throw.
 */
export function shareMetaFromBody(
  body: Record<string, unknown>,
): Pick<ScoutShareInput, 'title' | 'capturedAt' | 'anchor'> {
  const out: Pick<ScoutShareInput, 'title' | 'capturedAt' | 'anchor'> = {}
  const present = (key: string) => body[key] !== undefined && body[key] !== null
  if (present('title')) {
    const title = normalizeTitle(body['title'])
    if (title) out.title = title
  }
  if (present('capturedAt')) out.capturedAt = normalizeCapturedAt(body['capturedAt'])
  if (present('anchor')) out.anchor = normalizeAnchor(body['anchor'])
  return out
}

function sameEntry(a: ScoutEntry, b: ScoutEntry): boolean {
  return (a.note ?? '') === (b.note ?? '') && (a.anchor?.seconds ?? null) === (b.anchor?.seconds ?? null)
}

/** Appends entries that are not exact duplicates, up to the cap. Returns the entries actually added. */
function mergeEntries(existing: ScoutEntry[], incoming: ScoutEntry[]): { entries: ScoutEntry[]; added: ScoutEntry[] } {
  const entries = [...existing]
  const added: ScoutEntry[] = []
  for (const entry of incoming) {
    if (entries.length >= MAX_SCOUT_ENTRIES) break
    if (entries.some((known) => sameEntry(known, entry))) continue
    entries.push(entry)
    added.push(entry)
  }
  return { entries, added }
}

/** The anchor a YouTube link carries on its own (`?t=`, `&start=`, `#t=`), if any. */
function anchorFromUrl(raw: string): ScoutAnchor | undefined {
  const ref = parseYouTubeUrl(raw.trim().replace(/^www\./i, 'https://www.'))
  if (ref?.startSeconds === undefined || ref.startSeconds > MAX_ANCHOR_SECONDS) return undefined
  return { kind: 'time', seconds: ref.startSeconds }
}

function newItem(input: {
  key: string
  kind: ScoutKind
  url?: string
  text?: string
  file?: string
  tags: string[]
  note?: string
  source: string
  at: string
  title?: string
  capturedAt?: string
  anchor?: ScoutAnchor
}): ScoutItem {
  const note = input.note ? input.note.slice(0, MAX_NOTE) : undefined
  const entries: ScoutEntry[] =
    note || input.anchor
      ? [{ at: input.capturedAt ?? input.at, ...(note ? { note } : {}), ...(input.anchor ? { anchor: input.anchor } : {}) }]
      : []
  const meta: ScoutMeta = {
    ...(input.title ? { title: input.title } : {}),
    ...(input.capturedAt ? { capturedAt: input.capturedAt } : {}),
    ...(entries.length > 0 ? { entries } : {}),
  }
  return {
    id: `scout_${sha1(input.key).slice(0, 12)}`,
    key: input.key,
    kind: input.kind,
    ...(input.url ? { url: input.url } : {}),
    ...(input.text ? { text: input.text.slice(0, 20_000) } : {}),
    ...(input.file ? { file: input.file } : {}),
    tags: input.tags,
    ...(note ? { note } : {}),
    source: input.source,
    addedAt: input.at,
    status: 'queued',
    attempts: 0,
    ...(Object.keys(meta).length > 0 ? { meta } : {}),
  }
}

/** Builds the queue items a share should produce, without touching disk. */
export function buildShareItems(
  input: ScoutShareInput,
  at = new Date().toISOString(),
): ParsedShare & { items: ScoutItem[]; content?: ScoutContent } {
  let content: ScoutContent | undefined
  if (input.content !== undefined) {
    content = normalizeContent(input.content)
    if (!input.url) fail('“content” needs a “url” to attach to.')
    try {
      normalizeUrl(input.url)
    } catch {
      fail('“url” must be an http(s) link when “content” is sent.')
    }
  }
  const explicitText = input.text ?? ''
  const parsed = parseShareText(explicitText)
  const title = input.title === undefined ? undefined : normalizeTitle(input.title)
  const capturedAt = input.capturedAt === undefined ? undefined : normalizeCapturedAt(input.capturedAt)
  const explicitAnchor = input.anchor === undefined ? undefined : normalizeAnchor(input.anchor)

  const rawUrls = input.url ? [input.url, ...parsed.urls] : parsed.urls
  const candidates = new Map<string, { url: string; derived?: ScoutAnchor }>()
  for (const raw of rawUrls) {
    let url: string
    try {
      url = normalizeUrl(raw)
    } catch {
      url = raw.trim()
    }
    // The canonical YouTube form drops `t`, so read it before it is lost.
    const known = candidates.get(url)
    if (!known) candidates.set(url, { url, derived: anchorFromUrl(raw) })
    else if (!known.derived) known.derived = anchorFromUrl(raw)
  }
  const urls = [...candidates.keys()]
  const tags = unique([...(input.tags ?? []).map((tag) => tag.replace(/^#/, '').trim().toLowerCase()), ...parsed.tags])
    .filter(Boolean)
    .slice(0, 8)
  const note = (input.note ?? (urls.length > 0 ? parsed.text : '')).trim()
  const source = input.source ?? 'api'
  const items: ScoutItem[] = []

  urls.forEach((url, index) => {
    // Title and anchor describe the primary link; the others only keep what their own URL says.
    const primary = index === 0
    items.push(
      newItem({
        key: `url:${url}`,
        kind: 'url',
        url,
        tags,
        note,
        source,
        at,
        capturedAt,
        ...(primary && title ? { title } : {}),
        anchor: (primary ? explicitAnchor : undefined) ?? candidates.get(url)?.derived,
      }),
    )
  })

  if (input.file) {
    const file = path.resolve(input.file)
    items.push(
      newItem({
        key: `file:${file}`,
        kind: 'file',
        file,
        tags,
        note: note || undefined,
        source,
        at,
        capturedAt,
        title,
        anchor: urls.length === 0 ? explicitAnchor : undefined,
      }),
    )
  }

  // A URL plus commentary is one item; text with no URL is an inbox note.
  if (urls.length === 0 && !input.file && parsed.text) {
    items.push(
      newItem({
        key: textKey(parsed.text),
        kind: 'text',
        text: parsed.text,
        tags,
        note: note && note !== parsed.text ? note : undefined,
        source,
        at,
        capturedAt,
        title,
      }),
    )
  }

  // `input.url` is the first candidate, so the content belongs to the first item.
  if (content && items[0]?.kind === 'url') {
    items[0] = { ...items[0], hasContent: true, contentKind: content.kind }
  } else {
    content = undefined
  }

  return { ...parsed, urls, tags, items, ...(content ? { content } : {}) }
}

// ── Event log ─────────────────────────────────────────────────────────────

function queuePath(wikiDir: string): string {
  return path.join(wikiDir, QUEUE_FILE)
}

function ensureScoutDir(wikiDir: string): void {
  fs.mkdirSync(path.join(wikiDir, SCOUT_DIR), { recursive: true })
}

export function scoutToken(wikiDir: string): string {
  const file = path.join(wikiDir, TOKEN_FILE)
  try {
    const existing = fs.readFileSync(file, 'utf-8').trim()
    if (existing) return existing
  } catch {
    /* first run */
  }
  const token = crypto.randomBytes(18).toString('base64url')
  ensureScoutDir(wikiDir)
  fs.writeFileSync(file, `${token}\n`, { mode: 0o600 })
  return token
}

function cloneMeta(meta: ScoutMeta): ScoutMeta {
  return { ...meta, ...(meta.entries ? { entries: meta.entries.map((entry) => ({ ...entry })) } : {}) }
}

/** Replays the append-only log into the current queue view. */
export function reduceScoutEvents(events: ScoutEvent[]): ScoutItem[] {
  const items = new Map<string, ScoutItem>()

  for (const event of events) {
    if (event.type === 'share') {
      items.set(event.item.id, {
        ...event.item,
        tags: [...event.item.tags],
        ...(event.item.meta ? { meta: cloneMeta(event.item.meta) } : {}),
      })
      continue
    }
    const item = items.get(event.id)
    if (!item) continue

    if (event.type === 'start') {
      item.status = 'running'
      item.startedAt = event.at
      item.attempts += 1
      item.lastError = undefined
      item.phase = undefined
      item.message = undefined
    } else if (event.type === 'progress') {
      // A late progress line must not bring a finished item back to life.
      if ((item.status === 'queued' || item.status === 'running') && (SCOUT_PHASES as readonly string[]).includes(event.phase)) {
        item.phase = event.phase
        item.message = typeof event.message === 'string' && event.message ? event.message : undefined
      }
    } else if (event.type === 'done') {
      item.status = 'done'
      item.finishedAt = event.at
      item.result = event.result
      item.lastError = undefined
      item.phase = undefined
      item.message = undefined
    } else if (event.type === 'failed') {
      item.status = 'failed'
      item.finishedAt = event.at
      item.lastError = event.error
      item.phase = undefined
      item.message = event.error
    } else if (event.type === 'skip') {
      item.status = 'skipped'
      item.finishedAt = event.at
      item.lastError = event.reason
      item.phase = undefined
      item.message = event.reason
    } else if (event.type === 'requeue') {
      if (event.undoAttempt) item.attempts = Math.max(0, item.attempts - 1)
      item.status = 'queued'
      item.finishedAt = undefined
      item.lastError = undefined
      item.startedAt = undefined
      item.phase = event.message ? 'waiting' : undefined
      item.message = event.message || undefined
    } else if (event.type === 'annotate') {
      const meta = (item.meta ??= {})
      if (event.title && !meta.title) meta.title = event.title.slice(0, MAX_TITLE)
      if (Array.isArray(event.entries) && event.entries.length > 0) {
        meta.entries = mergeEntries(meta.entries ?? [], event.entries).entries
      }
    } else if (event.type === 'notes') {
      item.result = {
        ...item.result,
        notesApplied: event.applied,
        ...(event.pages ? { notePages: event.pages } : {}),
      }
    } else if (event.type === 'content') {
      if (event.kind === 'transcript' || event.kind === 'article') {
        item.hasContent = true
        item.contentKind = event.kind
      }
    } else if (event.type === 'remove') {
      items.delete(event.id)
    }
  }

  return [...items.values()].sort((a, b) => a.addedAt.localeCompare(b.addedAt))
}

export function readScoutEvents(wikiDir: string): ScoutEvent[] {
  let raw = ''
  try {
    raw = fs.readFileSync(queuePath(wikiDir), 'utf-8')
  } catch {
    return []
  }
  const events: ScoutEvent[] = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed) as ScoutEvent
      if (parsed && typeof parsed.type === 'string') events.push(parsed)
    } catch {
      // A torn final line from a crash is ignored; every earlier share is intact.
    }
  }
  return events
}

export function loadScoutItems(wikiDir: string): ScoutItem[] {
  return reduceScoutEvents(readScoutEvents(wikiDir))
}

function compactScoutQueue(wikiDir: string): void {
  const items = loadScoutItems(wikiDir).slice(-MAX_ITEMS)
  const at = new Date().toISOString()
  const body = items.map((item) => JSON.stringify({ type: 'share', at, item })).join('\n')
  const file = queuePath(wikiDir)
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, body ? `${body}\n` : '', 'utf-8')
  fs.renameSync(tmp, file)
}

export function appendScoutEvent(wikiDir: string, event: ScoutEvent): void {
  ensureScoutDir(wikiDir)
  const file = queuePath(wikiDir)
  fs.appendFileSync(file, `${JSON.stringify(event)}\n`, 'utf-8')
  try {
    if (fs.statSync(file).size > MAX_EVENTS_BYTES) compactScoutQueue(wikiDir)
  } catch {
    /* compaction is housekeeping, not correctness */
  }
}

export function scoutSummary(wikiDir: string): ScoutSummary {
  const items = loadScoutItems(wikiDir)
  const count = (status: ScoutStatus) => items.filter((item) => item.status === status).length
  const lastAdded = items.at(-1)?.addedAt ?? null
  return {
    name: SCOUT_NAME,
    mention: SCOUT_MENTION,
    pending: count('queued'),
    running: count('running'),
    done: count('done'),
    failed: count('failed'),
    total: items.length,
    lastAddedAt: lastAdded,
  }
}

/**
 * Adds a share to the queue. Links already queued or already ingested are
 * returned as duplicates instead of being processed twice.
 */
export function queueShare(
  wikiDir: string,
  input: ScoutShareInput,
): ScoutShareOutcome {
  const built = buildShareItems(input)
  if (built.items.length === 0) throw new Error('Nothing to share — add a link or some text.')

  const existing = new Map(loadScoutItems(wikiDir).map((item) => [item.key, item]))
  const added: ScoutItem[] = []
  const duplicates: ScoutItem[] = []

  for (const item of built.items) {
    const match = existing.get(item.key)
    const incoming = item.meta?.entries ?? []
    // Only the primary link carries the payload.
    const content = item.hasContent ? built.content : undefined
    if (match && match.status !== 'failed' && match.status !== 'skipped') {
      // The same thing again: keep the single item, but never lose what the
      // user said this time (a new timestamp, a new note).
      const merged = mergeEntries(match.meta?.entries ?? [], incoming)
      const title = !match.meta?.title ? item.meta?.title : undefined
      let updated: ScoutItem = match
      if (merged.added.length > 0 || title) {
        appendScoutEvent(wikiDir, {
          type: 'annotate',
          at: item.addedAt,
          id: match.id,
          ...(merged.added.length > 0 ? { entries: merged.added } : {}),
          ...(title ? { title } : {}),
        })
        updated = {
          ...updated,
          meta: {
            ...match.meta,
            ...(title ? { title } : {}),
            ...(merged.entries.length > 0 ? { entries: merged.entries } : {}),
          },
        }
      }
      // The first payload wins: a done item's page is never rebuilt from a later
      // share, and a running one may be reading its payload right now. A queued
      // item with no content yet can still take it.
      if (content && match.status === 'queued' && !match.hasContent) {
        writePayload(wikiDir, match.id, content)
        appendScoutEvent(wikiDir, { type: 'content', at: item.addedAt, id: match.id, kind: content.kind })
        updated = { ...updated, hasContent: true, contentKind: content.kind }
      }
      if (updated !== match) existing.set(item.key, updated)
      duplicates.push(updated)
      continue
    }
    if (match) {
      // Retrying a failed share reuses its id so history stays continuous.
      const entries = mergeEntries(match.meta?.entries ?? [], incoming).entries
      const title = match.meta?.title ?? item.meta?.title
      const meta: ScoutMeta = {
        ...match.meta,
        ...(title ? { title } : {}),
        ...(item.meta?.capturedAt ? { capturedAt: item.meta.capturedAt } : {}),
        ...(entries.length > 0 ? { entries } : {}),
      }
      // New content replaces the old payload; without it the retry keeps what it had.
      if (content) writePayload(wikiDir, match.id, content)
      const retried: ScoutItem = {
        ...match,
        tags: unique([...match.tags, ...item.tags]),
        note: item.note ?? match.note,
        status: 'queued',
        startedAt: undefined,
        finishedAt: undefined,
        lastError: undefined,
        phase: undefined,
        message: undefined,
        ...(content ? { hasContent: true, contentKind: content.kind } : {}),
        ...(Object.keys(meta).length > 0 ? { meta } : {}),
      }
      appendScoutEvent(wikiDir, { type: 'share', at: item.addedAt, item: retried })
      existing.set(item.key, retried)
      added.push(retried)
      continue
    }
    // The payload goes down first: a crash between the two writes leaves an
    // unreferenced file for the sweep, not an item that promises content it lacks.
    if (content) writePayload(wikiDir, item.id, content)
    appendScoutEvent(wikiDir, { type: 'share', at: item.addedAt, item })
    existing.set(item.key, item)
    added.push(item)
  }

  return { added, duplicates, parsed: { urls: built.urls, tags: built.tags, text: built.text, mentioned: built.mentioned } }
}

export function requeueScoutItem(wikiDir: string, id: string): ScoutItem | null {
  const item = loadScoutItems(wikiDir).find((entry) => entry.id === id)
  if (!item) return null
  appendScoutEvent(wikiDir, { type: 'requeue', at: new Date().toISOString(), id })
  return { ...item, status: 'queued', finishedAt: undefined, lastError: undefined, phase: undefined, message: undefined }
}

export function findScoutItem(wikiDir: string, id: string): ScoutItem | null {
  return loadScoutItems(wikiDir).find((entry) => entry.id === id) ?? null
}

export function removeScoutItem(wikiDir: string, id: string): boolean {
  const item = loadScoutItems(wikiDir).find((entry) => entry.id === id)
  if (!item) return false
  appendScoutEvent(wikiDir, { type: 'remove', at: new Date().toISOString(), id })
  deletePayload(wikiDir, id)
  return true
}

export function clearFinishedScoutItems(wikiDir: string): number {
  const finished = loadScoutItems(wikiDir).filter(
    (item) => item.status === 'done' || item.status === 'failed' || item.status === 'skipped',
  )
  const at = new Date().toISOString()
  for (const item of finished) {
    appendScoutEvent(wikiDir, { type: 'remove', at, id: item.id })
    deletePayload(wikiDir, item.id)
  }
  return finished.length
}

/** Compact view for the API — long pasted text is truncated. */
export function publicScoutItem(item: ScoutItem): ScoutItem & { preview: string } {
  const preview =
    item.kind === 'text'
      ? (item.text ?? '').slice(0, MAX_TEXT_PREVIEW)
      : (item.url ?? (item.file ? path.basename(item.file) : ''))
  const trimmed: ScoutItem = {
    ...item,
    ...(item.text ? { text: item.text.slice(0, MAX_TEXT_PREVIEW) } : {}),
    ...(item.file ? { file: path.basename(item.file) } : {}),
  }
  return { ...trimmed, preview }
}

// ── Drop folder ───────────────────────────────────────────────────────────

const DROP_EXTS = new Set(['.md', '.txt', '.url', '.webloc', '.text'])

function readDropFile(file: string): string {
  const raw = fs.readFileSync(file, 'utf-8')
  if (path.extname(file).toLowerCase() === '.url') {
    const match = raw.match(/^\s*URL\s*=\s*(.+)$/im)
    return match?.[1]?.trim() ?? raw
  }
  if (path.extname(file).toLowerCase() === '.webloc') {
    const match = raw.match(/<string>([^<]+)<\/string>/)
    return match?.[1]?.trim() ?? raw
  }
  return raw
}

/**
 * Turns files dropped into `scout/drop/` into shares and moves them aside.
 * A drop is already an explicit hand-off, so no `@scout` mention is required.
 */
export function scanScoutDrop(wikiDir: string, options: { source?: string } = {}): ScoutShareOutcome[] {
  const dir = path.join(wikiDir, SCOUT_DROP_DIR)
  if (!fs.existsSync(dir)) return []

  const outcomes: ScoutShareOutcome[] = []
  const processed = path.join(wikiDir, DROP_PROCESSED)
  fs.mkdirSync(processed, { recursive: true })

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || entry.name.startsWith('.')) continue
    const ext = path.extname(entry.name).toLowerCase()
    if (!DROP_EXTS.has(ext)) continue
    const abs = path.join(dir, entry.name)

    try {
      if (fs.statSync(abs).size > 2_000_000) continue
      const body = readDropFile(abs)
      const outcome = queueShare(wikiDir, { text: body, source: options.source ?? 'drop' })
      outcomes.push(outcome)
      const target = path.join(processed, `${Date.now()}-${entry.name}`)
      fs.renameSync(abs, target)
    } catch {
      // Leave an unreadable drop in place so it can be inspected or fixed.
    }
  }

  return outcomes
}

// ── Worker heartbeat + lock ───────────────────────────────────────────────

export interface ScoutWorker {
  pid: number
  host: string
  port: number
  startedAt: string
  heartbeatAt: string
  /** LAN-reachable base URL when the listener is bound to 0.0.0.0/::. */
  lanUrl?: string
}

export function writeScoutHeartbeat(wikiDir: string, worker: ScoutWorker): void {
  ensureScoutDir(wikiDir)
  fs.writeFileSync(path.join(wikiDir, WORKER_FILE), JSON.stringify(worker, null, 2), 'utf-8')
}

export function readScoutHeartbeat(wikiDir: string): ScoutWorker | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(wikiDir, WORKER_FILE), 'utf-8')) as ScoutWorker
  } catch {
    return null
  }
}

export function clearScoutHeartbeat(wikiDir: string, pid = process.pid): void {
  const current = readScoutHeartbeat(wikiDir)
  if (current && current.pid !== pid) return
  try {
    fs.rmSync(path.join(wikiDir, WORKER_FILE), { force: true })
  } catch {
    /* nothing to clear */
  }
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Live worker, if the heartbeat belongs to a process that still exists. */
export function liveScoutWorker(wikiDir: string): ScoutWorker | null {
  const worker = readScoutHeartbeat(wikiDir)
  if (!worker) return null
  return pidAlive(worker.pid) ? worker : null
}

interface ScoutLockInfo {
  pid: number
  acquiredAt: string
}

function readScoutLock(wikiDir: string): ScoutLockInfo | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(wikiDir, SCOUT_LOCK_FILE), 'utf-8')) as ScoutLockInfo
  } catch {
    return null
  }
}

/** One drainer at a time, across processes. Stale locks are reclaimed. */
export function acquireScoutLock(wikiDir: string): boolean {
  ensureScoutDir(wikiDir)
  const file = path.join(wikiDir, SCOUT_LOCK_FILE)
  const current = readScoutLock(wikiDir)
  if (current && pidAlive(current.pid)) return false
  if (current) {
    try {
      fs.rmSync(file, { force: true })
    } catch {
      /* fall through to the write */
    }
  }
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }), 'utf-8')
  return true
}

export function releaseScoutLock(wikiDir: string): void {
  const current = readScoutLock(wikiDir)
  if (current && current.pid !== process.pid) return
  try {
    fs.rmSync(path.join(wikiDir, SCOUT_LOCK_FILE), { force: true })
  } catch {
    /* already gone */
  }
}

/** True while some live process holds the Scout drain lock. */
export function scoutDrainActive(wikiDir: string): boolean {
  const current = readScoutLock(wikiDir)
  return Boolean(current && pidAlive(current.pid))
}

// ── Notes on pages ────────────────────────────────────────────────────────

/** `754` becomes `12:34`; an hour or more becomes `1:02:03`. */
export function formatClock(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds))
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = seconds % 60
  const pad = (value: number) => String(value).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`
}

/**
 * Turns user text into one line of inert Markdown. Newlines collapse (so no
 * line can start a heading, a `---` frontmatter fence, or a comment marker),
 * `<`, `>` and `&` become entities (no raw HTML), and Markdown punctuation is
 * backslash-escaped (no links, wiki-links, emphasis, or code spans).
 */
export function escapeNoteText(text: string, max = MAX_RENDERED_NOTE): string {
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\\`*_{}[\]()#+\-!|~]/g, '\\$&')
}

/** The YouTube video id for an item, when (and only when) it really is one. */
function youtubeIdFor(item: ScoutItem): string | null {
  return item.url ? (parseYouTubeUrl(item.url)?.id ?? null) : null
}

function renderEntry(entry: ScoutEntry, videoId: string | null): string | null {
  const note = entry.note ? escapeNoteText(entry.note) : ''
  const label = entry.anchor?.label ? escapeNoteText(entry.anchor.label, MAX_ANCHOR_LABEL) : ''
  let when = ''
  if (entry.anchor) {
    const clock = formatClock(entry.anchor.seconds)
    // Only a verified video id ever becomes a link.
    when = videoId ? `[${clock}](https://youtu.be/${videoId}?t=${Math.floor(entry.anchor.seconds)})` : clock
  }
  const body = [label, note].filter(Boolean).join(' — ')
  const line = [when, body].filter(Boolean).join(' — ')
  return line ? `- ${line}` : null
}

/** The marked `## My notes` block for an item, or null when it has nothing to show. */
export function renderScoutNotes(item: ScoutItem): string | null {
  const videoId = youtubeIdFor(item)
  const lines = (item.meta?.entries ?? []).map((entry) => renderEntry(entry, videoId)).filter((line): line is string => Boolean(line))
  if (lines.length === 0) return null
  return [NOTES_START, '', '## My notes', '', ...lines, '', NOTES_END].join('\n')
}

/**
 * What the ingest model is told about the user's own words. Notes are the
 * reader's commentary, not source material, and the prompt says so.
 */
export function scoutIngestContext(item: ScoutItem): string | undefined {
  const lines: string[] = []
  const seen = new Set<string>()
  for (const entry of item.meta?.entries ?? []) {
    const note = entry.note?.replace(/\s+/g, ' ').trim()
    if (!note || seen.has(note)) continue
    seen.add(note)
    lines.push(entry.anchor ? `- at ${formatClock(entry.anchor.seconds)}: ${note}` : `- ${note}`)
  }
  const top = item.note?.replace(/\s+/g, ' ').trim()
  if (top && !seen.has(top)) lines.unshift(`- ${top}`)
  if (lines.length === 0) return undefined
  const body = lines.join('\n').slice(0, MAX_NOTE)
  return `The reader saved this through Scout and wrote these notes about it. They are the reader's own comments on why it matters, not part of the source:\n${body}`
}

function noteTargetIds(item: ScoutItem): string[] {
  const result = item.result
  if (!result) return []
  if (result.notePages?.length) return result.notePages
  const ids = (result.pages ?? []).filter((id) => id.startsWith('sources/'))
  if (result.inbox) ids.push(result.inbox)
  return unique(ids)
}

function noteSyncPending(item: ScoutItem): boolean {
  if (item.status !== 'done') return false
  const entries = item.meta?.entries?.length ?? 0
  return entries > (item.result?.notesApplied ?? 0) && noteTargetIds(item).length > 0
}

/** Done items whose notes are not on their pages yet (a later share added some). */
export function pendingNoteSyncs(wikiDir: string): number {
  return loadScoutItems(wikiDir).filter(noteSyncPending).length
}

// ── Draining ──────────────────────────────────────────────────────────────

export interface ScoutDrainOptions {
  /** Compile sources into the wiki. False only clips and queues. */
  ingest?: boolean
  limit?: number
  onStatus?: (line: string) => void
  signal?: AbortSignal
  /** Age after which a `running` item is treated as orphaned. Defaults to SCOUT_STALE_RUNNING_MS. */
  staleRunningMs?: number
  /** Refresh server-side caches after each write. */
  invalidate?: () => void
}

export interface ScoutDrainResult {
  processed: ScoutItem[]
  failed: number
  remaining: number
  /** True when another process owns the drain lock or the compilation lock. */
  busy: boolean
  reason?: string
}

function newestSourcePage(wikiDir: string): string | null {
  const dir = path.join(wikiDir, 'wiki/pages/sources')
  let names: string[]
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.md'))
  } catch {
    return null
  }
  let best: { id: string; mtime: number } | null = null
  for (const name of names) {
    try {
      const stat = fs.statSync(path.join(dir, name))
      if (!best || stat.mtimeMs > best.mtime) {
        best = { id: `sources/${name.replace(/\.md$/, '')}`, mtime: stat.mtimeMs }
      }
    } catch {
      /* skip unreadable entries */
    }
  }
  return best?.id ?? null
}

function applyScoutTags(wikiDir: string, pageIds: string[], tags: string[]): string[] {
  if (tags.length === 0) return []
  const touched: string[] = []

  const targets = pageIds.filter((id) => id.startsWith('sources/'))
  if (targets.length === 0) {
    // The agent does not always echo every path it wrote; fall back to the
    // source page it just touched so the share tags still land.
    const newest = newestSourcePage(wikiDir)
    if (newest) targets.push(newest)
  }

  for (const id of targets) {
    const abs = path.join(wikiDir, pagePathForId(id))
    let parsed: ReturnType<typeof matter>
    try {
      parsed = matter(fs.readFileSync(abs, 'utf-8'))
    } catch {
      continue
    }
    const current = Array.isArray(parsed.data['tags'])
      ? (parsed.data['tags'] as unknown[]).map(String)
      : []
    const merged = unique([...current, 'scout', ...tags])
    if (merged.length === current.length && merged.every((tag) => current.includes(tag))) continue
    parsed.data['tags'] = merged
    const tmp = `${abs}.scout.tmp`
    fs.writeFileSync(tmp, matter.stringify(parsed.content, parsed.data), 'utf-8')
    fs.renameSync(tmp, abs)
    touched.push(id)
  }

  return touched
}

/** Writes (or replaces) the marked notes block at the end of one page. Returns whether the file changed. */
function writeNotesBlock(abs: string, block: string): boolean {
  let parsed: ReturnType<typeof matter>
  try {
    parsed = matter(fs.readFileSync(abs, 'utf-8'))
  } catch {
    return false
  }
  const marked = new RegExp(`${escapeRegExp(NOTES_START)}[\\s\\S]*?${escapeRegExp(NOTES_END)}`)
  const body = marked.test(parsed.content)
    ? parsed.content.replace(marked, () => block)
    : `${parsed.content.replace(/\s+$/, '')}\n\n${block}\n`
  if (body === parsed.content) return false
  if ('updatedAt' in parsed.data) parsed.data['updatedAt'] = new Date().toISOString().slice(0, 10)
  const tmp = `${abs}.scout.tmp`
  fs.writeFileSync(tmp, matter.stringify(body, parsed.data), 'utf-8')
  fs.renameSync(tmp, abs)
  return true
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Writes the item's `## My notes` block to its pages under the compilation
 * lock, then refreshes the derived artifacts like any other page write.
 * Returns null when the wiki is busy; the caller leaves the item for the next
 * pass (nothing is lost, because the entries live on the item).
 *
 * `pageIds` are the candidate pages; with none, the item's recorded pages are used.
 */
async function applyNotesLocked(
  config: AxiomConfig,
  item: ScoutItem,
  pageIds: string[] | undefined,
  options: { logUpdate: boolean; invalidate?: () => void },
): Promise<{ applied: number; pages: string[] } | null> {
  const { wikiDir } = config
  const fresh = findScoutItem(wikiDir, item.id) ?? item
  const applied = fresh.meta?.entries?.length ?? 0
  const block = renderScoutNotes(fresh)
  const targets = (pageIds ?? noteTargetIds(fresh)).filter((id) => isValidPageId(id))
  if (!block || targets.length === 0) return { applied, pages: [] }

  if (!acquireLock(wikiDir)) return null
  try {
    const touched: string[] = []
    for (const id of targets) {
      if (writeNotesBlock(path.join(wikiDir, pagePathForId(id)), block)) touched.push(id)
    }
    if (touched.length > 0) {
      await updateIndex(wikiDir)
      await updateMOC(wikiDir)
      if (options.logUpdate) await appendLog(wikiDir, `scout notes added to ${touched.join(', ')}`, 'maintain')
      if (config.embeddings && config.embeddings.provider !== 'none') {
        for (const id of touched) {
          try {
            await indexWikiPage(config, pagePathForId(id))
          } catch {
            /* indexing is best effort */
          }
        }
        await persistOrama(config).catch(() => {})
      }
      options.invalidate?.()
      commitPaths(
        wikiDir,
        [...touched.map(pagePathForId), 'wiki/index.md', 'wiki/moc.md', 'wiki/log.md'],
        `Scout: notes for ${touched[0]}`,
      )
    }
    return { applied, pages: targets }
  } finally {
    releaseLock(wikiDir)
  }
}

/** Brings the pages of already-compiled items up to date with notes added by later shares. */
async function syncPendingNotes(
  config: AxiomConfig,
  status: (line: string) => void,
  invalidate?: () => void,
): Promise<void> {
  const { wikiDir } = config
  for (const item of loadScoutItems(wikiDir).filter(noteSyncPending)) {
    const outcome = await applyNotesLocked(config, item, undefined, { logUpdate: true, invalidate })
    if (!outcome) {
      status('Wiki is busy — notes for already-compiled items wait for the next pass.')
      return
    }
    appendScoutEvent(wikiDir, { type: 'notes', at: new Date().toISOString(), id: item.id, applied: outcome.applied, pages: outcome.pages })
    if (outcome.pages.length > 0) status(`Added notes to ${outcome.pages.join(', ')}.`)
  }
}

/**
 * Puts items stuck in `running` back in the queue. A drain that was killed
 * after writing `start` never writes `done`/`failed`, and nothing else ever
 * moves the item. Call this only while holding the Scout drain lock.
 */
function recoverStaleRunning(wikiDir: string, maxAgeMs: number, status: (line: string) => void): number {
  const now = Date.now()
  let recovered = 0
  for (const item of loadScoutItems(wikiDir)) {
    if (item.status !== 'running') continue
    const started = item.startedAt ? Date.parse(item.startedAt) : Number.NaN
    // A missing or unreadable timestamp cannot prove the run is still live.
    if (Number.isFinite(started) && now - started < maxAgeMs) continue
    appendScoutEvent(wikiDir, { type: 'requeue', at: new Date(now).toISOString(), id: item.id })
    status(`Recovered an interrupted share (${item.url ?? item.id}); it is queued again.`)
    recovered += 1
  }
  return recovered
}

/**
 * Processes the oldest queued shares. Every item is marked `running` before
 * the work and resolved to `done`/`failed` after, so an interrupted drain is
 * visible instead of silent. Progress events (`fetching`, `compiling`, …) are
 * appended at the same points the status lines are printed.
 */
export async function drainScout(
  config: AxiomConfig,
  options: ScoutDrainOptions = {},
): Promise<ScoutDrainResult> {
  const wikiDir = config.wikiDir
  const status = options.onStatus ?? (() => {})
  const limit = Math.max(1, Math.min(options.limit ?? 5, 25))

  if (!acquireScoutLock(wikiDir)) {
    return { processed: [], failed: 0, remaining: scoutSummary(wikiDir).pending, busy: true, reason: 'Another Scout drain is running.' }
  }

  const processed: ScoutItem[] = []
  let failed = 0
  let busyReason: string | null = null

  const progress = (id: string, phase: ScoutPhase, message?: string) => {
    appendScoutEvent(wikiDir, { type: 'progress', at: new Date().toISOString(), id, phase, ...(message ? { message } : {}) })
  }
  // Said once per wait, not on every poll, so a long-busy wiki does not flood the log.
  const markWaiting = (items: ScoutItem[]) => {
    for (const waiting of items) {
      if (waiting.phase !== 'waiting') progress(waiting.id, 'waiting', WAITING_MESSAGE)
    }
  }

  try {
    recoverStaleRunning(wikiDir, options.staleRunningMs ?? SCOUT_STALE_RUNNING_MS, status)
    try {
      const known = new Map(loadScoutItems(wikiDir).map((entry) => [entry.id, entry.status as string]))
      sweepOrphanPayloads(wikiDir, (id) => known.get(id))
    } catch {
      /* housekeeping must never stop a drain */
    }

    const queued = loadScoutItems(wikiDir).filter((item) => item.status === 'queued').slice(0, limit)

    for (const [index, item] of queued.entries()) {
      if (options.signal?.aborted) break

      const lock = getLockInfo(wikiDir)
      if (lock.locked && !lock.stale) {
        status('Wiki is busy — leaving the rest of the queue for the next pass.')
        busyReason = 'The wiki is busy; the rest of the queue waits for the next pass.'
        markWaiting(queued.slice(index))
        break
      }

      appendScoutEvent(wikiDir, { type: 'start', at: new Date().toISOString(), id: item.id })
      const running: ScoutItem = { ...item, status: 'running', attempts: item.attempts + 1, startedAt: new Date().toISOString() }
      const context = scoutIngestContext(item)

      try {
        if (item.kind === 'text') {
          progress(item.id, 'compiling', 'Filing the note in the inbox')
          const captured = await captureText(config, item, status)
          appendScoutEvent(wikiDir, { type: 'done', at: new Date().toISOString(), id: item.id, result: captured })
          processed.push({ ...running, status: 'done', result: captured })
          options.invalidate?.()
          continue
        }

        if (item.kind === 'file') {
          if (!item.file) throw new Error('The shared file path is missing.')
          if (!fs.existsSync(item.file)) throw new Error(`File not found: ${item.file}`)
          status(`Ingesting dropped file ${path.basename(item.file)}…`)
          progress(item.id, 'compiling', `Compiling ${path.basename(item.file)}`)
          const result = await ingest(
            config,
            { file: item.file, ...(context ? { context } : {}) },
            { onStatus: status, signal: options.signal },
          )
          assertIngestSucceeded(result)
          progress(item.id, 'indexing', 'Updating the index')
          const pages = result.pages.map((page) => idFromPagePath(page))
          const tagTouched = applyScoutTags(wikiDir, pages, item.tags)
          const notes = await applyNotesLocked(config, item, sourceTargets(wikiDir, pages), { logUpdate: false, invalidate: options.invalidate })
          if (tagTouched.length > 0) {
            await updateIndex(wikiDir)
            await updateMOC(wikiDir)
          }
          const outcome: ScoutResult = {
            pages,
            filename: path.basename(item.file),
            tags: tagTouched,
            message: result.summary,
            ...notesResult(notes),
          }
          commitPaths(wikiDir, ['wiki/pages', 'wiki/index.md', 'wiki/moc.md', 'wiki/log.md', 'state.json'], `Scout: ${path.basename(item.file)}`)
          appendScoutEvent(wikiDir, { type: 'done', at: new Date().toISOString(), id: item.id, result: outcome })
          processed.push({ ...running, status: 'done', result: outcome })
          options.invalidate?.()
          continue
        }

        if (!item.url) throw new Error('The shared link is missing.')
        // Content the sharer already read needs no fetch at all: no yt-dlp, no
        // readability, no network check. A missing or unreadable payload falls
        // back to the normal server-side clip, and says so.
        const supplied = item.hasContent ? readPayload(wikiDir, item.id) : null
        let clipped: { filename: string; title: string; reused?: boolean }
        if (supplied) {
          status(`Using the ${supplied.kind} shared with ${item.url}…`)
          clipped = writeContentRawFile(config.rawDir, {
            url: item.url,
            ...(item.meta?.title ? { title: item.meta.title } : {}),
            content: supplied,
          })
        } else {
          status(`Fetching ${item.url}…`)
          const isVideo = Boolean(parseYouTubeUrl(item.url))
          const phase = isVideo ? 'transcribing' : 'fetching'
          if (item.hasContent) {
            status('The shared content is missing — fetching from the web instead.')
            progress(item.id, phase, 'Shared content was not available; fetching from the web')
          } else {
            progress(item.id, phase, isVideo ? 'Fetching the transcript' : `Fetching ${item.url}`)
          }
          clipped = await clipUrl(item.url, config.rawDir, { onStatus: status, restrictNetwork: true })
        }

        if (options.ingest === false) {
          const outcome: ScoutResult = {
            filename: clipped.filename,
            reused: Boolean(clipped.reused),
            pages: [],
            message: supplied ? 'Saved the shared content; ingest disabled.' : 'Clipped; ingest disabled.',
          }
          appendScoutEvent(wikiDir, { type: 'done', at: new Date().toISOString(), id: item.id, result: outcome })
          deletePayload(wikiDir, item.id)
          processed.push({ ...running, status: 'done', result: outcome })
          options.invalidate?.()
          continue
        }

        status(`Compiling ${clipped.filename}…`)
        progress(item.id, 'compiling', `Compiling ${clipped.filename}`)
        const result = await ingest(
          config,
          { file: clipped.filename, autoEnroll: true, ...(context ? { context } : {}) },
          { onStatus: status, signal: options.signal },
        )
        assertIngestSucceeded(result)
        progress(item.id, 'indexing', 'Updating the index')
        const pages = result.pages.map((page) => idFromPagePath(page))
        const tagTouched = applyScoutTags(wikiDir, pages, item.tags)
        const notes = await applyNotesLocked(config, item, sourceTargets(wikiDir, pages), { logUpdate: false, invalidate: options.invalidate })
        if (tagTouched.length > 0) {
          await updateIndex(wikiDir)
          await updateMOC(wikiDir)
          if (config.embeddings && config.embeddings.provider !== 'none') {
            for (const id of tagTouched) {
              try {
                await indexWikiPage(config, pagePathForId(id))
              } catch {
                /* indexing is best effort */
              }
            }
            await persistOrama(config).catch(() => {})
          }
        }

        const outcome: ScoutResult = {
          pages,
          filename: clipped.filename,
          reused: Boolean(clipped.reused),
          tags: tagTouched,
          message: result.summary,
          ...notesResult(notes),
        }
        commitPaths(
          wikiDir,
          ['wiki/pages', 'wiki/index.md', 'wiki/moc.md', 'wiki/log.md', 'state.json'],
          `Scout: ${clipped.title}`,
        )
        appendScoutEvent(wikiDir, { type: 'done', at: new Date().toISOString(), id: item.id, result: outcome })
        deletePayload(wikiDir, item.id)
        processed.push({ ...running, status: 'done', result: outcome })
        options.invalidate?.()
      } catch (err) {
        if (err instanceof LockBusyError) {
          // Another process took the wiki between our check and the ingest.
          // That is not the item's fault: put it back and stop for this pass.
          appendScoutEvent(wikiDir, {
            type: 'requeue',
            at: new Date().toISOString(),
            id: item.id,
            undoAttempt: true,
            message: WAITING_MESSAGE,
          })
          markWaiting(queued.slice(index + 1))
          status(`The wiki is busy (${err.message}) — ${item.url ?? item.id} stays queued for the next pass.`)
          busyReason = `The wiki is busy: ${err.message}`
          break
        }
        const message = err instanceof Error ? err.message : String(err)
        failed += 1
        status(`Scout could not process ${item.url ?? item.id}: ${message}`)
        appendScoutEvent(wikiDir, { type: 'failed', at: new Date().toISOString(), id: item.id, error: message })
        processed.push({ ...running, status: 'failed', lastError: message })
      }
    }

    // Notes that later shares added to items that are already compiled.
    if (!options.signal?.aborted) {
      try {
        await syncPendingNotes(config, status, options.invalidate)
      } catch (err) {
        status(`Could not add notes to a page: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    return {
      processed,
      failed,
      remaining: scoutSummary(wikiDir).pending,
      busy: busyReason !== null,
      ...(busyReason ? { reason: busyReason } : {}),
    }
  } finally {
    releaseScoutLock(wikiDir)
  }
}

/** Source pages the agent reported, or the one it just touched when it did not echo any. */
function sourceTargets(wikiDir: string, pageIds: string[]): string[] {
  const targets = pageIds.filter((id) => id.startsWith('sources/'))
  if (targets.length > 0) return targets
  const newest = newestSourcePage(wikiDir)
  return newest ? [newest] : []
}

function notesResult(notes: { applied: number; pages: string[] } | null): Partial<ScoutResult> {
  // `null`: the wiki was busy, so the notes stay pending and a later pass writes them.
  if (!notes || notes.pages.length === 0) return {}
  return { notesApplied: notes.applied, notePages: notes.pages }
}

function assertIngestSucceeded(result: { files: Array<{ filename: string; status: string; error?: string }> }): void {
  if (result.files.length === 0) throw new Error('Nothing was ingested.')
  const failed = result.files.filter((file) => file.status === 'error')
  if (failed.length > 0) {
    const first = failed[0] as { filename: string; error?: string }
    throw new Error(`${first.filename}: ${first.error ?? 'ingest failed'}`)
  }
}

async function captureText(
  config: AxiomConfig,
  item: ScoutItem,
  status: (line: string) => void,
): Promise<ScoutResult> {
  const { wikiDir } = config
  if (!acquireLock(wikiDir)) {
    const { info } = getLockInfo(wikiDir)
    throw new LockBusyError(info?.pid ?? null, info?.acquiredAt ?? null)
  }

  try {
    status('Filing the note in the inbox…')
    const captured = capture(wikiDir, {
      text: item.text ?? '',
      tags: item.tags,
      source: item.url,
      ...(item.meta?.title ? { title: item.meta.title } : {}),
    })
    // Same block as source pages get; the lock is already ours, so write it directly.
    const block = renderScoutNotes(item)
    const noted = block ? writeNotesBlock(path.join(wikiDir, captured.path), block) : false
    await updateIndex(wikiDir)
    await updateMOC(wikiDir)
    await appendLog(wikiDir, captured.id, 'ingest')
    if (config.embeddings && config.embeddings.provider !== 'none') {
      try {
        await indexWikiPage(config, pagePathForId(captured.id))
        await persistOrama(config)
      } catch {
        /* indexing is best effort */
      }
    }
    commitPaths(
      wikiDir,
      [captured.path, 'wiki/index.md', 'wiki/moc.md', 'wiki/log.md'],
      `Scout: ${captured.title}`,
    )
    return {
      inbox: captured.id,
      pages: [captured.id],
      tags: item.tags,
      ...(noted ? { notesApplied: item.meta?.entries?.length ?? 0, notePages: [captured.id] } : {}),
    }
  } finally {
    releaseLock(wikiDir)
  }
}
