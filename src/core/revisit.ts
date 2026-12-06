import fs from 'fs'
import path from 'path'
import matter from 'gray-matter'

import type { AxiomConfig } from '../config/index.js'
import { PageOpError, idFromPagePath, isValidPageId, pagePathForId } from './page-ops.js'
import { buildWikiSnapshot, type WikiSnapshot } from './snapshot.js'
import { acquireLock, getLockInfo, releaseLock } from './lock.js'
import { appendLog } from './wiki.js'
import { commitPaths } from './git.js'
import { parseYouTubeUrl } from './youtube.js'

/**
 * Revisit: lightweight spaced resurfacing of wiki pages.
 *
 * A captured video or article is easy to forget. A page opts in by carrying a
 * `revisit` block in its frontmatter:
 *
 *   revisit:
 *     next: "2026-12-07"   # the date it is next due (local calendar date)
 *     interval: 3          # the gap, in days, that produced `next`
 *     count: 1             # how many times it has been reviewed
 *     last: "2026-12-04"   # optional, the last review
 *     paused: true         # optional, keeps it out of the queue
 *
 * Everything here is deterministic and LLM-free. The scheduling maths is pure
 * and takes `today` as an argument; the write helpers touch one page's
 * frontmatter and nothing else.
 *
 * Concurrency follows `maintenance.ts`: `applyRevisitOp` and the enrollment
 * helpers are filesystem-only and the caller owns the compilation lock;
 * `runRevisit` is the higher-level entry point that adds the lock, the log
 * line and a scoped commit.
 *
 * A `revisit` change only edits frontmatter. `index.md` and `moc.md` are built
 * from title, summary, category and tags, the semantic index embeds page text,
 * and `state.json` tracks raw sources, so none of them needs refreshing.
 */

// ── Scheduling ─────────────────────────────────────────────────────────────

/** The spacing ladder, in days. A review moves a page up or down it. */
export const REVISIT_LADDER = [1, 3, 7, 14, 30, 60, 120, 240] as const

export type RevisitRating = 'again' | 'good' | 'easy'

export const REVISIT_RATINGS: readonly RevisitRating[] = ['again', 'good', 'easy']

/** Longest interval or snooze that is stored. */
export const MAX_REVISIT_DAYS = 3650
export const MAX_SNOOZE_DAYS = 365
export const DEFAULT_DAILY_LIMIT = 10

