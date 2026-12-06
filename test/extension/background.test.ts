import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

/**
 * The service worker against a stand-in for the `chrome` object: only what its
 * start-up and its message handler touch. Behaviour that needs a real browser is
 * in `pnpm e2e:extension`; these cover what regressed there.
 */
const EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop'
// Node reports the origin of a `chrome-extension:` URL as "null", unlike Chrome, so the stand-in uses an http origin.
const ORIGIN = `http://${EXTENSION_ID}`

type MessageListener = (raw: unknown, sender: { id?: string; url?: string }, sendResponse: (reply: unknown) => void) => boolean

const calls = { setAccessLevel: [] as unknown[] }
let onMessage: MessageListener | undefined
let tab: { id: number; url?: string; title?: string } = { id: 7 }

const event = () => ({ addListener: vi.fn() })
const store: Record<string, unknown> = {}

const fakeChrome = {
  runtime: {
    id: EXTENSION_ID,
    getURL: (file: string) => `${ORIGIN}/${file}`,
    onMessage: { addListener: (listener: MessageListener) => (onMessage = listener) },
    onInstalled: event(),
    onStartup: event(),
  },
  storage: {
    local: {
      get: async (key: string) => ({ [key]: store[key] }),
      set: async (items: Record<string, unknown>) => void Object.assign(store, items),
      remove: async (key: string) => void delete store[key],
      setAccessLevel: async (options: unknown) => void calls.setAccessLevel.push(options),
    },
  },
  action: {
    setBadgeText: async () => undefined,
    setBadgeBackgroundColor: async () => undefined,
    setBadgeTextColor: async () => undefined,
    setTitle: async () => undefined,
  },
  alarms: { get: async () => undefined, create: async () => undefined, clear: async () => true, onAlarm: event() },
  contextMenus: { removeAll: vi.fn(), create: vi.fn(), onClicked: event() },
  commands: { onCommand: event() },
  tabs: { get: async () => tab, query: async () => [] },
  i18n: { getUILanguage: () => 'en-US' },
}

function ask(request: unknown): Promise<{ ok: boolean; data?: any; error?: string }> {
  return new Promise((resolve) => {
    expect(onMessage).toBeDefined()
    onMessage!(request, { id: EXTENSION_ID, url: `${ORIGIN}/popup.html` }, resolve as (reply: unknown) => void)
  })
}

describe('service worker', () => {
  beforeAll(async () => {
    vi.stubGlobal('chrome', fakeChrome)
    await import('../../apps/extension/src/background.js')
  })

  afterAll(() => {
    vi.unstubAllGlobals()
  })

  it('keeps the token readable only from the extension’s own pages and worker', () => {
    // Scripts injected into web pages (the article reader) are content scripts; by default they can read chrome.storage.local.
    expect(calls.setAccessLevel).toEqual([{ accessLevel: 'TRUSTED_CONTEXTS' }])
  })
})
