/**
 * Reads a page through `chrome.scripting.executeScript`. Everything the page
 * returns is untrusted and goes through the validators in `lib/capture.ts`.
 * Every function here swallows failures and returns null: a page that cannot
 * be read still saves, as a plain link.
 */
import { preferredLanguages, sanitizeArticle, sanitizeSeconds, sanitizeSnapshot, transcriptContent } from './lib/capture.js'
import type { ArticleContent, TranscriptContent } from './lib/share.js'
import { captionUrl, parseTranscript, pickCaptionTrack } from './lib/transcript.js'
import { fetchTimedText, readVideoTime, readYouTubePlayer } from './page/inject.js'

type Func = (...args: never[]) => unknown

async function inject<T>(tabId: number, world: 'MAIN' | 'ISOLATED', func: Func, args: unknown[] = []): Promise<T | null> {
  try {
    const [first] = await chrome.scripting.executeScript({
      target: { tabId },
      world,
      func: func as (...a: unknown[]) => unknown,
      args,
    })
    return (first?.result as T | undefined) ?? null
  } catch {
    // Restricted pages (the Chrome Web Store, PDF viewer) and closed tabs refuse injection.
    return null
  }
}

/** Current playback position in whole seconds, or null. Runs in the isolated world: it only needs the DOM. */
export async function readTime(tabId: number): Promise<number | null> {
  return sanitizeSeconds(await inject<number | null>(tabId, 'ISOLATED', readVideoTime))
}

export interface YouTubeResult {
  title?: string
  currentSeconds?: number
  content: TranscriptContent | null
}

/**
 * Reads the player and, when captions exist, the transcript, using the user's
 * own session on youtube.com. Prefers the person's language and a human-written
 * track over automatic captions.
 */
export async function captureYouTube(tabId: number, videoId: string): Promise<YouTubeResult | null> {
  const snapshot = await inject<unknown>(tabId, 'MAIN', readYouTubePlayer, [videoId])
  const capture = sanitizeSnapshot(snapshot, videoId)
  if (!capture) return null

  const base: YouTubeResult = {
    ...(capture.title ? { title: capture.title } : {}),
    ...(capture.currentSeconds !== undefined ? { currentSeconds: capture.currentSeconds } : {}),
    content: null,
  }
  if (capture.live || capture.tracks.length === 0) return base

  const track = pickCaptionTrack(capture.tracks, preferredLanguages(navigator, chrome.i18n.getUILanguage()))
  if (!track) return base

  for (const format of ['json3', 'vtt'] as const) {
    const url = captionUrl(track, format)
    if (!url) continue
    const reply = await inject<{ ok?: unknown; text?: unknown }>(tabId, 'MAIN', fetchTimedText, [url])
    if (!reply || reply.ok !== true || typeof reply.text !== 'string' || !reply.text.trim()) continue
    const segments = parseTranscript(reply.text, format)
    if (segments.length > 0) return { ...base, content: transcriptContent(capture, track, segments) }
  }
  return base
}

/** Readable article text from the page, or null. Only called when the person enabled "send page text". */
export async function captureArticle(tabId: number): Promise<ArticleContent | null> {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, world: 'ISOLATED', files: ['article.js'] })
  } catch {
    return null
  }
  const snapshot = await inject<unknown>(tabId, 'ISOLATED', () => (globalThis as unknown as { __axiomExtractArticle?: () => unknown }).__axiomExtractArticle?.() ?? null)
  return sanitizeArticle(snapshot)
}