export interface RevisitState {
  /** Local calendar date (`YYYY-MM-DD`) the page is next due. */
  next: string
  /** The gap in days that produced `next`. */
  interval: number
  /** Completed reviews. */
  count: number
  /** Local calendar date of the last review. */
  last?: string
  /** A paused page stays scheduled but never appears in the queue. */
  paused?: boolean
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const MS_PER_DAY = 86_400_000

/** The user's local calendar date. Never `toISOString()`, which is UTC. */
export function localDate(date: Date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function isValidDate(value: string): boolean {
  const match = DATE_RE.exec(value)
  if (!match) return false
  const [, y, m, d] = match
  const time = Date.UTC(Number(y), Number(m) - 1, Number(d))
  return localDateFromUtc(time) === value
}

function localDateFromUtc(time: number): string {
  const date = new Date(time)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`
}

function dayNumber(value: string): number {
  const match = DATE_RE.exec(value)
  if (!match) return Number.NaN
  return Math.round(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) / MS_PER_DAY)
}

/** Adds whole days to a calendar date. Calendar arithmetic, so DST cannot skew it. */
export function addDays(date: string, days: number): string {
  const base = dayNumber(date)
  if (!Number.isFinite(base)) throw new RangeError(`Not a date: ${date}`)
  return localDateFromUtc((base + Math.trunc(days)) * MS_PER_DAY)
}

/** Whole days from `from` to `to`. Negative when `to` is earlier. */
export function daysBetween(from: string, to: string): number {
  return dayNumber(to) - dayNumber(from)
}

function clampInterval(value: number): number {
  if (!Number.isFinite(value)) return REVISIT_LADDER[0]
  return Math.min(Math.max(Math.trunc(value), 1), MAX_REVISIT_DAYS)
}

/**
 * The interval a rating leads to.
 *
 * `again` starts over at the first rung. `good` moves to the next rung above
 * the current interval and `easy` skips one. An interval that sits between two
 * rungs (a custom enrollment, say) counts as the rung below it. The last rung
 * is a ceiling.
 */
export function nextInterval(current: number, rating: RevisitRating): number {
  const first = REVISIT_LADDER[0]
  const last = REVISIT_LADDER.length - 1
  if (rating === 'again') return first

  const safe = Number.isFinite(current) ? current : first
  let rung = 0
  for (let index = 0; index < REVISIT_LADDER.length; index += 1) {
    if ((REVISIT_LADDER[index] as number) <= safe) rung = index
  }
  const step = rating === 'easy' ? 2 : 1
  return REVISIT_LADDER[Math.min(rung + step, last)] as number
}

/** A page enrolled today that first comes back in `days` days. */
export function enrollState(today: string, days = 1): RevisitState {
  const interval = clampInterval(days)
  return { next: addDays(today, interval), interval, count: 0 }
}

/** Applies a review. A paused page that is rated is active again. */
export function rateState(state: RevisitState, rating: RevisitRating, today: string): RevisitState {
  const interval = nextInterval(state.interval, rating)
  return { next: addDays(today, interval), interval, count: state.count + 1, last: today }
}

/** Pushes the due date to `days` from today without touching interval or count. */
export function snoozeState(state: RevisitState, days: number, today: string): RevisitState {
  const clamped = Math.min(Math.max(Math.trunc(Number.isFinite(days) ? days : 1), 1), MAX_SNOOZE_DAYS)
  return { ...state, next: addDays(today, clamped) }
}

export function pauseState(state: RevisitState): RevisitState {
  return { ...state, paused: true }
}

/** Resuming never leaves a page weeks overdue: it comes back due today at the earliest. */
export function resumeState(state: RevisitState, today: string): RevisitState {
  const { paused: _paused, ...rest } = state
  return { ...rest, next: daysBetween(today, rest.next) < 0 ? today : rest.next }
}

// ── Parsing ────────────────────────────────────────────────────────────────

function parseDateValue(value: unknown): string | null {
  if (value instanceof Date) {
    // YAML timestamps without a time are UTC midnight.
    if (Number.isNaN(value.getTime())) return null
    return localDateFromUtc(value.getTime())
  }
  if (typeof value !== 'string') return null
  const text = value.trim()
  const day = /^\d{4}-\d{2}-\d{2}(?:[T ]|$)/.test(text) ? text.slice(0, 10) : text
  return isValidDate(day) ? day : null
}

/**
 * Reads a frontmatter `revisit` value. Anything unusable is ignored: without a
 * valid `next` the page is simply not scheduled, and a bad `interval`, `count`,
 * `last` or `paused` falls back to its default instead of failing the page.
 */
export function parseRevisit(value: unknown): RevisitState | null {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value instanceof Date) return null
  const raw = value as Record<string, unknown>

  const next = parseDateValue(raw['next'])
  if (!next) return null

  const interval =
    typeof raw['interval'] === 'number' && Number.isFinite(raw['interval'])
      ? clampInterval(raw['interval'])
      : REVISIT_LADDER[0]
  const count =
    typeof raw['count'] === 'number' && Number.isFinite(raw['count']) && raw['count'] >= 0
      ? Math.trunc(raw['count'])
      : 0
  const last = parseDateValue(raw['last'])

  const state: RevisitState = { next, interval, count }
  if (last) state.last = last
  if (raw['paused'] === true) state.paused = true
  return state
}

/** The schedule on a raw page, or null when it has none (or its YAML is broken). */
export function readRevisitState(raw: string): RevisitState | null {
  try {
    return parseRevisit((matter(raw).data as Record<string, unknown>)['revisit'])
  } catch {
    return null
  }
}

// ── Frontmatter surgery ────────────────────────────────────────────────────

function renderRevisitBlock(state: RevisitState): string[] {
  const lines = [
    'revisit:',
    `  next: "${state.next}"`,
    `  interval: ${state.interval}`,
    `  count: ${state.count}`,
  ]
  if (state.last) lines.push(`  last: "${state.last}"`)
  if (state.paused) lines.push('  paused: true')
  return lines
}

const FRONTMATTER_RE = /^(---[ \t]*\r?\n)([\s\S]*?)(\r?\n---[ \t]*)(\r?\n|$)/

/**
 * Replaces, adds or removes the `revisit` block in a page's frontmatter as text
 * so every other key, comment, quote style and the body stay byte-for-byte.
 * Returns null when the page cannot be edited safely.
 */
export function setRevisitInRaw(raw: string, state: RevisitState | null): string | null {
  const eol = raw.includes('\r\n') ? '\r\n' : '\n'
  const match = FRONTMATTER_RE.exec(raw)

  if (!match) {
    if (raw.startsWith('---')) return null // a fence we cannot make sense of
    if (!state) return raw
    return ['---', ...renderRevisitBlock(state), '---', ''].join(eol) + raw
  }

  const [whole, open, fm, close, tail] = match as unknown as [string, string, string, string, string]
  const lines = fm.split(/\r?\n/)
  const start = lines.findIndex((line) => /^revisit\s*:/.test(line))

  let edited: string[]
  if (start === -1) {
    if (!state) return raw
    edited = [...lines, ...renderRevisitBlock(state)]
  } else {
    // The block runs until the next line that starts a new top-level key.
    let end = start + 1
    while (end < lines.length) {
      const line = lines[end] as string
      if (line.trim() !== '' && !/^\s/.test(line)) break
      end += 1
    }
    while (end - 1 > start && (lines[end - 1] as string).trim() === '') end -= 1
    edited = [
      ...lines.slice(0, start),
      ...(state ? renderRevisitBlock(state) : []),
      ...lines.slice(end),
    ]
  }

  const rebuilt = open + edited.join(eol) + close + tail
  return rebuilt + raw.slice(whole.length)
}

function sameState(a: RevisitState | null, b: RevisitState | null): boolean {
  if (!a || !b) return a === b
  return (
    a.next === b.next &&
    a.interval === b.interval &&
    a.count === b.count &&
    a.last === b.last &&
    Boolean(a.paused) === Boolean(b.paused)
  )
}

/** Writes the new schedule, but only after checking nothing else in the page moved. */
function composeRevisit(raw: string, state: RevisitState | null): string {
  const next = setRevisitInRaw(raw, state)
  if (next === null) throw new PageOpError('This page’s frontmatter is malformed, so it was left alone.', 422)

  try {
    const before = matter(raw)
    const after = matter(next)
    const { revisit: _before, ...beforeRest } = before.data as Record<string, unknown>
    const { revisit: _after, ...afterRest } = after.data as Record<string, unknown>
    const intact =
      after.content === before.content &&
      JSON.stringify(afterRest) === JSON.stringify(beforeRest) &&
      sameState(parseRevisit((after.data as Record<string, unknown>)['revisit']), state)
    if (!intact) throw new Error('verification failed')
  } catch {
    throw new PageOpError('Could not update the schedule safely, so the page was left alone.', 422)
  }
  return next
}

function writeAtomic(abs: string, content: string): void {
  const tmp = `${abs}.tmp`
  fs.writeFileSync(tmp, content, 'utf-8')
  fs.renameSync(tmp, abs)
}

// ── Operations (filesystem only, the caller holds the lock) ───────────────

export type RevisitOp =
  | { type: 'rate'; id: string; rating: RevisitRating }
  | { type: 'snooze'; id: string; days: number }
  | { type: 'pause'; id: string }
  | { type: 'resume'; id: string }
  | { type: 'enroll'; id: string; days?: number }
  | { type: 'unenroll'; id: string }

export interface RevisitChange {
  id: string
  /** The schedule after the operation; null when the page is not scheduled. */
  state: RevisitState | null
  /** False when the page already matched (for example, enrolling twice). */
  changed: boolean
  /** A short phrase for the log and commit message, such as `rate good`. */
  summary: string
}

function opSummary(op: RevisitOp): string {
  switch (op.type) {
    case 'rate':
      return `rate ${op.rating}`
    case 'snooze':
      return `snooze ${Math.trunc(op.days)}d`
    case 'enroll':
      return 'enroll'
    default:
      return op.type
  }
}

/** Applies one operation to one page and writes it. Throws `PageOpError`. */
export function applyRevisitOp(wikiDir: string, op: RevisitOp, today: string = localDate()): RevisitChange {
  if (!isValidPageId(op.id)) throw new PageOpError('Page id must look like “category/slug”.')
  const abs = path.join(wikiDir, pagePathForId(op.id))
  if (!fs.existsSync(abs)) throw new PageOpError(`No wiki page at “${op.id}”.`, 404)

  const raw = fs.readFileSync(abs, 'utf-8')
  const current = readRevisitState(raw)
  const summary = opSummary(op)

  const requireScheduled = (): RevisitState => {
    if (!current) {
      throw new PageOpError(`“${op.id}” is not scheduled for revisit. Enroll it first.`, 409)
    }
    return current
  }

  let target: RevisitState | null
  switch (op.type) {
    case 'enroll':
      target = current ?? enrollState(today, op.days ?? 1)
      break
    case 'unenroll':
      target = null
      break
    case 'rate':
      if (!REVISIT_RATINGS.includes(op.rating)) throw new PageOpError('Rating must be again, good, or easy.')
      target = rateState(requireScheduled(), op.rating, today)
      break
    case 'snooze':
      if (!Number.isFinite(op.days) || op.days < 1) throw new PageOpError('Snooze needs a number of days, 1 or more.')
      target = snoozeState(requireScheduled(), op.days, today)
      break
    case 'pause':
      target = current?.paused ? current : pauseState(requireScheduled())
      break
    case 'resume': {
      const scheduled = requireScheduled()
      target = scheduled.paused ? resumeState(scheduled, today) : scheduled
      break
    }
  }

  // An unenroll of a page that carries an unreadable block still strips it.
  const hasBlock = /^revisit\s*:/m.test(frontmatterOf(raw))
  const changed = op.type === 'unenroll' ? current !== null || hasBlock : !sameState(current, target)
  if (!changed) return { id: op.id, state: current, changed: false, summary }

  writeAtomic(abs, composeRevisit(raw, target))
  return { id: op.id, state: target, changed: true, summary }
}

export function enrollPage(
  wikiDir: string,
  id: string,
  options: { days?: number; today?: string } = {},
): RevisitChange {
  return applyRevisitOp(wikiDir, { type: 'enroll', id, days: options.days }, options.today)
}

// ── Auto-enrollment and ingest safety ──────────────────────────────────────

export interface ResolvedRevisitConfig {
  autoEnroll: boolean
  dailyLimit: number
}

export function resolveRevisitConfig(config: Pick<AxiomConfig, 'revisit'> | null | undefined): ResolvedRevisitConfig {
  const raw = config?.revisit
  const limit = raw?.dailyLimit
  return {
    autoEnroll: raw?.autoEnroll !== false,
    dailyLimit:
      typeof limit === 'number' && Number.isFinite(limit)
        ? Math.min(Math.max(Math.trunc(limit), 1), 100)
        : DEFAULT_DAILY_LIMIT,
  }
}

function walkMarkdown(dir: string): string[] {
  const files: string[] = []
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return files
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) files.push(...walkMarkdown(full))
    else if (entry.name.endsWith('.md')) files.push(full)
  }
  return files
}

/**
 * Enrolls the source pages compiled from one raw file. Pages that already carry
 * a `revisit` key (even one that does not parse) are left alone, so a re-ingest
 * never resets a schedule. Filesystem-only: the caller holds the compilation
 * lock. Best effort and quiet; a page it cannot edit is skipped.
 *
 * Returns the ids it enrolled. `fallbackIds` covers an agent that wrote the
 * page without listing the raw file in `sources`.
 */
export function autoEnrollSources(
  config: AxiomConfig,
  filename: string,
  options: { today?: string; fallbackIds?: string[] } = {},
): string[] {
  if (!resolveRevisitConfig(config).autoEnroll) return []
  const today = options.today ?? localDate()
  const dir = path.join(config.wikiDir, 'wiki/pages/sources')

  const ids = new Set<string>()
  for (const file of walkMarkdown(dir)) {
    try {
      const data = matter(fs.readFileSync(file, 'utf-8')).data as Record<string, unknown>
      const sources = data['sources']
      if (Array.isArray(sources) && sources.some((entry) => String(entry) === filename)) {
        ids.add(idFromPagePath(path.relative(config.wikiDir, file).split(path.sep).join('/')))
      }
    } catch {
      /* an unreadable page is not a match */
    }
  }
  if (ids.size === 0) {
    for (const id of options.fallbackIds ?? []) if (id.startsWith('sources/')) ids.add(id)
  }

  const enrolled: string[] = []
  for (const id of ids) {
    try {
      const abs = path.join(config.wikiDir, pagePathForId(id))
      if (!fs.existsSync(abs)) continue
      if (/^revisit\s*:/m.test(frontmatterOf(fs.readFileSync(abs, 'utf-8')))) continue
      if (applyRevisitOp(config.wikiDir, { type: 'enroll', id }, today).changed) enrolled.push(id)
    } catch {
      /* best effort */
    }
  }
  return enrolled
}

function frontmatterOf(raw: string): string {
  return FRONTMATTER_RE.exec(raw)?.[2] ?? ''
}

/**
 * Remembers every page's schedule before something rewrites pages (an ingest
 * run). A model that rewrites a source page may drop frontmatter keys it was
 * never told about.
 */
export function captureRevisitStates(wikiDir: string): Map<string, RevisitState> {
  const saved = new Map<string, RevisitState>()
  const root = path.join(wikiDir, 'wiki/pages')
  for (const file of walkMarkdown(root)) {
    try {
      const raw = fs.readFileSync(file, 'utf-8')
      if (!raw.includes('revisit')) continue
      const state = readRevisitState(raw)
      if (state) saved.set(idFromPagePath(path.relative(wikiDir, file).split(path.sep).join('/')), state)
    } catch {
      /* skip */
    }
  }
  return saved
}

/** Puts back schedules that a rewrite dropped. Returns the ids it restored. */
export function restoreRevisitStates(wikiDir: string, saved: Map<string, RevisitState>): string[] {
  const restored: string[] = []
  for (const [id, state] of saved) {
    try {
      const abs = path.join(wikiDir, pagePathForId(id))
      if (!fs.existsSync(abs)) continue
      const raw = fs.readFileSync(abs, 'utf-8')
      if (/^revisit\s*:/m.test(frontmatterOf(raw))) continue
      writeAtomic(abs, composeRevisit(raw, state))
      restored.push(id)
    } catch {
      /* best effort */
    }
  }
  return restored
}

// ── Planning ───────────────────────────────────────────────────────────────

export type RevisitStatus = 'overdue' | 'today' | 'upcoming' | 'paused'

export interface RevisitSource {
  url: string
  kind: 'youtube' | 'web'
  /** For a video: the link at the first moment the reader noted, when there is one. */
  jumpUrl?: string
  jumpLabel?: string
}

export interface RevisitItem {
  id: string
  title: string
  summary: string
  category: string
  tags: string[]
  status: RevisitStatus
  next: string
  interval: number
  count: number
  last?: string
  paused: boolean
  /** Days past `next`; 0 unless the page is overdue. */
  daysOverdue: number
  /** Days until `next`; 0 unless the page is upcoming. */
  daysUntil: number
  /** Raw files the page was compiled from. Only filled for queue items. */
  sources?: string[]
  /** The reader's own `## My notes` text. Only filled for queue items. */
  notes?: string
  /** The link back to the original. Only filled for queue items. */
  source?: RevisitSource
  /** The gap in days each rating would lead to. Only filled for queue items. */
  intervals?: Record<RevisitRating, number>
}

export interface RevisitPlan {
  /** The local date the plan was made for. */
  today: string
  /** Every scheduled page, paused ones included. */
  scheduled: number
  /** Everything due today or earlier, before `limit`. */
  dueCount: number
  overdueCount: number
  dueTodayCount: number
  upcomingCount: number
  pausedCount: number
  /** The cap applied to `due`. */
  dailyLimit: number
  /** Due pages that did not fit under the cap. */
  hidden: number
  /** Most overdue first, then fewest reviews, then id. */
  due: RevisitItem[]
  /** Soonest first. */
  upcoming: RevisitItem[]
  paused: RevisitItem[]
}

export interface PlanOptions {
  /** Cap on `due`. Defaults to the daily limit (10). */
  limit?: number
  /** Cap on `upcoming` and `paused`. Default 20. */
  upcomingLimit?: number
  /** Where raw sources live, to find the original link. */
  rawDir?: string
  snapshot?: WikiSnapshot
}

const MAX_NOTES_CHARS = 2000
const NOTES_MARKED = /<!--\s*scout:notes\s*-->([\s\S]*?)<!--\s*\/scout:notes\s*-->/

/** The reader's `## My notes` text, from Scout's marked block or a hand-written section. */
export function extractMyNotes(body: string): string | undefined {
  let block: string | undefined = NOTES_MARKED.exec(body)?.[1]
  if (block === undefined) {
    const heading = /^##[ \t]+My notes[ \t]*$/im.exec(body)
    if (heading) {
      const rest = body.slice(heading.index + heading[0].length)
      const next = /^#{1,2}[ \t]+\S/m.exec(rest)
      block = next ? rest.slice(0, next.index) : rest
    }
  }
  if (block === undefined) return undefined

  let text = block.replace(/^\s*##[ \t]+My notes[ \t]*$/im, '').trim()
  if (text.length > MAX_NOTES_CHARS) {
    const cut = text.slice(0, MAX_NOTES_CHARS)
    const newline = cut.lastIndexOf('\n')
    text = `${newline > MAX_NOTES_CHARS / 2 ? cut.slice(0, newline) : cut}…`
  }
  return text || undefined
}

function httpUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value.trim())
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null
  } catch {
    return null
  }
}

