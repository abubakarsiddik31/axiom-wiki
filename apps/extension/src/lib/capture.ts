/**
 * Turning what the injected page scripts return into share content. Those
 * return values come from a page the user does not control, so every field is
 * validated and bounded here before anything is built from it.
 */
import type { ArticleContent, TranscriptContent } from './share.js'
import { MAX_ANCHOR_SECONDS } from './share.js'
import type { Settings } from './settings.js'
import { extractCaptionTracks, type CaptionTrack, type Segment } from './transcript.js'
import { isPrivateHost, type PageClass } from './url.js'

export type ContentPlan = 'transcript' | 'article' | 'none'

/**
 * What extra content to attach for this page. The default is `none`: only the
 * link and the person's own note leave the browser.
 */
export function contentPlan(settings: Pick<Settings, 'sendContent' | 'attachTranscript' | 'sendPageText' | 'sendPrivatePageText'>, klass: PageClass, url: string): ContentPlan {
  if (!settings.sendContent || klass.kind === 'unsupported') return 'none'
  if (klass.kind === 'youtube') return settings.attachTranscript ? 'transcript' : 'none'
  if (!settings.sendPageText) return 'none'
  if (isPrivateHost(url) && !settings.sendPrivatePageText) return 'none'
  return 'article'
}

export interface YouTubeCapture {
  videoId: string
  title?: string
  channel?: string
  durationSeconds?: number
  currentSeconds?: number
  live: boolean
  tracks: CaptionTrack[]
}

function text(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.trim() ? value.replace(/\s+/g, ' ').trim().slice(0, max) : undefined
}

/** A playback time from the page, as whole seconds, or null. */
export function sanitizeSeconds(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_ANCHOR_SECONDS ? Math.floor(value) : null
}

/** Validates the player snapshot. The video id must match the tab's URL, or the data belongs to another video. */
export function sanitizeSnapshot(raw: unknown, expectedVideoId: string): YouTubeCapture | null {
  if (!raw || typeof raw !== 'object') return null
  const snapshot = raw as Record<string, unknown>
  const currentSeconds = sanitizeSeconds(snapshot['currentTime'])
  const matches = snapshot['videoId'] === expectedVideoId

  const title = matches ? text(snapshot['title'], 300) : undefined
  const channel = matches ? text(snapshot['author'], 200) : undefined
  const durationSeconds = matches ? sanitizeSeconds(snapshot['lengthSeconds']) : null
  return {
    videoId: expectedVideoId,
    ...(title ? { title } : {}),
    ...(channel ? { channel } : {}),
    ...(durationSeconds !== null && durationSeconds > 0 ? { durationSeconds } : {}),
    ...(currentSeconds !== null ? { currentSeconds } : {}),
    live: matches && snapshot['isLive'] === true,
    tracks: matches ? extractCaptionTracks(snapshot['playerResponse']) : [],
  }
}

/** Builds the `transcript` content from a capture, the chosen track, and its parsed segments. */
export function transcriptContent(capture: YouTubeCapture, track: CaptionTrack, segments: Segment[]): TranscriptContent {
  return {
    kind: 'transcript',
    ...(capture.title ? { title: capture.title } : {}),
    ...(capture.channel ? { channel: capture.channel } : {}),
    ...(capture.durationSeconds ? { durationSeconds: capture.durationSeconds } : {}),
    language: track.languageCode,
    automatic: track.kind === 'asr',
    segments,
  }
}

/** Validates the article snapshot. Returns null when there is no usable text. */
export function sanitizeArticle(raw: unknown): ArticleContent | null {
  if (!raw || typeof raw !== 'object') return null
  const { title, markdown } = raw as Record<string, unknown>
  const body = typeof markdown === 'string' ? markdown.trim().slice(0, 400_000) : ''
  if (!body) return null
  const cleanTitle = text(title, 300)
  return { kind: 'article', ...(cleanTitle ? { title: cleanTitle } : {}), markdown: body }
}

/** The person's languages, most preferred first, for picking a caption track. */
export function preferredLanguages(nav: { language?: string; languages?: readonly string[] }, uiLanguage?: string): string[] {
  const out: string[] = []
  for (const code of [...(nav.languages ?? []), nav.language, uiLanguage]) {
    if (code && !out.includes(code)) out.push(code)
  }
  return out
}
