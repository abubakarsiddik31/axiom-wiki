import fs from 'fs'
import path from 'path'
import matter from 'gray-matter'
import slugify from 'slugify'

import { findExistingTranscript, makeFilename, uniqueFilepath } from './clip.js'
import {
  formatTimestamp,
  groupSegments,
  parseYouTubeUrl,
  transcriptToMarkdown,
  type TranscriptResult,
  type TranscriptSegment,
} from './youtube.js'

/**
 * Client-supplied content for Scout.
 *
 * A browser extension runs in the user's signed-in browser, so it can read a
 * YouTube transcript or a login-walled article that the server cannot fetch.
 * It hands the text to `POST /share` as `content`. The payload is untrusted:
 * it is validated here, parked in `scout/payloads/<itemId>.json` (never in the
 * event log, which would rewrite it on every compaction), and turned into a
 * `raw/` file at drain time. That file is then ingested like any clipped page.
 */

/** Most transcript cues one share may carry. */
export const MAX_CONTENT_SEGMENTS = 20_000
/** Most text (all cues, or the Markdown body) one share may carry, in characters. */
export const MAX_CONTENT_CHARS = 2_000_000
/** Payloads whose item is gone or finished are swept after this long. */
export const PAYLOAD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

const PAYLOAD_DIR = 'scout/payloads'
const MAX_TITLE = 300
const MAX_CHANNEL = 200
const MAX_LANGUAGE = 35
const MAX_START_MS = 100 * 3600 * 1000
const MAX_DURATION_SECONDS = 31_536_000
const NO_TEXT_LINE = '_No transcript text was returned for this video._'
const PAYLOAD_ID_RE = /^scout_[0-9a-f]{1,40}$/

export type ScoutContentKind = 'transcript' | 'article'

export interface ScoutContentSegment {
  startMs: number
  text: string
}

/** A validated payload. Every string is single-line except `markdown`. */
export interface ScoutContent {
  kind: ScoutContentKind
  title?: string
  channel?: string
  durationSeconds?: number
  language?: string
  automatic?: boolean
  segments?: ScoutContentSegment[]
  markdown?: string
}

function fail(message: string): never {
  throw new Error(message)
}

/** One line of inert text: control characters and newlines collapse to spaces. */
function singleLine(value: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
}

function optionalString(raw: Record<string, unknown>, key: string): string | undefined {
  const value = raw[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') fail(`“content.${key}” must be a string.`)
  return value
}

/** Validates the `content` of a share. Throws a user-facing Error. */
export function normalizeContent(input: unknown): ScoutContent {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('“content” must be an object.')
  const raw = input as Record<string, unknown>

  const kind = raw['kind']
  if (kind !== 'transcript' && kind !== 'article') fail('“content.kind” must be "transcript" or "article".')

  const out: ScoutContent = { kind }

  const title = singleLine(optionalString(raw, 'title') ?? '', MAX_TITLE)
  if (title) out.title = title

  if (kind === 'transcript') {
    const channel = singleLine(optionalString(raw, 'channel') ?? '', MAX_CHANNEL)
    if (channel) out.channel = channel
    // Written unquoted into frontmatter, so only language-tag characters survive.
    const language = (optionalString(raw, 'language') ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, MAX_LANGUAGE)
    if (language) out.language = language

    const duration = raw['durationSeconds']
    if (duration !== undefined && duration !== null) {
      if (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0) {
        fail('“content.durationSeconds” must be a non-negative number.')
      }
      out.durationSeconds = Math.min(Math.floor(duration), MAX_DURATION_SECONDS)
    }

    const automatic = raw['automatic']
    if (automatic !== undefined && automatic !== null) {
      if (typeof automatic !== 'boolean') fail('“content.automatic” must be true or false.')
      out.automatic = automatic
    }
  }

  let chars = 0
  const rawSegments = raw['segments']
  if (kind === 'transcript' && rawSegments !== undefined && rawSegments !== null) {
    if (!Array.isArray(rawSegments)) fail('“content.segments” must be an array.')
    if (rawSegments.length > MAX_CONTENT_SEGMENTS) {
      fail(`“content.segments” has too many entries (limit ${MAX_CONTENT_SEGMENTS}).`)
    }
    const segments: ScoutContentSegment[] = []
    for (const [index, entry] of rawSegments.entries()) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        fail(`“content.segments[${index}]” must be an object like {"startMs":0,"text":"…"}.`)
      }
      const segment = entry as Record<string, unknown>
      const startMs = segment['startMs']
      if (typeof startMs !== 'number' || !Number.isFinite(startMs) || startMs < 0) {
        fail(`“content.segments[${index}].startMs” must be a non-negative number.`)
      }
      if (startMs > MAX_START_MS) fail(`“content.segments[${index}].startMs” is too large.`)
      if (typeof segment['text'] !== 'string') fail(`“content.segments[${index}].text” must be a string.`)
      chars += segment['text'].length
      if (chars > MAX_CONTENT_CHARS) fail(`“content” has too much text (limit ${MAX_CONTENT_CHARS} characters).`)
      const text = singleLine(segment['text'], 5000)
      if (text) segments.push({ startMs: Math.floor(startMs), text })
    }
    if (segments.length > 0) out.segments = segments
  }

  const markdown = raw['markdown']
  if (markdown !== undefined && markdown !== null) {
    if (typeof markdown !== 'string') fail('“content.markdown” must be a string.')
    chars += markdown.length
    if (chars > MAX_CONTENT_CHARS) fail(`“content” has too much text (limit ${MAX_CONTENT_CHARS} characters).`)
    // A transcript with cues does not need a second copy of the text.
    if (!(kind === 'transcript' && out.segments)) {
      // eslint-disable-next-line no-control-regex
      const cleaned = markdown.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim()
      if (cleaned) out.markdown = cleaned
    }
  }

  if (!out.segments && !out.markdown) {
    fail(
      kind === 'transcript'
        ? '“content” needs “segments” or “markdown” with the transcript text.'
        : '“content.markdown” is required for an article.',
    )
  }
  return out
}

