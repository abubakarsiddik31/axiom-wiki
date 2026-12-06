/**
 * The body sent to Scout `POST /share`. Everything that leaves the browser is
 * assembled and bounded here, so the limits live in one tested place.
 */
import { capSegments, type Segment } from './transcript.js'
import { cleanShareUrl } from './url.js'

/** Scout's own limits (see docs/commands/scout). The extension stays inside them. */
export const MAX_NOTE_CHARS = 4000
export const MAX_TITLE_CHARS = 300
export const MAX_ANCHOR_SECONDS = 100 * 3600
export const MAX_ANCHOR_LABEL = 120
export const MAX_TAGS = 20
const MAX_TAG_CHARS = 40
/** The listener rejects bodies over 1 MB; stay well under it. */
export const MAX_BODY_BYTES = 800_000
const MAX_MARKDOWN_CHARS = 400_000
const MAX_META_CHARS = 200

export interface TimeAnchor {
  kind: 'time'
  seconds: number
  label?: string
}

export interface TranscriptContent {
  kind: 'transcript'
  title?: string
  channel?: string
  durationSeconds?: number
  language?: string
  automatic?: boolean
  segments?: Segment[]
  markdown?: string
}

export interface ArticleContent {
  kind: 'article'
  title?: string
  markdown?: string
}

export type ShareContent = TranscriptContent | ArticleContent

export interface ShareBody {
  url: string
  note?: string
  tags?: string[]
  title?: string
  capturedAt?: string
  anchor?: TimeAnchor
  content?: ShareContent
}

export interface ShareInput {
  url: string
  title?: string
  note?: string
  /** Free text from the tags field: comma or space separated, `#` optional. */
  tags?: string
  capturedAt?: Date
  anchorSeconds?: number | null
  anchorLabel?: string
  content?: ShareContent | null
}

export type BuildResult = { ok: true; body: ShareBody; warnings: string[] } | { ok: false; error: string }

function oneLine(text: string, max: number): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, max)
}

/** `#Read-Later, ai notes` -> `['read-later', 'ai', 'notes']`. */
export function parseTags(input: string | undefined | null): string[] {
  if (!input) return []
  const out: string[] = []
  for (const raw of input.split(/[,\s]+/)) {
    const tag = raw
      .replace(/^#+/, '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_-]/gu, '')
      .slice(0, MAX_TAG_CHARS)
    if (tag && !out.includes(tag)) out.push(tag)
    if (out.length >= MAX_TAGS) break
  }
  return out
}

/** Seconds -> `m:ss` or `h:mm:ss`. Invalid input gives `0:00`. */
export function formatClock(totalSeconds: number): string {
  const seconds = Number.isFinite(totalSeconds) && totalSeconds > 0 ? Math.floor(totalSeconds) : 0
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = seconds % 60
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

/**
 * Parses what a person types into the time field: `754`, `12:34`, `1:02:03`,
 * or `12m34s`. Returns null when it is not a time.
 */
export function parseClock(input: string): number | null {
  const value = input.trim().toLowerCase()
  if (!value) return null
  if (/^\d+(\.\d+)?$/.test(value)) return Math.floor(Number(value))
  const hms = value.match(/^(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?$/)
  if (hms && (hms[1] || hms[2] || hms[3])) {
    return Number(hms[1] ?? 0) * 3600 + Number(hms[2] ?? 0) * 60 + Number(hms[3] ?? 0)
  }
  const parts = value.split(':')
  if (parts.length < 2 || parts.length > 3 || !parts.every((part) => /^\d+$/.test(part))) return null
  const numbers = parts.map(Number)
  if (numbers.slice(1).some((n) => n > 59)) return null
  return numbers.reduce((total, n) => total * 60 + n, 0)
}

/** Seconds are valid when finite, not negative, and within Scout's ceiling. */
export function validAnchorSeconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_ANCHOR_SECONDS
}

/** Trims client-read content to what Scout accepts. Returns null when nothing usable is left. */
export function boundContent(content: ShareContent | null | undefined): { content: ShareContent | null; truncated: boolean } {
  if (!content) return { content: null, truncated: false }
  if (content.kind === 'article') {
    const markdown = content.markdown?.trim()
    if (!markdown) return { content: null, truncated: false }
    const truncated = markdown.length > MAX_MARKDOWN_CHARS
    return {
      content: {
        kind: 'article',
        ...(content.title ? { title: oneLine(content.title, MAX_TITLE_CHARS) } : {}),
        markdown: markdown.slice(0, MAX_MARKDOWN_CHARS),
      },
      truncated,
    }
  }
  if (content.kind !== 'transcript') return { content: null, truncated: false }

  const capped = content.segments?.length ? capSegments(content.segments, MAX_BODY_BYTES - 20_000) : { segments: [], truncated: false }
  const markdown = content.markdown?.trim().slice(0, MAX_MARKDOWN_CHARS)
  if (capped.segments.length === 0 && !markdown) return { content: null, truncated: false }
  return {
    content: {
      kind: 'transcript',
      ...(content.title ? { title: oneLine(content.title, MAX_TITLE_CHARS) } : {}),
      ...(content.channel ? { channel: oneLine(content.channel, MAX_META_CHARS) } : {}),
      ...(validAnchorSeconds(content.durationSeconds) ? { durationSeconds: Math.floor(content.durationSeconds) } : {}),
      ...(content.language ? { language: oneLine(content.language, 20) } : {}),
      ...(content.automatic !== undefined ? { automatic: Boolean(content.automatic) } : {}),
      ...(capped.segments.length > 0 ? { segments: capped.segments } : {}),
      ...(markdown ? { markdown } : {}),
    },
    truncated: capped.truncated,
  }
}

/**
 * Builds and validates the share body. Optional parts that are invalid are
 * dropped with a warning instead of failing the save (a bad time must not lose
 * the note); only an unusable URL is an error.
 */
export function buildShareBody(input: ShareInput): BuildResult {
  const url = cleanShareUrl(input.url)
  if (!url) return { ok: false, error: 'This page cannot be saved. Only http and https pages can.' }

  const warnings: string[] = []
  const body: ShareBody = { url }

  const note = (input.note ?? '').trim()
  if (note) {
    body.note = note.slice(0, MAX_NOTE_CHARS)
    if (note.length > MAX_NOTE_CHARS) warnings.push(`The note was cut to ${MAX_NOTE_CHARS} characters.`)
  }

  const title = oneLine(input.title ?? '', MAX_TITLE_CHARS)
  if (title) body.title = title

  const tags = parseTags(input.tags)
  if (tags.length > 0) body.tags = tags

  if (input.capturedAt && Number.isFinite(input.capturedAt.getTime())) body.capturedAt = input.capturedAt.toISOString()

  if (input.anchorSeconds !== undefined && input.anchorSeconds !== null) {
    if (validAnchorSeconds(input.anchorSeconds)) {
      const label = oneLine(input.anchorLabel ?? '', MAX_ANCHOR_LABEL)
      body.anchor = { kind: 'time', seconds: Math.floor(input.anchorSeconds), ...(label ? { label } : {}) }
    } else {
      warnings.push('The playback time was not valid, so it was left out.')
    }
  }

  const bounded = boundContent(input.content)
  if (bounded.content) {
    body.content = bounded.content
    if (bounded.truncated) warnings.push('A very long transcript was shortened before sending.')
  }

  return { ok: true, body, warnings }
}

/** Same body without the optional `content` field, for servers that reject it. */
export function withoutContent(body: ShareBody): ShareBody {
  const { content: _content, ...rest } = body
  return rest
}
