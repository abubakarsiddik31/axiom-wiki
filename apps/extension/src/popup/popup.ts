/**
 * The toolbar popup: what is being saved, a note, tags, the YouTube time chip,
 * the connection state, and live status of recent saves. It never talks to
 * Scout itself; every action is a message to the service worker. All text is
 * inserted with text nodes, so page titles and server messages cannot inject markup.
 */
import { describeItem } from '../lib/labels.js'
import type { PageContext, PopupState } from '../lib/messages.js'
import { connectionHint, connectionLabel, type ConnectionState } from '../lib/pairing.js'
import { formatClock, parseClock } from '../lib/share.js'
import type { TrackedItem } from '../lib/status.js'
import { clear, el, logo } from '../ui/dom.js'
import { send } from '../ui/send.js'

const isMac = /Mac|iPhone|iPad/.test(navigator.platform)
const SUBMIT_HINT = isMac ? 'Cmd+Enter' : 'Ctrl+Enter'

const app = document.getElementById('app') as HTMLElement

let tabId: number | null = null
let context: PageContext | null = null
let state: PopupState | null = null
let autoPairTried = false

// Static regions, built once so typing is never interrupted by a re-render.
const pill = el('span', { class: 'pill', role: 'status' })
const recheck = el('button', { type: 'button', class: 'icon-button', 'aria-label': 'Check the connection again', title: 'Check again' }, '↻')
const notice = el('div', { class: 'notice', role: 'status', 'aria-live': 'polite', hidden: true })
const pairPanel = el('section', { class: 'panel', 'aria-label': 'Pair with Axiom', hidden: true })
const capture = el('section', { class: 'capture', 'aria-label': 'Save this page' })
const recentList = el('ul', { class: 'recent-list', 'aria-label': 'Recent saves' })
const recentSection = el(
  'section',
  { class: 'recent', 'aria-labelledby': 'recent-heading', hidden: true },
  el('h2', { id: 'recent-heading', class: 'section-label' }, 'Recent saves'),
  recentList,
)

app.append(
  el('header', { class: 'bar' }, el('div', { class: 'brand' }, logo(), el('span', { class: 'brand-name' }, 'Axiom Wiki')), el('div', { class: 'bar-end' }, pill, recheck)),
  notice,
  pairPanel,
  capture,
  recentSection,
)

function showNotice(message: string, tone: 'info' | 'error' | 'ok' = 'info'): void {
  notice.textContent = message
  notice.className = `notice notice-${tone}`
  notice.hidden = !message
}

function renderPill(connection: ConnectionState): void {
  const tone = connection.kind === 'paired' ? 'ok' : connection.kind === 'offline' || connection.kind === 'error' ? 'bad' : 'warn'
  pill.className = `pill pill-${tone}`
  pill.replaceChildren(el('span', { class: 'dot', 'aria-hidden': 'true' }), connectionLabel(connection))
  pill.title = connectionHint(connection)
}

function renderPairPanel(connection: ConnectionState): void {
  clear(pairPanel)
  const needsPairing = connection.kind === 'not-paired' || connection.kind === 'bad-token'
  const offline = connection.kind === 'offline' || connection.kind === 'error'
  pairPanel.hidden = !(needsPairing || offline)
  if (pairPanel.hidden) return

  const message = el('p', { class: 'panel-text' }, connectionHint(connection))
  const actions = el('div', { class: 'row' })
  if (needsPairing) {
    const pair = el('button', { type: 'button', class: 'button button-primary' }, 'Pair automatically')
    pair.addEventListener('click', () => void pairNow(pair))
    actions.append(pair)
  }
  const settings = el('button', { type: 'button', class: 'button' }, needsPairing ? 'Paste token' : 'Open settings')
  settings.addEventListener('click', () => void chrome.runtime.openOptionsPage())
  actions.append(settings)
  pairPanel.append(el('h2', { class: 'panel-title' }, connectionLabel(connection)), message, actions)
}

async function pairNow(button: HTMLButtonElement): Promise<void> {
  button.disabled = true
  showNotice('Looking for Axiom…')
  try {
    const next = await send<ConnectionState>({ type: 'pair' })
    showNotice(next.kind === 'paired' ? 'Paired.' : connectionHint(next), next.kind === 'paired' ? 'ok' : 'info')
    await refresh()
  } catch (error) {
    showNotice(error instanceof Error ? error.message : 'Could not pair.', 'error')
    button.disabled = false
  }
}