/** Reads `content` from an untrusted JSON body. Absent (or null) means no content. */
export function contentFromBody(body: Record<string, unknown>): ScoutContent | undefined {
  const value = body['content']
  if (value === undefined || value === null) return undefined
  return normalizeContent(value)
}

// ── Payload storage ───────────────────────────────────────────────────────

/** Item ids are `scout_<hex>`; anything else never reaches the filesystem. */
export function isPayloadId(id: unknown): id is string {
  return typeof id === 'string' && PAYLOAD_ID_RE.test(id)
}

function payloadDir(wikiDir: string): string {
  return path.join(wikiDir, PAYLOAD_DIR)
}

function payloadFile(wikiDir: string, id: string): string {
  if (!isPayloadId(id)) throw new Error('Not a Scout item id.')
  return path.join(payloadDir(wikiDir), `${id}.json`)
}

/** Writes the payload atomically (owner-only) and creates the directory on first use. */
export function writePayload(wikiDir: string, id: string, content: ScoutContent): void {
  const file = payloadFile(wikiDir, id)
  fs.mkdirSync(payloadDir(wikiDir), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, savedAt: new Date().toISOString(), content }), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

/** The stored payload, or null when it is missing, unreadable, or no longer valid. */
export function readPayload(wikiDir: string, id: string): ScoutContent | null {
  if (!isPayloadId(id)) return null
  try {
    const parsed = JSON.parse(fs.readFileSync(payloadFile(wikiDir, id), 'utf-8')) as { content?: unknown }
    return normalizeContent(parsed?.content)
  } catch {
    return null
  }
}

export function hasPayload(wikiDir: string, id: string): boolean {
  return isPayloadId(id) && fs.existsSync(payloadFile(wikiDir, id))
}

export function deletePayload(wikiDir: string, id: string): void {
  if (!isPayloadId(id)) return
  try {
    fs.rmSync(payloadFile(wikiDir, id), { force: true })
  } catch {
    /* housekeeping, not correctness */
  }
}

/**
 * Deletes payloads that nothing will read again: the item is gone, finished or
 * skipped, and the file is older than `maxAgeMs`. A failed or queued item keeps
 * its payload so a retry still works. Returns how many files were removed.
 */
