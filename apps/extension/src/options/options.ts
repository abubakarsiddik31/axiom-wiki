/**
 * Options page: pairing (automatic or pasted token), what gets attached to a
 * save, the keyboard shortcut, and clearing history. Settings changes go
 * through the service worker, which validates them and keeps the token out of
 * ordinary settings writes.
 */
import { connectionHint, connectionLabel, type ConnectionState } from '../lib/pairing.js'
import type { Settings } from '../lib/settings.js'
import { parsePort } from '../lib/settings.js'
import { clear, el, logo } from '../ui/dom.js'
import { send } from '../ui/send.js'

const app = document.getElementById('app') as HTMLElement
const status = el('p', { class: 'notice', role: 'status', 'aria-live': 'polite', hidden: true })

function say(message: string, tone: 'info' | 'ok' | 'error' = 'info'): void {
  status.textContent = message
  status.className = `notice notice-${tone}`
  status.hidden = !message
}

function checkbox(id: string, label: string, help: string, checked: boolean, onChange: (value: boolean) => void): HTMLElement {
  const input = el('input', { id, type: 'checkbox' })
  input.checked = checked
  input.addEventListener('change', () => onChange(input.checked))
  return el('div', { class: 'option' }, el('label', { class: 'check', for: id }, input, el('span', { class: 'option-label' }, label)), el('p', { class: 'help', id: `${id}-help` }, help))
}