/** `source_url` from the head of a raw file, without reading a whole transcript. */
function rawSourceUrl(rawDir: string, filename: string): string | null {
  if (filename !== path.basename(filename) || !filename.endsWith('.md')) return null
  let fd: number | null = null
  try {
    fd = fs.openSync(path.join(rawDir, filename), 'r')
    const buffer = Buffer.alloc(4096)
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0)
    const head = buffer.toString('utf-8', 0, read)
    const match = /^source_url:[ \t]*["']?([^\s"']+)/m.exec(head)
    return match ? httpUrl(match[1]) : null
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        /* nothing to do */
      }
    }
  }
}

function clock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = String(total % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`
}

function resolveSource(
  rawDir: string | undefined,
  sources: string[],
  data: Record<string, unknown>,
  notes: string | undefined,
): RevisitSource | undefined {
  let url: string | null = null
  if (rawDir) {
    for (const filename of sources) {
      url = rawSourceUrl(rawDir, filename)
      if (url) break
    }
  }
  url = url ?? httpUrl(data['source_url']) ?? httpUrl(data['url'])
  if (!url) return undefined

  const video = parseYouTubeUrl(url)
  if (!video) return { url, kind: 'web' }

  const source: RevisitSource = { url, kind: 'youtube' }
  // Only a timestamp link for this very video is offered as a jump point.
  const jump = notes ? new RegExp(`https://youtu\\.be/${video.id}\\?t=(\\d+)`).exec(notes) : null
  if (jump?.[1]) {
    const seconds = Number(jump[1])
    source.jumpUrl = `https://youtu.be/${video.id}?t=${seconds}`
    source.jumpLabel = clock(seconds)
  }
  return source
}

