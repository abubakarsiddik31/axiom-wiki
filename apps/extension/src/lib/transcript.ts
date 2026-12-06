/**
 * YouTube transcript handling. Pure: the page script fetches the raw caption
 * text in the user's own session, and these functions turn it into segments.
 */
import { isYouTubeTimedTextUrl } from './url.js'

export interface Segment {
  startMs: number
  text: string
}

export interface CaptionTrack {
  baseUrl: string
  languageCode: string
  /** `asr` marks speech recognition output; manual tracks have no kind. */
  kind?: string
  name?: string
}

const MAX_TRACKS = 60
const MAX_SEGMENT_TEXT = 2000

function clean(text: string): string {
  return text.replace(/​/g, '').replace(/\s+/g, ' ').trim()
}

// ── json3 ─────────────────────────────────────────────────────────────────

interface Json3Event {
  tStartMs?: unknown
  segs?: unknown
}

/** Parses YouTube's `fmt=json3` caption payload. Throws nothing; bad input yields []. */
export function parseJson3(raw: string | unknown): Segment[] {
  let data: unknown = raw
  if (typeof raw === 'string') {
    try {
      data = JSON.parse(raw)
    } catch {
      return []
    }
  }
  const events = (data as { events?: unknown } | null)?.events
  if (!Array.isArray(events)) return []

  const out: Segment[] = []
  for (const event of events as Json3Event[]) {
    if (!event || typeof event !== 'object' || !Array.isArray(event.segs)) continue
    const start = typeof event.tStartMs === 'number' && Number.isFinite(event.tStartMs) ? Math.max(0, Math.floor(event.tStartMs)) : null
    if (start === null) continue
    const text = clean(
      (event.segs as unknown[])
        .map((seg) => (seg && typeof (seg as { utf8?: unknown }).utf8 === 'string' ? (seg as { utf8: string }).utf8 : ''))
        .join(''),
    )
    if (text) out.push({ startMs: start, text: text.slice(0, MAX_SEGMENT_TEXT) })
  }
  return out
}

// ── WebVTT ────────────────────────────────────────────────────────────────

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1]?.toLowerCase() === 'x' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole
    }
    return ENTITIES[body.toLowerCase()] ?? whole
  })
}

function vttTimeMs(value: string): number | null {
  const match = value.trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/)
  if (!match) return null
  const hours = Number(match[1] ?? 0)
  const minutes = Number(match[2])
  const seconds = Number(match[3])
  const millis = Number((match[4] ?? '0').padEnd(3, '0'))
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + millis
}

/**
 * Parses WebVTT. Cue tags and inline timestamps are removed, entities decoded,
 * and the repeated lines that automatic captions produce while they scroll
 * ("roll-up" cues) are collapsed.
 */
export function parseVtt(raw: string): Segment[] {
  const blocks = raw.replace(/\r\n?/g, '\n').split(/\n{2,}/)
  const out: Segment[] = []
  for (const block of blocks) {
    const lines = block.split('\n')
    const timingIndex = lines.findIndex((line) => line.includes('-->'))
    if (timingIndex === -1) continue
    const head = (lines[0] ?? '').trim()
    if (timingIndex === 0 && /^(WEBVTT|NOTE|STYLE|REGION)\b/.test(head)) continue
    const start = vttTimeMs((lines[timingIndex] as string).split('-->')[0] as string)
    if (start === null) continue

    const cueLines = lines
      .slice(timingIndex + 1)
      .map((line) => clean(decodeEntities(line.replace(/<[^>]*>/g, ''))))
      .filter(Boolean)
    for (const line of cueLines) {
      const previous = out[out.length - 1]
      if (previous && previous.text === line) continue
      out.push({ startMs: start, text: line.slice(0, MAX_SEGMENT_TEXT) })
    }
  }
  return out
}

/** Parses either format; the caller says which one it asked for. */
export function parseTranscript(raw: string, format: 'json3' | 'vtt'): Segment[] {
  return format === 'json3' ? parseJson3(raw) : parseVtt(raw)
}

// ── Track discovery ───────────────────────────────────────────────────────

/**
 * Reads the caption tracks out of a player response. The input comes from the
 * page, so every field is checked, and only YouTube's own timedtext addresses
 * are kept.
 */
export function extractCaptionTracks(playerResponse: unknown): CaptionTrack[] {
  const tracks = (
    playerResponse as {
      captions?: { playerCaptionsTracklistRenderer?: { captionTracks?: unknown } }
    } | null
  )?.captions?.playerCaptionsTracklistRenderer?.captionTracks
  if (!Array.isArray(tracks)) return []

  const out: CaptionTrack[] = []
  for (const track of tracks.slice(0, MAX_TRACKS)) {
    if (!track || typeof track !== 'object') continue
    const { baseUrl, languageCode, kind, name } = track as Record<string, unknown>
    if (typeof baseUrl !== 'string' || !isYouTubeTimedTextUrl(baseUrl)) continue
    if (typeof languageCode !== 'string' || !/^[A-Za-z0-9-]{1,20}$/.test(languageCode)) continue
    const label =
      typeof name === 'object' && name !== null
        ? ((name as { simpleText?: unknown }).simpleText ?? (name as { runs?: Array<{ text?: unknown }> }).runs?.[0]?.text)
        : undefined
    out.push({
      baseUrl,
      languageCode,
      ...(typeof kind === 'string' ? { kind } : {}),
      ...(typeof label === 'string' ? { name: label.slice(0, 80) } : {}),
    })
  }
  return out
}

function primaryLanguage(code: string): string {
  return code.toLowerCase().split('-')[0] as string
}

/**
 * Picks the best track: the user's language first (a human-written track beats
 * speech recognition), then any human-written track, then whatever exists.
 */
export function pickCaptionTrack(tracks: readonly CaptionTrack[], preferredLanguages: readonly string[]): CaptionTrack | null {
  if (tracks.length === 0) return null
  const manual = (track: CaptionTrack) => track.kind !== 'asr'

  for (const wanted of preferredLanguages) {
    const exact = wanted.toLowerCase()
    const primary = primaryLanguage(wanted)
    const byExact = tracks.filter((track) => track.languageCode.toLowerCase() === exact)
    const byPrimary = tracks.filter((track) => primaryLanguage(track.languageCode) === primary)
    for (const group of [byExact, byPrimary]) {
      const best = group.find(manual) ?? group[0]
      if (best) return best
    }
  }
  return tracks.find(manual) ?? (tracks[0] as CaptionTrack)
}

/** The address to fetch a track in a given format. */
export function captionUrl(track: CaptionTrack, format: 'json3' | 'vtt'): string | null {
  if (!isYouTubeTimedTextUrl(track.baseUrl)) return null
  const url = new URL(track.baseUrl)
  url.searchParams.set('fmt', format)
  return url.toString()
}

const encoder = new TextEncoder()

/**
 * Keeps the transcript inside a byte budget (the listener accepts 1 MB per
 * request). Returns the segments that fit and whether any were cut.
 */
export function capSegments(segments: readonly Segment[], maxBytes: number): { segments: Segment[]; truncated: boolean } {
  const out: Segment[] = []
  let size = 2
  for (const segment of segments) {
    // Measure the encoded bytes: non-Latin text costs up to three bytes per character.
    const cost = encoder.encode(JSON.stringify(segment)).length + 1
    if (size + cost > maxBytes) return { segments: out, truncated: true }
    size += cost
    out.push(segment)
  }
  return { segments: out, truncated: false }
}