export function sweepOrphanPayloads(
  wikiDir: string,
  statusOf: (id: string) => string | undefined,
  maxAgeMs = PAYLOAD_MAX_AGE_MS,
  now = Date.now(),
): number {
  let names: string[]
  try {
    names = fs.readdirSync(payloadDir(wikiDir))
  } catch {
    return 0
  }
  let removed = 0
  for (const name of names) {
    const file = path.join(payloadDir(wikiDir), name)
    const id = name.replace(/\.json$/, '')
    try {
      if (now - fs.statSync(file).mtimeMs < maxAgeMs) continue
      if (name.endsWith('.json') && isPayloadId(id)) {
        const status = statusOf(id)
        if (status && status !== 'done' && status !== 'skipped') continue
      } else if (!name.endsWith('.tmp')) {
        continue
      }
      fs.rmSync(file, { force: true })
      removed += 1
    } catch {
      /* skip unreadable entries */
    }
  }
  return removed
}

// ── Building the raw file ─────────────────────────────────────────────────

export interface ContentRawFile {
  filepath: string
  filename: string
  title: string
  reused: boolean
  sizeBytes: number
}

function today(): string {
  return new Date().toISOString().slice(0, 10)
}

function toSegments(cues: ScoutContentSegment[]): TranscriptSegment[] {
  const sorted = [...cues].sort((a, b) => a.startMs - b.startMs)
  return sorted.map((cue, index) => {
    // The extension sends start times only. Estimate how long the cue was spoken
    // (capped by the next cue) so a long silence still starts a new paragraph.
    const spoken = Math.min(Math.max(cue.text.length * 70, 1500), 8000)
    const next = sorted[index + 1]?.startMs ?? Number.POSITIVE_INFINITY
    return { startMs: cue.startMs, endMs: Math.min(next, cue.startMs + spoken), text: cue.text }
  })
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return 'page'
  }
}

/** The Markdown body of content that does not become a YouTube transcript file. */
function articleBody(content: ScoutContent): string {
  if (content.segments) {
    return groupSegments(toSegments(content.segments))
      .map((paragraph) => `[${formatTimestamp(paragraph.startMs)}] ${paragraph.text}`)
      .join('\n\n')
  }
  return content.markdown ?? ''
}

/**
 * Writes the `raw/` file for client-supplied content, with no network access.
 * A YouTube transcript uses the same layout as a server-side clip (and reuses
 * a transcript already in `raw/`); everything else gets the clipped-article
 * shape. Frontmatter is serialized by the YAML writer, so a hostile title
 * cannot add keys or close the block. `source_origin: extension` marks it.
 */
export function writeContentRawFile(
  rawDir: string,
  input: { url: string; title?: string; content: ScoutContent },
): ContentRawFile {
  const { url, content } = input
  const date = today()
  const ref = parseYouTubeUrl(url)

  let title: string
  let body: string
  if (content.kind === 'transcript' && ref) {
    const existing = findExistingTranscript(rawDir, ref.id)
    if (existing) {
      return {
        filepath: existing.filepath,
        filename: path.basename(existing.filepath),
        title: existing.title,
        reused: true,
        sizeBytes: existing.sizeBytes,
      }
    }
    title = content.title ?? input.title ?? `YouTube video ${ref.id}`
    const segments = content.segments ? toSegments(content.segments) : []
    const transcript: TranscriptResult = {
      videoId: ref.id,
      url,
      title,
      channel: content.channel ?? 'Unknown',
      durationSeconds: content.durationSeconds ?? Math.floor((segments.at(-1)?.startMs ?? 0) / 1000),
      language: content.language ?? 'und',
      automatic: content.automatic ?? false,
      segments,
      chapters: [],
    }
    body = transcriptToMarkdown(transcript)
    // A plain-text transcript has no cues to timestamp; put the text where they would go.
    if (!content.segments) body = body.replace(NO_TEXT_LINE, () => content.markdown ?? '')
    body = body.replace('source_type: youtube\n', 'source_type: youtube\nsource_origin: extension\n')
  } else {
    title = content.title ?? input.title ?? hostnameOf(url)
    body = matter.stringify(articleBody(content), {
      title,
      source_url: url,
      source_origin: 'extension',
      clipped_at: date,
    })
  }

  // A title with no Latin letters slugs to nothing; the host keeps the name readable.
  const nameSource = slugify(title, { lower: true, strict: true }) ? title : hostnameOf(url)
  const filepath = uniqueFilepath(rawDir, makeFilename(nameSource, date, '.md'))
  fs.mkdirSync(rawDir, { recursive: true })
  fs.writeFileSync(filepath, body, 'utf-8')
  return {
    filepath,
    filename: path.basename(filepath),
    title,
    reused: false,
    sizeBytes: Buffer.byteLength(body, 'utf-8'),
  }
}