function readDetails(
  wikiDir: string,
  rawDir: string | undefined,
  id: string,
): Pick<RevisitItem, 'sources' | 'notes' | 'source'> {
  try {
    const parsed = matter(fs.readFileSync(path.join(wikiDir, pagePathForId(id)), 'utf-8'))
    const data = parsed.data as Record<string, unknown>
    const sources = Array.isArray(data['sources']) ? data['sources'].map(String).slice(0, 10) : []
    const notes = extractMyNotes(parsed.content)
    const source = resolveSource(rawDir, sources, data, notes)
    return { sources, ...(notes ? { notes } : {}), ...(source ? { source } : {}) }
  } catch {
    return { sources: [] }
  }
}

/** Where a schedule stands on a given day. */
export function describeRevisit(
  state: RevisitState,
  today: string,
): { status: RevisitStatus; daysOverdue: number; daysUntil: number } {
  const delta = daysBetween(today, state.next)
  const status: RevisitStatus = state.paused
    ? 'paused'
    : delta < 0
      ? 'overdue'
      : delta === 0
        ? 'today'
        : 'upcoming'
  return { status, daysOverdue: Math.max(0, -delta), daysUntil: Math.max(0, delta) }
}

/**
 * How many pages are due, without reading any page. Cheap enough for every
 * overview request; the desktop shell can use it to decide when to notify.
 */
