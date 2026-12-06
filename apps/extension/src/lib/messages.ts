/**
 * The message protocol between the extension pages (popup, options) and the
 * service worker, with runtime validation. Only the service worker talks to
 * Scout, so these messages are the whole internal surface.
 */
import type { ConnectionState } from './pairing.js'
import type { TrackedItem } from './status.js'
import { MAX_ANCHOR_SECONDS } from './share.js'

export type Request =
  | { type: 'getState' }
  | { type: 'getContext'; tabId: number }
  | { type: 'save'; tabId: number; note: string; tags: string; anchorSeconds: number | null }
  | { type: 'retry'; id: string }
  | { type: 'recheck' }
  | { type: 'pair' }
  | { type: 'pairManual'; token: string; port: string | number }
  | { type: 'markSeen' }
  | { type: 'getSettings' }
  | { type: 'saveSettings'; settings: unknown }
  | { type: 'clearRecent' }

export type Reply<T = unknown> = { ok: true; data: T } | { ok: false; error: string }

/** What the popup shows about the current tab. */
export interface PageContext {
  url: string
  title: string
  /** `unsupported` pages cannot be saved. */
  kind: 'youtube' | 'page' | 'unsupported'
  unsupportedReason?: string
  youtube?: {
    videoId: string
    channel?: string
    /** Current playback position in whole seconds, when the player could be read. */
    currentSeconds?: number
    durationSeconds?: number
  }
  /** True for localhost and private-network pages. */
  privateHost: boolean
  /** What will accompany the link, in words, for the privacy line in the popup. */
  willSend: 'link' | 'transcript' | 'page-text'
}

export interface PopupState {
  connection: ConnectionState
  paired: boolean
  recent: TrackedItem[]
  /** The last problem from a save that had no popup open (shortcut or menu). */
  lastError: string | null
  defaults: { attachTime: boolean; defaultTags: string }
}

const ITEM_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

function isTabId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

/** Returns a typed request, or null for anything that is not one. */
export function parseRequest(raw: unknown): Request | null {
  if (!raw || typeof raw !== 'object') return null
  const message = raw as Record<string, unknown>
  switch (message['type']) {
    case 'getState':
    case 'recheck':
    case 'pair':
    case 'markSeen':
    case 'getSettings':
    case 'clearRecent':
      return { type: message['type'] }
    case 'getContext':
      return isTabId(message['tabId']) ? { type: 'getContext', tabId: message['tabId'] } : null
    case 'save': {
      const anchor = message['anchorSeconds']
      const anchorOk =
        anchor === null || (typeof anchor === 'number' && Number.isFinite(anchor) && anchor >= 0 && anchor <= MAX_ANCHOR_SECONDS)
      if (!isTabId(message['tabId']) || !anchorOk) return null
      if (typeof message['note'] !== 'string' || typeof message['tags'] !== 'string') return null
      return {
        type: 'save',
        tabId: message['tabId'],
        note: message['note'].slice(0, 20_000),
        tags: message['tags'].slice(0, 500),
        anchorSeconds: anchor as number | null,
      }
    }
    case 'retry':
      return typeof message['id'] === 'string' && ITEM_ID_RE.test(message['id']) ? { type: 'retry', id: message['id'] } : null
    case 'pairManual': {
      const port = message['port']
      if (typeof message['token'] !== 'string' || (typeof port !== 'string' && typeof port !== 'number')) return null
      return { type: 'pairManual', token: message['token'].slice(0, 500), port }
    }
    case 'saveSettings':
      return message['settings'] && typeof message['settings'] === 'object' ? { type: 'saveSettings', settings: message['settings'] } : null
    default:
      return null
  }
}

/** Requests that expose, change or set the token are for the options page only. */
export const OPTIONS_ONLY: readonly Request['type'][] = ['getSettings', 'saveSettings', 'pairManual']

/**
 * Accepts a message only from this extension's own pages. A content script
 * (including a script we inject ourselves) reports the web page's URL as its
 * sender URL, so it never matches the extension origin.
 */
export function isTrustedSender(
  sender: { id?: string; url?: string } | undefined,
  extension: { id: string; origin: string; optionsUrl: string },
  type: Request['type'],
): boolean {
  if (!sender || sender.id !== extension.id || typeof sender.url !== 'string') return false
  if (!sender.url.startsWith(`${extension.origin}/`)) return false
  if (OPTIONS_ONLY.includes(type)) return sender.url.split(/[?#]/)[0] === extension.optionsUrl
  return true
}
