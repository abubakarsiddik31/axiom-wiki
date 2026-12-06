/**
 * Service worker: the only part of the extension that talks to Scout.
 *
 * It owns settings, the list of recent saves, polling, the toolbar badge, the
 * context menu and the keyboard command. The popup and options page ask it to
 * do things through `chrome.runtime.sendMessage`; it answers only to this
 * extension's own pages (see `isTrustedSender`).
 *
 * A service worker can be stopped at any time, so nothing important lives in
 * memory: settings and recent saves are in chrome.storage.local, and polling is
 * resumed from there on every start (plus an alarm while saves are in flight).
 */
import { captureArticle, captureYouTube, readTime } from './capture-page.js'
import { ScoutClient, scoutBaseUrl, type FetchLike } from './lib/client.js'
import { contentPlan } from './lib/capture.js'
import { describeError } from './lib/errors.js'
import { isTrustedSender, parseRequest, type PageContext, type PopupState, type Reply, type Request } from './lib/messages.js'
import { checkConnection, discoverFromServer, normalizeManualPairing, type ConnectionState } from './lib/pairing.js'
import { DEFAULT_SETTINGS, SETTINGS_KEY, normalizeSettings, type Settings } from './lib/settings.js'
import { buildShareBody, type ShareContent } from './lib/share.js'
import { applyQueue, applyView, badgeFor, createPoller, inFlight, markSeen, trackShare, type TrackedItem } from './lib/status.js'
import { classifyUrl, isPrivateHost } from './lib/url.js'

const RECENT_KEY = 'recent'
const ERROR_KEY = 'lastError'
const POLL_ALARM = 'axiom-poll'

const doFetch: FetchLike = (input, init) => fetch(input, init)

// The Scout token lives in chrome.storage.local. By default that area is also readable from content
// scripts, and the article reader is injected into pages as one. Restrict it to the extension's own
// pages and worker so nothing running in a web page's context can reach the token. Done on every
// worker start, before anything is injected.
void chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => undefined)

// ── Storage ───────────────────────────────────────────────────────────────

async function loadSettings(): Promise<Settings> {
  const stored = await chrome.storage.local.get(SETTINGS_KEY)
  return normalizeSettings(stored[SETTINGS_KEY])
}

async function storeSettings(settings: Settings): Promise<void> {
  await chrome.storage.local.set({ [SETTINGS_KEY]: settings })
}

async function loadRecent(): Promise<TrackedItem[]> {
  const stored = await chrome.storage.local.get(RECENT_KEY)
  const recent = stored[RECENT_KEY]
  return Array.isArray(recent) ? (recent as TrackedItem[]) : []
}

let recentLock: Promise<unknown> = Promise.resolve()

/** Read-modify-write on the recent list, one at a time, so a poll and a save cannot overwrite each other. */
function updateRecent(change: (items: TrackedItem[]) => TrackedItem[]): Promise<TrackedItem[]> {
  const run = recentLock.then(async () => {
    const next = change(await loadRecent())
    await chrome.storage.local.set({ [RECENT_KEY]: next })
    return next
  })
  recentLock = run.catch(() => undefined)
  return run
}

async function loadError(): Promise<string | null> {
  const stored = await chrome.storage.local.get(ERROR_KEY)
  return typeof stored[ERROR_KEY] === 'string' ? (stored[ERROR_KEY] as string) : null
}

async function setError(message: string | null): Promise<void> {
  if (message) await chrome.storage.local.set({ [ERROR_KEY]: message })
  else await chrome.storage.local.remove(ERROR_KEY)
}

function clientFor(settings: Settings): ScoutClient {
  return new ScoutClient({ baseUrl: scoutBaseUrl(settings.scoutPort), token: settings.token, fetch: doFetch })
}

// ── Badge and polling ─────────────────────────────────────────────────────

const BADGE_COLORS = {
  working: { background: '#3f3f46', text: '#f4f4f5' },
  done: { background: '#06b6d4', text: '#09090b' },
  attention: { background: '#f59e0b', text: '#09090b' },
  none: { background: '#3f3f46', text: '#f4f4f5' },
} as const

async function refreshBadge(items?: TrackedItem[]): Promise<void> {
  const recent = items ?? (await loadRecent())
  const badge = badgeFor(recent, await loadError())
  const colors = BADGE_COLORS[badge.kind]
  await chrome.action.setBadgeText({ text: badge.text })
  await chrome.action.setBadgeBackgroundColor({ color: colors.background })
  await chrome.action.setBadgeTextColor({ color: colors.text })
  await chrome.action.setTitle({ title: badge.title })

  // The alarm is the safety net that wakes a stopped worker while saves are in flight.
  if (inFlight(recent).length > 0) {
    if (!(await chrome.alarms.get(POLL_ALARM))) await chrome.alarms.create(POLL_ALARM, { periodInMinutes: 0.5 })
  } else {
    await chrome.alarms.clear(POLL_ALARM)
  }
}