export function countRevisitDue(snapshot: WikiSnapshot, today: string): { dueCount: number; overdueCount: number } {
  let dueCount = 0
  let overdueCount = 0
  for (const state of snapshot.revisits.values()) {
    const { status } = describeRevisit(state, today)
    if (status === 'overdue') overdueCount += 1
    if (status === 'overdue' || status === 'today') dueCount += 1
  }
  return { dueCount, overdueCount }
}

function compareDue(a: RevisitItem, b: RevisitItem): number {
  return b.daysOverdue - a.daysOverdue || a.count - b.count || a.id.localeCompare(b.id)
}

function compareUpcoming(a: RevisitItem, b: RevisitItem): number {
  return a.next.localeCompare(b.next) || a.count - b.count || a.id.localeCompare(b.id)
}

function clampCount(value: number | undefined, fallback: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(Math.max(Math.trunc(value), 1), max)
}

/** Builds the queue from one snapshot. Reads only the pages it is going to show. */
export function planRevisit(wikiDir: string, today: string, options: PlanOptions = {}): RevisitPlan {
  if (!isValidDate(today)) throw new RangeError(`Not a date: ${today}`)
  const snapshot = options.snapshot ?? buildWikiSnapshot(wikiDir)
  const limit = clampCount(options.limit, DEFAULT_DAILY_LIMIT, 200)
  const upcomingLimit = clampCount(options.upcomingLimit, 20, 200)

  const due: RevisitItem[] = []
  const upcoming: RevisitItem[] = []
  const paused: RevisitItem[] = []

  for (const page of snapshot.pages) {
    const id = idFromPagePath(page.path)
    const state = snapshot.revisits.get(id)
    if (!state) continue

    const { status, daysOverdue, daysUntil } = describeRevisit(state, today)

    const item: RevisitItem = {
      id,
      title: page.title,
      summary: page.summary,
      category: page.category,
      tags: page.tags,
      status,
      next: state.next,
      interval: state.interval,
      count: state.count,
      ...(state.last ? { last: state.last } : {}),
      paused: Boolean(state.paused),
      daysOverdue,
      daysUntil,
    }

    if (status === 'paused') paused.push(item)
    else if (status === 'upcoming') upcoming.push(item)
    else due.push(item)
  }

  due.sort(compareDue)
  upcoming.sort(compareUpcoming)
  paused.sort(compareUpcoming)

  const shown = due.slice(0, limit)
  for (const item of shown) {
    Object.assign(item, readDetails(wikiDir, options.rawDir, item.id), {
      intervals: {
        again: nextInterval(item.interval, 'again'),
        good: nextInterval(item.interval, 'good'),
        easy: nextInterval(item.interval, 'easy'),
      },
    })
  }

  return {
    today,
    scheduled: due.length + upcoming.length + paused.length,
    dueCount: due.length,
    overdueCount: due.filter((item) => item.status === 'overdue').length,
    dueTodayCount: due.filter((item) => item.status === 'today').length,
    upcomingCount: upcoming.length,
    pausedCount: paused.length,
    dailyLimit: limit,
    hidden: due.length - shown.length,
    due: shown,
    upcoming: upcoming.slice(0, upcomingLimit),
    paused: paused.slice(0, upcomingLimit),
  }
}

