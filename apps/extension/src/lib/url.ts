/**
 * URL classification and clean-up. Pure: no browser APIs, so it runs in Vitest.
 */

export type PageClass =
  | { kind: 'youtube'; videoId: string; shorts: boolean; startSeconds?: number }
  | { kind: 'page' }
  | { kind: 'unsupported'; reason: string }

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/

const YOUTUBE_HOSTS = new Set(['youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtube-nocookie.com', 'youtu.be'])

/** Query parameters that only describe where a visitor came from. Mirrors what Scout strips. */
const TRACKING_PARAMS = new Set([
  'fbclid',
  'gclid',
  'dclid',
  'msclkid',
  'igshid',
  'mc_cid',
  'mc_eid',
  'ref_src',
  'ref_url',
  'si',
  'spm',
  '_hsenc',
  '_hsmi',
])

/** Parses `90`, `90s`, `1m30s`, `1h2m3s`. Returns undefined when it is not a time. */
export function parseTimeParam(raw: string | null | undefined): number | undefined {
  if (!raw) return undefined
  const value = raw.trim().toLowerCase()
  if (/^\d+$/.test(value)) return Number.parseInt(value, 10)
  const match = value.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/)
  if (!match || (!match[1] && !match[2] && !match[3])) return undefined
  return Number.parseInt(match[1] ?? '0', 10) * 3600 + Number.parseInt(match[2] ?? '0', 10) * 60 + Number.parseInt(match[3] ?? '0', 10)
}

function parse(url: string): URL | null {
  try {
    return new URL(url.trim())
  } catch {
    return null
  }
}

function isTrackingParam(key: string): boolean {
  const lower = key.toLowerCase()
  return TRACKING_PARAMS.has(lower) || lower.startsWith('utm_')
}

/**
 * Recognises every common YouTube shape: watch, shorts, live, embed, youtu.be.
 * Returns null for anything else, including YouTube pages that are not a video
 * (home, results, channels, playlists without `v`).
 */
export function parseYouTube(url: string): { videoId: string; shorts: boolean; startSeconds?: number } | null {
  const parsed = parse(url)
  if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) return null
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '')
  if (!YOUTUBE_HOSTS.has(host)) return null

  const segments = parsed.pathname.split('/').filter(Boolean)
  let id: string | undefined
  let shorts = false
  if (host === 'youtu.be') {
    id = segments[0]
  } else if (segments[0] === 'watch') {
    id = parsed.searchParams.get('v') ?? undefined
  } else if (segments[0] === 'shorts') {
    id = segments[1]
    shorts = true
  } else if (segments[0] === 'live' || segments[0] === 'embed' || segments[0] === 'v') {
    id = segments[1]
  }
  if (!id || !VIDEO_ID_RE.test(id)) return null

  const startSeconds =
    parseTimeParam(parsed.searchParams.get('t') ?? parsed.searchParams.get('start')) ??
    parseTimeParam(new URLSearchParams(parsed.hash.replace(/^#/, '')).get('t'))
  return { videoId: id, shorts, ...(startSeconds !== undefined ? { startSeconds } : {}) }
}

/** What kind of page this is, and whether Scout can take it at all. */
export function classifyUrl(url: string | undefined | null): PageClass {
  if (!url) return { kind: 'unsupported', reason: 'This tab has no address.' }
  const parsed = parse(url)
  if (!parsed) return { kind: 'unsupported', reason: 'This address is not a valid link.' }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { kind: 'unsupported', reason: 'Only web pages (http and https) can be saved.' }
  }
  const youtube = parseYouTube(url)
  if (youtube) return { kind: 'youtube', ...youtube }
  return { kind: 'page' }
}

/**
 * The link to hand to Scout. A YouTube video becomes its plain watch URL (the
 * playback time travels as an anchor, not in the link); any other page loses
 * tracking parameters and the fragment. Returns null when the page is unsupported.
 */
export function cleanShareUrl(url: string): string | null {
  const klass = classifyUrl(url)
  if (klass.kind === 'unsupported') return null
  if (klass.kind === 'youtube') return `https://www.youtube.com/watch?v=${klass.videoId}`

  const parsed = parse(url) as URL
  parsed.hash = ''
  for (const key of [...parsed.searchParams.keys()]) {
    if (isTrackingParam(key)) parsed.searchParams.delete(key)
  }
  parsed.username = ''
  parsed.password = ''
  return parsed.toString()
}

const PRIVATE_SUFFIXES = ['.local', '.localhost', '.internal', '.lan', '.home', '.home.arpa', '.corp', '.intranet']

/**
 * True for hosts that are on the user's own machine or network. Page text from
 * these is never sent without an explicit opt-in: an intranet wiki, a router
 * page, or a local dev server is not something to copy anywhere by default.
 */
export function isPrivateHost(url: string): boolean {
  const parsed = parse(url)
  if (!parsed) return true
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!host) return true
  if (host === 'localhost' || PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true
  // A single-label name only resolves on a local network (or via a search domain).
  if (!host.includes('.') && !host.includes(':')) return true

  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (v4) {
    const a = Number(v4[1])
    const b = Number(v4[2])
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    )
  }
  if (host.includes(':')) {
    return host === '::1' || host === '::' || /^f[cd]/.test(host) || /^fe[89ab]/.test(host) || host.startsWith('::ffff:')
  }
  return false
}

/** True only for the loopback names the extension may talk to. */
export function isLoopbackUrl(url: string): boolean {
  const parsed = parse(url)
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return false
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  return host === '127.0.0.1' || host === 'localhost' || host === '::1'
}

/** Only http(s) links from the server are rendered as clickable links. */
export function safeHttpUrl(url: string | undefined | null): string | null {
  if (!url) return null
  const parsed = parse(url)
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return null
  return parsed.toString()
}

/** A caption track address must be YouTube's own timedtext endpoint. */
export function isYouTubeTimedTextUrl(url: string): boolean {
  const parsed = parse(url)
  if (!parsed || parsed.protocol !== 'https:') return false
  const host = parsed.hostname.toLowerCase()
  return (host === 'www.youtube.com' || host === 'youtube.com') && parsed.pathname === '/api/timedtext'
}