async function render(): Promise<void> {
  const settings = await send<Settings>({ type: 'getSettings' })
  const connection = await send<ConnectionState>({ type: 'recheck' })

  const save = async (patch: Partial<Settings>): Promise<void> => {
    try {
      await send<Settings>({ type: 'saveSettings', settings: patch })
      say('Saved.', 'ok')
    } catch (error) {
      say(error instanceof Error ? error.message : 'Could not save.', 'error')
    }
  }

  // Connection
  const pill = el('span', { class: `pill pill-${connection.kind === 'paired' ? 'ok' : connection.kind === 'offline' || connection.kind === 'error' ? 'bad' : 'warn'}` }, el('span', { class: 'dot', 'aria-hidden': 'true' }), connectionLabel(connection))

  const serverPort = el('input', { id: 'server-port', class: 'field mono short', type: 'text', inputmode: 'numeric', autocomplete: 'off' })
  serverPort.value = String(settings.serverPort)
  const pairAuto = el('button', { type: 'button', class: 'button button-primary' }, 'Pair automatically')
  pairAuto.addEventListener('click', () => {
    const port = parsePort(serverPort.value)
    if (!port) return say('The web server port must be a number between 1 and 65535.', 'error')
    pairAuto.disabled = true
    say('Looking for Axiom…')
    save({ serverPort: port })
      .then(() => send<ConnectionState>({ type: 'pair' }))
      .then(() => render())
      .then(() => say('Paired.', 'ok'))
      .catch((error: unknown) => say(error instanceof Error ? error.message : 'Could not pair.', 'error'))
      .finally(() => {
        pairAuto.disabled = false
      })
  })

  const token = el('input', { id: 'token', class: 'field mono', type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder: settings.token ? 'Token saved. Paste a new one to replace it.' : 'Paste the token' })
  const scoutPort = el('input', { id: 'scout-port', class: 'field mono short', type: 'text', inputmode: 'numeric', autocomplete: 'off' })
  scoutPort.value = String(settings.scoutPort)
  const reveal = el('button', { type: 'button', class: 'button button-small', 'aria-pressed': 'false' }, 'Show')
  reveal.addEventListener('click', () => {
    const show = token.type === 'password'
    token.type = show ? 'text' : 'password'
    reveal.textContent = show ? 'Hide' : 'Show'
    reveal.setAttribute('aria-pressed', String(show))
  })
  const pairManual = el('button', { type: 'button', class: 'button' }, 'Save and test')
  pairManual.addEventListener('click', () => {
    pairManual.disabled = true
    // An empty field keeps the saved token; only the port changes.
    const run = token.value.trim()
      ? send<ConnectionState>({ type: 'pairManual', token: token.value, port: scoutPort.value })
      : Promise.reject(new Error('Paste the token first.'))
    run
      .then(() => render())
      .then(() => say('Saved. The connection works.', 'ok'))
      .catch((error: unknown) => say(error instanceof Error ? error.message : 'Could not pair.', 'error'))
      .finally(() => {
        pairManual.disabled = false
      })
  })

  const defaultTags = el('input', { id: 'default-tags', class: 'field mono', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: 'read-later' })
  defaultTags.value = settings.defaultTags
  defaultTags.addEventListener('change', () => void save({ defaultTags: defaultTags.value }))

  const privateOption = checkbox(
    'send-private',
    'Include pages on localhost and private networks',
    'Off by default. Intranet pages, local dev servers and router pages are not sent unless you turn this on.',
    settings.sendPrivatePageText,
    (value) => void save({ sendPrivatePageText: value }),
  )

  const shortcuts = el('button', { type: 'button', class: 'button' }, 'Change shortcuts')
  shortcuts.addEventListener('click', () => void chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }))

  const clearButton = el('button', { type: 'button', class: 'button' }, 'Clear recent saves')
  clearButton.addEventListener('click', () => {
    send({ type: 'clearRecent' }).then(() => say('Cleared the list. Items already in Axiom are not affected.', 'ok'), () => say('Could not clear.', 'error'))
  })

  clear(app)
  app.append(
    el('header', { class: 'bar' }, el('div', { class: 'brand' }, logo(22), el('h1', { class: 'brand-name' }, 'Axiom Wiki settings'))),
    status,
    el(
      'section',
      { class: 'block', 'aria-labelledby': 'h-connection' },
      el('h2', { id: 'h-connection', class: 'section-label' }, 'Connection'),
      el('div', { class: 'row' }, pill, el('span', { class: 'help inline' }, connectionHint(connection))),
      el('h3', { class: 'sub' }, 'Automatic'),
      el('p', { class: 'help' }, 'Works when the Axiom web server runs with write access (the desktop app does). It looks for the token on 127.0.0.1 only.'),
      el('div', { class: 'row' }, el('label', { class: 'label inline', for: 'server-port' }, 'Web server port'), serverPort, pairAuto),
      el('h3', { class: 'sub' }, 'Paste a token'),
      el('p', { class: 'help' }, 'Copy the token from the Scout page in Axiom, or from the scout/token file in your wiki folder. It is stored in this browser profile only and never synced.'),
      el('label', { class: 'label', for: 'token' }, 'Scout token'),
      el('div', { class: 'row' }, token, reveal),
      el('div', { class: 'row' }, el('label', { class: 'label inline', for: 'scout-port' }, 'Scout port'), scoutPort, pairManual),
    ),
    el(
      'section',
      { class: 'block', 'aria-labelledby': 'h-saves' },
      el('h2', { id: 'h-saves', class: 'section-label' }, 'What a save includes'),
      el('p', { class: 'help' }, 'Every save sends the link, the page title, your note and tags to the Axiom listener on this computer. Options below add more.'),
      checkbox('attach-time', 'Save the playback time on YouTube', 'Pins your note to the moment in the video. You can still turn it off for a single save.', settings.attachTime, (value) => void save({ attachTime: value })),
      checkbox('attach-transcript', 'Read the YouTube transcript from the page', 'Uses your own YouTube session to read the captions, so Axiom does not have to download them. If it cannot, Axiom fetches the video itself.', settings.attachTranscript, (value) => void save({ attachTranscript: value })),
      checkbox('send-text', 'Send readable page text', 'Off by default. Sends the main text of ordinary pages to Axiom so it can compile pages you are signed in to. This includes the page body.', settings.sendPageText, (value) => void save({ sendPageText: value })),
      privateOption,
      checkbox('send-content', 'Send extra content to Axiom', 'Master switch for transcripts and page text. Turn it off to send only the link, title, note and tags.', settings.sendContent, (value) => void save({ sendContent: value })),
      el('label', { class: 'label', for: 'default-tags' }, 'Tags added to every save'),
      defaultTags,
    ),
    el(
      'section',
      { class: 'block', 'aria-labelledby': 'h-more' },
      el('h2', { id: 'h-more', class: 'section-label' }, 'Shortcuts and data'),
      el('p', { class: 'help' }, 'Alt+Shift+S opens the save panel. A second command, Quick save, saves the page without opening it and has no key until you assign one.'),
      el('div', { class: 'row' }, shortcuts, clearButton),
    ),
  )
  app.removeAttribute('aria-busy')
}

render().catch((error: unknown) => {
  say(error instanceof Error ? error.message : 'Could not load settings.', 'error')
  app.removeAttribute('aria-busy')
})