// ── Digest ─────────────────────────────────────────────────────────────────

export interface DigestOptions {
  format?: 'markdown' | 'json'
  /** Most items listed. Default: the plan's daily limit. */
  maxItems?: number
  /** Soft cap on the output size; items that would pass it are left out. Default 4000. */
  maxChars?: number
  /** Notes are cut to this many characters per item. Default 240. */
  noteChars?: number
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat
}

function dueLabel(item: RevisitItem): string {
  if (item.status === 'overdue') return `${item.daysOverdue} day${item.daysOverdue === 1 ? '' : 's'} overdue`
  return 'due today'
}

function markdownItem(item: RevisitItem, noteChars: number): string {
  const reviewed = item.count === 0 ? 'not reviewed yet' : `reviewed ${item.count}×`
  const lines = [`- **${oneLine(item.title, 120)}** (${item.id}) · ${dueLabel(item)} · ${reviewed}`]
  if (item.summary) lines.push(`  ${oneLine(item.summary, 200)}`)
  if (item.notes) lines.push(`  My notes: ${oneLine(item.notes, noteChars)}`)
  const link = item.source?.jumpUrl ?? item.source?.url
  if (link) lines.push(`  Source: ${link}`)
  return lines.join('\n')
}

/**
 * A short, size-capped summary of what is due. Markdown for reading, JSON for
 * tools. Both stop at `maxItems` and `maxChars` and say how many were left out.
 */
