/** Extension settings. Stored in chrome.storage.local only (never sync). */

export interface Settings {
  /** The Scout listener port on 127.0.0.1. */
  scoutPort: number
  /** The Axiom web server port, used only to find the token automatically. */
  serverPort: number
  token: string
  /** Attach the playback time on YouTube pages (the chip can still be turned off per save). */
  attachTime: boolean
  /** Read the transcript from the page on YouTube. */
  attachTranscript: boolean
  /** Send readable page text for ordinary pages. Off by default: it sends the page body. */
  sendPageText: boolean
  /** Also send page text from localhost and private-network pages. Off by default. */
  sendPrivatePageText: boolean
  /** Feature flag for the optional `content` field on `POST /share`. */
  sendContent: boolean
  /** Tags added to every save, comma separated. */
  defaultTags: string
}

export const DEFAULT_SCOUT_PORT = 1719
export const DEFAULT_SERVER_PORT = 1717

export const DEFAULT_SETTINGS: Settings = {
  scoutPort: DEFAULT_SCOUT_PORT,
  serverPort: DEFAULT_SERVER_PORT,
  token: '',
  attachTime: true,
  attachTranscript: true,
  sendPageText: false,
  sendPrivatePageText: false,
  sendContent: true,
  defaultTags: '',
}

export const SETTINGS_KEY = 'settings'

/** A usable TCP port, or null. Accepts a number or a numeric string. */
export function parsePort(value: unknown): number | null {
  const n = typeof value === 'string' && /^\s*\d{1,5}\s*$/.test(value) ? Number(value) : value
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null
}

/** Cleans a pasted token: surrounding space, quotes, a `Bearer` prefix. Null if it cannot be one. */
export function normalizeToken(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const token = value
    .trim()
    .replace(/^bearer\s+/i, '')
    .replace(/^["'`]+|["'`]+$/g, '')
    .trim()
  return /^[A-Za-z0-9_-]{8,128}$/.test(token) ? token : null
}

/** Reads settings from storage, falling back to defaults for anything missing or malformed. */
export function normalizeSettings(raw: unknown): Settings {
  const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const bool = (key: keyof Settings): boolean => (typeof source[key] === 'boolean' ? (source[key] as boolean) : (DEFAULT_SETTINGS[key] as boolean))
  return {
    scoutPort: parsePort(source['scoutPort']) ?? DEFAULT_SETTINGS.scoutPort,
    serverPort: parsePort(source['serverPort']) ?? DEFAULT_SETTINGS.serverPort,
    token: normalizeToken(source['token']) ?? '',
    attachTime: bool('attachTime'),
    attachTranscript: bool('attachTranscript'),
    sendPageText: bool('sendPageText'),
    sendPrivatePageText: bool('sendPrivatePageText'),
    sendContent: bool('sendContent'),
    defaultTags: typeof source['defaultTags'] === 'string' ? (source['defaultTags'] as string).slice(0, 200) : '',
  }
}