const poller = createPoller({
  async tick() {
    const settings = await loadSettings()
    const pending = inFlight(await loadRecent()).map((item) => item.id)
    if (pending.length === 0 || !settings.token) return 0
    const queue = await clientFor(settings).queue(pending)
    const next = await updateRecent((items) => applyQueue(items, queue))
    await refreshBadge(next)
    return inFlight(next).length
  },
})

async function resume(): Promise<void> {
  const recent = await loadRecent()
  await refreshBadge(recent)
  if (inFlight(recent).length > 0) poller.kick()
}

// ── Pairing and connection ────────────────────────────────────────────────

async function connection(settings: Settings, timeoutMs = 2500): Promise<ConnectionState> {
  return checkConnection({ scoutPort: settings.scoutPort, token: settings.token, fetch: doFetch, timeoutMs })
}

// ── Page capture ──────────────────────────────────────────────────────────

function withTimeout<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([work, new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms))])
}

/**
 * Chrome leaves the address out of a tab the extension has no access to. With the toolbar button
 * that is only ever a browser page (chrome://, the Web Store, a PDF viewer), not a page the
 * person could have saved, so say that instead of asking them to try again.
 */
const UNREADABLE_TAB = 'This page cannot be saved. Only web pages (http and https) can be.'

function describePage(tab: chrome.tabs.Tab): { url: string; title: string } | null {
  return typeof tab.url === 'string' && tab.url ? { url: tab.url, title: tab.title ?? '' } : null
}

async function pageContext(tabId: number, settings: Settings): Promise<PageContext> {
  const tab = await chrome.tabs.get(tabId)
  const page = describePage(tab)
  if (!page) {
    return {
      url: '',
      title: '',
      kind: 'unsupported',
      unsupportedReason: UNREADABLE_TAB,
      privateHost: false,
      willSend: 'link',
    }
  }
  const klass = classifyUrl(page.url)
  const plan = contentPlan(settings, klass, page.url)
  const base = {
    url: page.url,
    title: page.title,
    privateHost: klass.kind === 'unsupported' ? false : isPrivateHost(page.url),
    willSend: plan === 'transcript' ? ('transcript' as const) : plan === 'article' ? ('page-text' as const) : ('link' as const),
  }
  if (klass.kind === 'unsupported') return { ...base, kind: 'unsupported', unsupportedReason: klass.reason }
  if (klass.kind === 'youtube') {
    const currentSeconds = await readTime(tabId)
    return { ...base, kind: 'youtube', youtube: { videoId: klass.videoId, ...(currentSeconds !== null ? { currentSeconds } : {}) } }
  }
  return { ...base, kind: 'page' }
}

interface SaveRequest {
  tab: chrome.tabs.Tab
  note: string
  tags: string
  /** Seconds, none, or "read the player now" (shortcut and menu saves). */
  anchor: number | null | 'auto'
}

interface SaveOutcome {
  added: number
  duplicates: number
  warnings: string[]
}

/** Captures what the page offers, builds the share body, sends it, and starts tracking it. */
async function save(request: SaveRequest): Promise<SaveOutcome> {
  const settings = await loadSettings()
  if (!settings.token) throw new Error('Not paired yet. Open the extension and pair it with Axiom first.')

  const page = describePage(request.tab)
  const tabId = request.tab.id
  if (!page || tabId === undefined) throw new Error(UNREADABLE_TAB)
  const klass = classifyUrl(page.url)
  if (klass.kind === 'unsupported') throw new Error(klass.reason)

  const warnings: string[] = []
  const plan = contentPlan(settings, klass, page.url)
  let content: ShareContent | null = null
  let title = page.title
  let anchorSeconds: number | null = null

  if (klass.kind === 'youtube') {
    let playerSeconds: number | null = null
    if (plan === 'transcript') {
      const captured = await withTimeout(captureYouTube(tabId, klass.videoId), 20_000, null)
      if (captured) {
        content = captured.content
        if (captured.title) title = captured.title
        playerSeconds = captured.currentSeconds ?? null
        if (!captured.content) warnings.push('No transcript could be read from the page, so Axiom will fetch it.')
      }
    }
    if (request.anchor === 'auto') {
      if (settings.attachTime) anchorSeconds = playerSeconds ?? (await readTime(tabId))
    } else {
      anchorSeconds = request.anchor
    }
  } else if (plan === 'article') {
    const article = await withTimeout(captureArticle(tabId), 10_000, null)
    if (article) {
      content = article
      if (article.title && !title) title = article.title
    }
  }

  const tags = [settings.defaultTags, request.tags].filter(Boolean).join(',')
  const built = buildShareBody({
    url: page.url,
    title,
    note: request.note,
    tags,
    capturedAt: new Date(),
    anchorSeconds,
    content,
  })
  if (!built.ok) throw new Error(built.error)
  warnings.push(...built.warnings)

  const result = await clientFor(settings).shareWithFallback(built.body)
  if (result.droppedContent) warnings.push('Axiom did not accept the extra text, so only the link and your note were saved.')

  const next = await updateRecent((items) => trackShare(items, result.items, { url: built.body.url, title, now: new Date() }))
  await setError(null)
  await refreshBadge(next)
  poller.kick(true)
  return { added: result.added, duplicates: result.duplicates, warnings }
}