export function renderRevisitDigest(plan: RevisitPlan, options: DigestOptions = {}): string {
  const maxItems = clampCount(options.maxItems, plan.dailyLimit, 200)
  const maxChars = clampCount(options.maxChars, 4000, 100_000)
  const noteChars = clampCount(options.noteChars, 240, 2000)
  const items = plan.due.slice(0, maxItems)

  if (options.format === 'json') {
    const entry = (item: RevisitItem) => ({
      id: item.id,
      title: item.title,
      summary: item.summary,
      status: item.status,
      next: item.next,
      daysOverdue: item.daysOverdue,
      count: item.count,
      tags: item.tags,
      ...(item.notes ? { notes: oneLine(item.notes, noteChars) } : {}),
      ...(item.source ? { source: item.source } : {}),
    })
    let kept = items.map(entry)
    const build = () => ({
      date: plan.today,
      dueCount: plan.dueCount,
      overdueCount: plan.overdueCount,
      shown: kept.length,
      hidden: plan.dueCount - kept.length,
      items: kept,
    })
    while (kept.length > 1 && JSON.stringify(build(), null, 2).length > maxChars) kept = kept.slice(0, -1)
    return JSON.stringify(build(), null, 2)
  }

  const header = `# Revisit · ${plan.today}`
  if (plan.dueCount === 0) return `${header}\n\nNothing to revisit today.\n`

  const overdue = items.filter((item) => item.status === 'overdue')
  const today = items.filter((item) => item.status === 'today')
  const summary =
    `${plan.dueCount} page${plan.dueCount === 1 ? '' : 's'} to revisit` +
    (plan.overdueCount > 0 ? ` (${plan.overdueCount} overdue)` : '') +
    '.'

  let used = header.length + summary.length + 40
  let included = 0
  const sections: Array<{ title: string; blocks: string[] }> = [
    { title: 'Overdue', blocks: [] },
    { title: 'Due today', blocks: [] },
  ]
  for (const [index, group] of [overdue, today].entries()) {
    for (const item of group) {
      const block = markdownItem(item, noteChars)
      if (included > 0 && used + block.length + 1 > maxChars) break
      sections[index]?.blocks.push(block)
      used += block.length + 1
      included += 1
    }
  }

  const parts = [header, '', summary]
  for (const section of sections) {
    if (section.blocks.length === 0) continue
    parts.push('', `## ${section.title}`, '', ...section.blocks)
  }
  const left = plan.dueCount - included
  if (left > 0) parts.push('', `_${left} more waiting. Run \`axiom-wiki revisit\` to see them._`)
  return `${parts.join('\n')}\n`
}

// ── Running an operation ───────────────────────────────────────────────────

