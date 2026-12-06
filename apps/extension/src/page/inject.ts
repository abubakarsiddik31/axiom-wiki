/**
 * Functions the service worker injects into the page with
 * `chrome.scripting.executeScript({ func })`. Each one is serialized and run on
 * its own, so it must not reference anything outside its body (no imports, no
 * shared helpers). Their return values come from a page the user does not
 * control, so the service worker treats them as untrusted and re-validates.
 */

export interface PlayerSnapshot {
  videoId: string | null
  title: string | null
  author: string | null
  lengthSeconds: number | null
  isLive: boolean
  currentTime: number | null
  /** A trimmed copy of the player response: only what track discovery needs. */
  playerResponse: {
    captions?: {
      playerCaptionsTracklistRenderer?: {
        captionTracks?: Array<{ baseUrl: string; languageCode: string; kind?: string; name?: string }>
      }
    }
  } | null
}

/** MAIN world: read the video element and the current player response. */
export function readYouTubePlayer(expectedVideoId: string): PlayerSnapshot {
  const snapshot: PlayerSnapshot = {
    videoId: null,
    title: null,
    author: null,
    lengthSeconds: null,
    isLive: false,
    currentTime: null,
    playerResponse: null,
  }
  try {
    const video = (document.querySelector('video.html5-main-video') ?? document.querySelector('video')) as HTMLVideoElement | null
    if (video && Number.isFinite(video.currentTime)) snapshot.currentTime = video.currentTime

    // `getPlayerResponse` follows in-page navigation; `ytInitialPlayerResponse` is only the first page load.
    const moviePlayer = document.getElementById('movie_player') as (HTMLElement & { getPlayerResponse?: () => unknown }) | null
    const candidates: unknown[] = []
    if (moviePlayer && typeof moviePlayer.getPlayerResponse === 'function') candidates.push(moviePlayer.getPlayerResponse())
    candidates.push((window as unknown as { ytInitialPlayerResponse?: unknown }).ytInitialPlayerResponse)

    for (const candidate of candidates) {
      const response = candidate as {
        videoDetails?: { videoId?: unknown; title?: unknown; author?: unknown; lengthSeconds?: unknown; isLive?: unknown }
        captions?: { playerCaptionsTracklistRenderer?: { captionTracks?: unknown } }
      } | null
      const details = response?.videoDetails
      if (!details || details.videoId !== expectedVideoId) continue

      snapshot.videoId = String(details.videoId)
      snapshot.title = typeof details.title === 'string' ? details.title : null
      snapshot.author = typeof details.author === 'string' ? details.author : null
      const length = Number(details.lengthSeconds)
      snapshot.lengthSeconds = Number.isFinite(length) ? length : null
      snapshot.isLive = details.isLive === true

      const rawTracks = response?.captions?.playerCaptionsTracklistRenderer?.captionTracks
      const tracks: Array<{ baseUrl: string; languageCode: string; kind?: string; name?: string }> = []
      if (Array.isArray(rawTracks)) {
        for (const track of rawTracks) {
          if (!track || typeof track.baseUrl !== 'string' || typeof track.languageCode !== 'string') continue
          const label = track.name && (track.name.simpleText ?? track.name.runs?.[0]?.text)
          tracks.push({
            baseUrl: track.baseUrl,
            languageCode: track.languageCode,
            ...(typeof track.kind === 'string' ? { kind: track.kind } : {}),
            ...(typeof label === 'string' ? { name: label } : {}),
          })
        }
      }
      snapshot.playerResponse = { captions: { playerCaptionsTracklistRenderer: { captionTracks: tracks } } }
      break
    }
  } catch {
    /* an unreadable player yields an empty snapshot, and the save falls back to the link */
  }
  return snapshot
}

/** MAIN world: fetch one caption track in the user's own session. The caller has validated the address. */
export async function fetchTimedText(url: string): Promise<{ ok: boolean; status: number; text: string }> {
  try {
    const target = new URL(url)
    if (target.protocol !== 'https:' || (target.hostname !== 'www.youtube.com' && target.hostname !== 'youtube.com') || target.pathname !== '/api/timedtext') {
      return { ok: false, status: 0, text: '' }
    }
    const response = await fetch(target.toString(), { credentials: 'same-origin' })
    const text = await response.text()
    return { ok: response.ok, status: response.status, text: text.slice(0, 6_000_000) }
  } catch {
    return { ok: false, status: 0, text: '' }
  }
}

/** ISOLATED world: the current playback position, for the "Now" button. */
export function readVideoTime(): number | null {
  const video = (document.querySelector('video.html5-main-video') ?? document.querySelector('video')) as HTMLVideoElement | null
  return video && Number.isFinite(video.currentTime) ? video.currentTime : null
}