// ── Capture form ──────────────────────────────────────────────────────────

const WILL_SEND: Record<PageContext['willSend'], string> = {
  link: 'Sends the link, the title and your note.',
  transcript: 'Also reads the transcript from this page.',
  'page-text': 'Also sends the readable text of this page.',
}

function host(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.hostname}${parsed.pathname === '/' ? '' : parsed.pathname}`
  } catch {
    return url
  }
}

function renderCapture(): void {
  clear(capture)
  const page = context
  if (!page) return
  if (page.kind === 'unsupported') {
    capture.append(el('p', { class: 'panel-text' }, page.unsupportedReason ?? 'This page cannot be saved.'))
    return
  }

  const note = el('textarea', { id: 'note', class: 'field', rows: 4, maxlength: 4000, placeholder: 'Why does this matter?' })
  const tags = el('input', { id: 'tags', class: 'field mono', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: 'read-later, research' })
  tags.value = state?.defaults.defaultTags ?? ''
  const save = el('button', { type: 'button', class: 'button button-primary', id: 'save' }, 'Save to Axiom')
  const timeError = el('p', { class: 'field-error', id: 'time-error', hidden: true }, 'Use a time like 12:34 or 1:02:03.')

  let useTime: HTMLInputElement | null = null
  let timeInput: HTMLInputElement | null = null
  let timeRow: HTMLElement | null = null
  if (page.kind === 'youtube') {
    const seconds = page.youtube?.currentSeconds
    useTime = el('input', { id: 'use-time', type: 'checkbox' })
    useTime.checked = (state?.defaults.attachTime ?? true) && seconds !== undefined
    useTime.disabled = seconds === undefined
    timeInput = el('input', { id: 'time', class: 'field mono time', type: 'text', inputmode: 'numeric', autocomplete: 'off', 'aria-label': 'Playback time', 'aria-describedby': 'time-error' })
    timeInput.value = seconds !== undefined ? formatClock(seconds) : ''
    timeInput.disabled = !useTime.checked
    const now = el('button', { type: 'button', class: 'button button-small' }, 'Now')
    now.addEventListener('click', () => void refreshTime(timeInput as HTMLInputElement, useTime as HTMLInputElement))
    useTime.addEventListener('change', () => {
      ;(timeInput as HTMLInputElement).disabled = !(useTime as HTMLInputElement).checked
      timeError.hidden = true
    })
    timeRow = el(
      'div',
      { class: 'row time-row' },
      el('label', { class: 'check', for: 'use-time' }, useTime, el('span', {}, 'Save at')),
      timeInput,
      now,
    )
  }

  const submit = async () => {
    if (tabId === null) return
    let anchorSeconds: number | null = null
    if (useTime && timeInput && useTime.checked) {
      const parsed = parseClock(timeInput.value)
      if (parsed === null) {
        timeError.hidden = false
        timeInput.setAttribute('aria-invalid', 'true')
        timeInput.focus()
        return
      }
      anchorSeconds = parsed
    }
    timeError.hidden = true
    timeInput?.removeAttribute('aria-invalid')
    save.disabled = true
    save.textContent = 'Saving…'
    try {
      const outcome = await send<{ added: number; duplicates: number; warnings: string[] }>({
        type: 'save',
        tabId,
        note: note.value,
        tags: tags.value,
        anchorSeconds,
      })
      const again = outcome.added === 0 && outcome.duplicates > 0
      const lines = [again ? 'Already in your queue. Your note was added to it.' : 'Saved. Axiom is working on it.', ...outcome.warnings]
      showNotice(lines.join(' '), 'ok')
      note.value = ''
      await loadState()
    } catch (error) {
      showNotice(error instanceof Error ? error.message : 'Could not save.', 'error')
    } finally {
      save.disabled = false
      save.textContent = 'Save to Axiom'
    }
  }
  save.addEventListener('click', () => void submit())
  capture.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      void submit()
    }
  })

  capture.append(
    el(
      'div',
      { class: 'page-card' },
      el('span', { class: 'kind' }, page.kind === 'youtube' ? 'YouTube' : 'Page'),
      el('p', { class: 'page-title', title: page.title }, page.title || host(page.url)),
      el('p', { class: 'page-url mono', title: page.url }, host(page.url)),
    ),
    el('label', { class: 'label', for: 'note' }, 'Your note'),
    note,
    ...(timeRow ? [timeRow] : []),
    timeError,
    el('label', { class: 'label', for: 'tags' }, 'Tags'),
    tags,
    el('p', { class: 'privacy' }, page.privateHost ? `${WILL_SEND.link} This is a private address, so page text is not sent.` : WILL_SEND[page.willSend]),
    el('div', { class: 'row actions' }, save, el('span', { class: 'hint mono' }, SUBMIT_HINT)),
  )
  note.focus()
}

async function refreshTime(input: HTMLInputElement, toggle: HTMLInputElement): Promise<void> {
  if (tabId === null) return
  try {
    const next = await send<PageContext>({ type: 'getContext', tabId })
    const seconds = next.youtube?.currentSeconds
    if (seconds !== undefined) {
      input.value = formatClock(seconds)
      toggle.checked = true
      input.disabled = false
    }
  } catch {
    /* keep the old value; the person can still type one */
  }
}

// ── Recent saves ──────────────────────────────────────────────────────────

function renderRecent(items: TrackedItem[]): void {
  recentSection.hidden = items.length === 0
  clear(recentList)
  for (const item of items.slice(0, 8)) {
    const label = describeItem(item)
    const chip = el('span', { class: `chip chip-${label.tone}${label.tone === 'working' ? ' pulse' : ''}` }, label.label)
    const actions = el('div', { class: 'item-actions' })
    if (label.openUrl) {
      actions.append(el('a', { class: 'link', href: label.openUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Open'))
    }
    if (label.canRetry) {
      const retry = el('button', { type: 'button', class: 'button button-small' }, 'Retry')
      retry.addEventListener('click', () => {
        retry.disabled = true
        send({ type: 'retry', id: item.id }).catch((error: unknown) => {
          showNotice(error instanceof Error ? error.message : 'Could not retry.', 'error')
          retry.disabled = false
        })
      })
      actions.append(retry)
    }
    recentList.append(
      el(
        'li',
        { class: 'item' },
        el('div', { class: 'item-main' }, el('p', { class: 'item-title', title: item.title }, item.title || host(item.url)), el('p', { class: 'item-detail' }, label.detail)),
        el('div', { class: 'item-side' }, chip, actions),
      ),
    )
  }
}

// ── Load and refresh ──────────────────────────────────────────────────────

async function loadState(): Promise<void> {
  state = await send<PopupState>({ type: 'getState' })
  renderPill(state.connection)
  renderPairPanel(state.connection)
  renderRecent(state.recent)
  if (state.lastError) showNotice(state.lastError, 'error')
}

async function refresh(): Promise<void> {
  await loadState()
  if (tabId !== null) context = await send<PageContext>({ type: 'getContext', tabId })
  renderCapture()
}

async function start(): Promise<void> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  tabId = tab?.id ?? null
  try {
    await loadState()
    if (state && state.connection.kind === 'not-paired' && !autoPairTried) {
      // First run: the desktop app (or serve --allow-write) can hand over the token.
      autoPairTried = true
      try {
        await send<ConnectionState>({ type: 'pair' })
        await loadState()
      } catch {
        /* the pairing panel explains what to do */
      }
    }
    if (tabId !== null) context = await send<PageContext>({ type: 'getContext', tabId })
    renderCapture()
  } catch (error) {
    showNotice(error instanceof Error ? error.message : 'Something went wrong.', 'error')
  } finally {
    app.removeAttribute('aria-busy')
  }
  // Show results once, then let the toolbar badge clear.
  window.setTimeout(() => void send({ type: 'markSeen' }).catch(() => undefined), 1200)
}

recheck.addEventListener('click', () => {
  recheck.disabled = true
  showNotice('')
  send<ConnectionState>({ type: 'recheck' })
    .then(() => refresh())
    .catch((error: unknown) => showNotice(error instanceof Error ? error.message : 'Could not check.', 'error'))
    .finally(() => {
      recheck.disabled = false
    })
})

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') window.close()
})

// The service worker polls and writes the list; the popup only has to redraw it.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes['recent'] && state) {
    state.recent = (changes['recent'].newValue as TrackedItem[] | undefined) ?? []
    renderRecent(state.recent)
  }
})

void start()