export interface RevisitRunOptions {
  today?: string
  /** Refresh read caches after a successful write. */
  onWrite?: () => void
}

export type RevisitRun =
  | { status: 'busy'; pid: number | null }
  | ({ status: 'ok'; committed: boolean } & RevisitChange)

/**
 * Takes the compilation lock, applies one operation, logs it and commits just
 * that page. A live holder (even this process) blocks the write.
 */
export async function runRevisit(
  config: AxiomConfig,
  op: RevisitOp,
  options: RevisitRunOptions = {},
): Promise<RevisitRun> {
  const { wikiDir } = config
  const existing = getLockInfo(wikiDir)
  if (existing.locked) return { status: 'busy', pid: existing.info?.pid ?? null }
  if (!acquireLock(wikiDir)) return { status: 'busy', pid: getLockInfo(wikiDir).info?.pid ?? null }

  try {
    const change = applyRevisitOp(wikiDir, op, options.today)
    if (!change.changed) return { status: 'ok', committed: false, ...change }

    await appendLog(wikiDir, `${change.summary} ${change.id}`, 'revisit')
    options.onWrite?.()
    const committed = commitPaths(
      wikiDir,
      [pagePathForId(change.id), 'wiki/log.md'],
      `Revisit: ${change.summary} ${change.id}`,
    )
    return { status: 'ok', committed, ...change }
  } finally {
    releaseLock(wikiDir)
  }
}

// ── Terminal output and page lookup ────────────────────────────────────────

/** Plain-language listing for the CLI: what is due, what is next. */
export function formatRevisitPlan(plan: RevisitPlan): string {
  const lines: string[] = [`Revisit — ${plan.today}`]

  if (plan.scheduled === 0) {
    lines.push(
      '',
      'Nothing is scheduled for revisit yet.',
      'Pages captured from a link are enrolled automatically. To add one yourself:',
      '  axiom-wiki revisit enroll <page>',
    )
    return lines.join('\n')
  }

  lines.push(
    `  ${plan.dueCount} due${plan.overdueCount > 0 ? ` (${plan.overdueCount} overdue)` : ''} · ` +
      `${plan.upcomingCount} upcoming · ${plan.pausedCount} paused`,
  )

  if (plan.dueCount === 0) {
    lines.push('', 'Nothing to revisit today.')
  } else {
    lines.push('', 'Due')
    for (const item of plan.due) {
      lines.push(`  ${item.id} — ${oneLine(item.title, 100)}`)
      const reviewed = item.count === 0 ? 'not reviewed yet' : `reviewed ${item.count}×`
      lines.push(`    ${dueLabel(item)} · ${reviewed}`)
      if (item.summary) lines.push(`    ${oneLine(item.summary, 160)}`)
      if (item.notes) lines.push(`    My notes: ${oneLine(item.notes, 160)}`)
      const link = item.source?.jumpUrl ?? item.source?.url
      if (link) lines.push(`    ${link}`)
    }
    if (plan.hidden > 0) {
      lines.push('', `  …and ${plan.hidden} more (the daily limit is ${plan.dailyLimit}).`)
    }
  }

  if (plan.upcoming.length > 0) {
    lines.push('', 'Next up')
    for (const item of plan.upcoming.slice(0, 5)) {
      lines.push(`  ${item.next}  ${item.id} — ${oneLine(item.title, 80)}`)
    }
    if (plan.upcomingCount > 5) lines.push(`  …and ${plan.upcomingCount - 5} more`)
  }

  if (plan.dueCount > 0) {
    lines.push('', 'After reading a page, rate it:', '  axiom-wiki revisit rate <page> <again|good|easy>')
  }
  return lines.join('\n')
}

/**
 * Turns what a person typed (`sources/foo`, `wiki/pages/sources/foo.md`, or a
 * bare slug that matches one page) into a page id.
 */
export function resolveRevisitPageId(
  wikiDir: string,
  input: string,
  snapshot?: WikiSnapshot,
): { id: string } | { error: string } {
  const cleaned = input
    .trim()
    .replace(/^wiki\/pages\//, '')
    .replace(/\.md$/, '')
  if (isValidPageId(cleaned)) return { id: cleaned }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(cleaned)) {
    return { error: `“${input}” is not a page. Use a page id such as sources/my-video.` }
  }
  const matches = (snapshot ?? buildWikiSnapshot(wikiDir)).pages
    .map((page) => idFromPagePath(page.path))
    .filter((id) => id.endsWith(`/${cleaned}`))
  if (matches.length === 1) return { id: matches[0] as string }
  if (matches.length === 0) return { error: `No page named “${input}”.` }
  return { error: `“${input}” matches more than one page: ${matches.join(', ')}. Use the full id.` }
}