/** A save with no popup (shortcut or menu): problems go to the badge and the next popup. */
async function saveQuietly(request: SaveRequest): Promise<void> {
  try {
    await save(request)
  } catch (error) {
    await setError(describeError(error))
    await refreshBadge()
  }
}

// ── Requests from the popup and options page ──────────────────────────────

async function handle(request: Request): Promise<unknown> {
  switch (request.type) {
    case 'getState': {
      const settings = await loadSettings()
      const state = await connection(settings)
      const recent = await loadRecent()
      if (state.kind === 'paired' && inFlight(recent).length > 0) poller.kick(true)
      const popup: PopupState = {
        connection: state,
        paired: state.kind === 'paired',
        recent,
        lastError: await loadError(),
        defaults: { attachTime: settings.attachTime, defaultTags: settings.defaultTags },
      }
      return popup
    }
    case 'getContext':
      return pageContext(request.tabId, await loadSettings())
    case 'save': {
      const tab = await chrome.tabs.get(request.tabId)
      return save({ tab, note: request.note, tags: request.tags, anchor: request.anchorSeconds })
    }
    case 'retry': {
      const settings = await loadSettings()
      const view = await clientFor(settings).retry(request.id)
      if (view) {
        const next = await updateRecent((items) => applyView(items, view))
        await refreshBadge(next)
      }
      poller.kick(true)
      return null
    }
    case 'recheck': {
      const settings = await loadSettings()
      const state = await connection(settings)
      if (state.kind === 'paired') poller.kick(true)
      return state
    }
    case 'markSeen': {
      const next = await updateRecent((items) => markSeen(items))
      await setError(null)
      await refreshBadge(next)
      return null
    }
    case 'clearRecent': {
      const next = await updateRecent(() => [])
      await setError(null)
      await refreshBadge(next)
      return null
    }
    case 'pair': {
      const settings = await loadSettings()
      const found = await discoverFromServer(settings.serverPort, doFetch)
      if (!found.ok) throw new Error(found.message)
      await storeSettings({ ...settings, token: found.token, scoutPort: found.scoutPort })
      return connection({ ...settings, token: found.token, scoutPort: found.scoutPort })
    }
    case 'pairManual': {
      const settings = await loadSettings()
      const manual = normalizeManualPairing({ token: request.token, port: request.port })
      if (!manual.ok) throw new Error(manual.error)
      const state = await connection({ ...settings, token: manual.token, scoutPort: manual.scoutPort })
      if (state.kind === 'bad-token') throw new Error("Axiom is running but didn't accept that token.")
      await storeSettings({ ...settings, token: manual.token, scoutPort: manual.scoutPort })
      return state
    }
    case 'getSettings':
      return loadSettings()
    case 'saveSettings': {
      const current = await loadSettings()
      // The token only changes through pairing, never through a settings write.
      const merged = normalizeSettings({ ...current, ...(request.settings as object), token: current.token })
      await storeSettings(merged)
      return merged
    }
  }
}

chrome.runtime.onMessage.addListener((raw: unknown, sender, sendResponse: (reply: Reply) => void) => {
  const request = parseRequest(raw)
  const extension = {
    id: chrome.runtime.id,
    origin: new URL(chrome.runtime.getURL('')).origin,
    optionsUrl: chrome.runtime.getURL('options.html'),
  }
  if (!request || !isTrustedSender(sender, extension, request.type)) {
    sendResponse({ ok: false, error: 'Request not allowed.' })
    return false
  }
  handle(request).then(
    (data) => sendResponse({ ok: true, data }),
    (error: unknown) => sendResponse({ ok: false, error: describeError(error) }),
  )
  return true
})

// ── Context menu, keyboard command, alarm, lifecycle ──────────────────────

function installMenus(): void {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'save-page', title: 'Save page to Axiom', contexts: ['page'] })
    chrome.contextMenus.create({ id: 'save-selection', title: 'Save selection to Axiom', contexts: ['selection'] })
  })
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab) return
  if (info.menuItemId === 'save-page') {
    void saveQuietly({ tab, note: '', tags: '', anchor: 'auto' })
  } else if (info.menuItemId === 'save-selection') {
    void saveQuietly({ tab, note: info.selectionText ?? '', tags: '', anchor: 'auto' })
  }
})

chrome.commands.onCommand.addListener((command) => {
  if (command !== 'quick-save') return
  void chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(([tab]) => {
    if (tab) return saveQuietly({ tab, note: '', tags: '', anchor: 'auto' })
    return undefined
  })
})

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === POLL_ALARM) poller.kick()
})

chrome.runtime.onInstalled.addListener((details) => {
  installMenus()
  if (details.reason === 'install') {
    void chrome.storage.local.set({ [SETTINGS_KEY]: DEFAULT_SETTINGS })
  }
  void resume()
})

chrome.runtime.onStartup.addListener(() => {
  void resume()
})

// The worker may have been started by an event after being stopped: pick up where polling left off.
void resume()
