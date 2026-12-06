import fs from 'node:fs'
import type http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { app, BrowserWindow, Menu, nativeImage, session, shell, Tray } from 'electron'

import {
  buildServeOptions,
  closeServer,
  resolveWebDir,
  startServer,
  type ScoutListenerState,
} from 'axiom-wiki/server'
import { findLocalConfig, getConfig, getLocalConfigError, type AxiomConfig } from 'axiom-wiki/config'
import { releaseLock } from 'axiom-wiki/lock'
import { scoutSummary } from 'axiom-wiki/scout'
import { scaffoldWiki } from 'axiom-wiki/wiki'

import { errorPage, setupPage, toDataUrl } from './pages.js'
import { formatScoutStatus } from './scout-status.js'
import { waitForApp } from './smoke.js'
import { parseArgs, resolveStartup, type StartupState } from './startup.js'
import {
  appOriginFromAddress,
  classifyNavigation,
  shouldHideOnClose,
  type NavigationDecision,
} from './url-policy.js'

/**
 * Axiom Wiki desktop shell. It owns the window, the tray and the process
 * lifecycle, and nothing else: the Axiom server runs in this process on a
 * loopback port and the window renders the same web app `axiom-wiki serve`
 * serves. There is deliberately no preload script and no IPC surface.
 */

const args = parseArgs(process.argv.slice(1))
const here = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_SCOUT_PORT = 1719

type View = { kind: 'app' } | { kind: 'static'; html: string }

let server: http.Server | null = null
let activeConfig: AxiomConfig | null = null
let appOrigin: string | null = null
let view: View | null = null
let window: BrowserWindow | null = null
let tray: Tray | null = null
let trayTimer: NodeJS.Timeout | null = null
let scoutState: ScoutListenerState | null = null
let lastTrayLabel = ''
let quitting = false
let shutdownDone = false
let smokeDir: string | null = null

function log(message: string): void {
  console.log(`[axiom-desktop] ${message}`)
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

// ── Navigation and permission policy ────────────────────────────────────────

function applyDecision(decision: NavigationDecision): void {
  if (decision.action === 'external' && !args.smoke) {
    void shell.openExternal(decision.url).catch(() => {})
  }
}

/** Applied to every web contents the app ever creates. */
app.on('web-contents-created', (_event, contents) => {
  contents.setWindowOpenHandler(({ url }) => {
    applyDecision(classifyNavigation(url, appOrigin))
    return { action: 'deny' }
  })
  const guard = (event: { preventDefault: () => void }, url: string) => {
    const decision = classifyNavigation(url, appOrigin)
    if (decision.action === 'allow') return
    event.preventDefault()
    applyDecision(decision)
  }
  contents.on('will-navigate', (event, url) => guard(event, url))
  contents.on('will-redirect', (event, url) => guard(event, url))
  contents.on('will-attach-webview', (event) => event.preventDefault())
})

function lockDownSession(): void {
  const ses = session.defaultSession
  // Deny by default. The web app needs no camera, microphone, geolocation,
  // notifications, clipboard-read, or device access.
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  ses.setPermissionCheckHandler(() => false)
  ses.setDevicePermissionHandler(() => false)
}

// ── Window ──────────────────────────────────────────────────────────────────

function loadView(win: BrowserWindow, next: View): Promise<void> {
  if (next.kind === 'app' && appOrigin) return win.loadURL(appOrigin)
  if (next.kind === 'static') return win.loadURL(toDataUrl(next.html))
  return Promise.resolve()
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 800,
    minHeight: 560,
    show: false,
    title: 'Axiom Wiki',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
    },
  })
  win.once('ready-to-show', () => {
    if (!args.smoke) win.show()
  })
  win.on('close', (event) => {
    if (shouldHideOnClose(process.platform, quitting)) {
      event.preventDefault()
      win.hide()
    }
  })
  win.on('closed', () => {
    if (window === win) window = null
  })
  return win
}

function showWindow(): void {
  if (!view) return
  if (!window || window.isDestroyed()) {
    window = createWindow()
    void loadView(window, view).catch((err: unknown) => log(`load failed: ${String(err)}`))
    return
  }
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
}

// ── Tray ────────────────────────────────────────────────────────────────────

function trayIcon(): Electron.NativeImage {
  const image = nativeImage.createFromPath(path.join(here, '..', 'assets', 'trayTemplate.png'))
  image.setTemplateImage(true)
  return image
}

function scoutLabel(): string {
  let pending: number | null = null
  if (activeConfig && scoutState?.state === 'listening') {
    try {
      pending = scoutSummary(activeConfig.wikiDir).pending
    } catch {
      pending = null
    }
  }
  return activeConfig
    ? formatScoutStatus(scoutState, pending)
    : 'Scout: not running (no wiki configured)'
}

function refreshTray(): void {
  if (!tray) return
  const label = scoutLabel()
  if (label === lastTrayLabel) return
  lastTrayLabel = label
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open Axiom', click: () => showWindow() },
      { type: 'separator' },
      { label, enabled: false },
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() },
    ]),
  )
}

function createTray(): void {
  tray = new Tray(trayIcon())
  tray.setToolTip('Axiom Wiki')
  tray.on('click', () => {
    if (process.platform !== 'darwin') showWindow()
  })
  refreshTray()
  trayTimer = setInterval(refreshTray, 5000)
  trayTimer.unref()
}

// ── Boot ────────────────────────────────────────────────────────────────────

async function smokeStartup(): Promise<StartupState> {
  // Smoke never reads the user's configuration or wiki: it boots a throwaway
  // wiki with a provider that is never called.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-desktop-smoke-'))
  smokeDir = root
  await scaffoldWiki(root)
  return {
    kind: 'ready',
    config: {
      provider: 'ollama',
      apiKey: '',
      model: 'smoke',
      wikiDir: root,
      rawDir: path.join(root, 'raw'),
      rerank: { provider: 'none' },
    },
  }
}

function configuredStartup(): StartupState {
  // A Finder/Dock launch starts in `/`, so a project directory can be given to
  // find a local `axiom/config.json`; otherwise the global store is used.
  if (args.projectDir) findLocalConfig(path.resolve(args.projectDir))
  return resolveStartup({ getConfig, getLocalConfigError })
}

function scoutPort(): number | undefined {
  if (args.smoke) return 0
  const raw = process.env['AXIOM_SCOUT_PORT']
  return raw ? Number(raw) : DEFAULT_SCOUT_PORT
}

async function boot(): Promise<void> {
  const startup = args.smoke ? await smokeStartup() : configuredStartup()
  if (startup.kind === 'needs-setup') {
    log(`setup needed: ${startup.reason}`)
    view = { kind: 'static', html: setupPage(startup.reason) }
    createTray()
    showWindow()
    return
  }

  const webDir = resolveWebDir()
  if (!webDir) {
    // Never fall back to the server-rendered legacy pages: the shell only
    // renders the web app.
    view = {
      kind: 'static',
      html: errorPage(
        'The web app is not built',
        'Run `pnpm build:all` from the repository root, then relaunch.',
      ),
    }
    createTray()
    showWindow()
    return
  }

  activeConfig = startup.config
  server = await startServer(
    buildServeOptions(
      startup.config,
      { port: 0, host: '127.0.0.1', allowWrite: true, scout: true, scoutPort: scoutPort() },
      {
        quiet: true,
        staticDir: webDir,
        onScoutState: (state) => {
          scoutState = state
          if (state.state === 'unavailable') log(`scout: ${state.error}`)
          refreshTray()
        },
      },
    ),
  )
  appOrigin = appOriginFromAddress(server.address())
  log(`serving ${startup.config.wikiDir} at ${appOrigin}`)

  view = { kind: 'app' }
  createTray()
  showWindow()
}

// ── Smoke test ──────────────────────────────────────────────────────────────

async function rendererValue<T>(win: BrowserWindow, script: string): Promise<T> {
  return (await win.webContents.executeJavaScript(script, true)) as T
}

async function runSmoke(): Promise<void> {
  const origin = appOrigin
  if (!origin || !window) throw new Error('The app did not start (no server or window).')
  const win = window

  await waitForApp(origin, { timeoutMs: 20_000 })

  // Write gating must still apply: a mutation without the header is refused.
  const refused = await fetch(`${origin}/api/v1/actions/page/delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
  if (refused.status < 400 || refused.status >= 500) {
    throw new Error(`A write without X-Axiom-Write answered ${refused.status}, expected 4xx.`)
  }

  // The renderer itself must mount the SPA and reach the API.
  const deadline = Date.now() + 20_000
  let mounted = 0
  while (Date.now() < deadline) {
    mounted = await rendererValue<number>(win, `document.getElementById('root')?.childElementCount ?? 0`)
    if (mounted > 0) break
    await sleep(200)
  }
  if (mounted === 0) throw new Error('The renderer never mounted the web app.')

  const status = await rendererValue<number>(win, `fetch('/api/v1/overview').then((r) => r.status)`)
  if (status !== 200) throw new Error(`/api/v1/overview answered ${status} in the renderer.`)

  // Scout reports through the same hook the tray uses.
  const scoutDeadline = Date.now() + 5_000
  while (scoutState?.state !== 'listening' && Date.now() < scoutDeadline) await sleep(100)
  if (scoutState?.state !== 'listening') throw new Error('Scout did not start listening.')
}

async function finishSmoke(error: unknown): Promise<never> {
  const failed = error !== null
  if (failed) console.error(`[axiom-desktop] smoke FAILED: ${error instanceof Error ? error.message : String(error)}`)
  else log('smoke ok')
  await shutdown()
  // Only the throwaway wiki is removed here. The browser profile is reset at
  // the start of the next smoke run, because deleting it while Chromium is
  // still flushing makes it log cache errors.
  if (smokeDir) fs.rmSync(smokeDir, { recursive: true, force: true })
  app.exit(failed ? 1 : 0)
  // app.exit does not return.
  return undefined as never
}

// ── Shutdown ────────────────────────────────────────────────────────────────

async function shutdown(): Promise<void> {
  if (trayTimer) clearInterval(trayTimer)
  trayTimer = null
  tray?.destroy()
  tray = null

  const running = server
  server = null
  if (running) {
    // Closes the HTTP server, the Scout listener, the wiki/ watcher and the
    // maintenance timer; a hung close must not block quitting forever.
    const closed = await Promise.race([
      closeServer(running).then(() => true),
      sleep(5000).then(() => false),
    ])
    log(closed ? 'server closed' : 'server close timed out, quitting anyway')
  }
  // The compilation lock is PID-based and only released if this process holds
  // it, so another process's lock is never touched.
  if (activeConfig) releaseLock(activeConfig.wikiDir)
}

app.on('before-quit', (event) => {
  quitting = true
  if (shutdownDone) return
  event.preventDefault()
  log('shutting down')
  shutdown()
    .catch((err: unknown) => log(`shutdown error: ${String(err)}`))
    .finally(() => {
      shutdownDone = true
      // Everything is already stopped. Exit directly: re-entering app.quit()
      // after an interrupted quit sequence can stall with no windows left.
      app.exit(0)
    })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('activate', () => showWindow())

// SIGINT/SIGTERM need no handler: Electron turns them into app.quit(), which
// runs the before-quit shutdown above.
process.on('unhandledRejection', (reason) => log(`unhandled rejection: ${String(reason)}`))

// ── Entry ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  if (args.smoke) {
    // An isolated profile, and no single-instance lock, so a smoke run works
    // while the real app is open.
    const profileDir = path.join(os.tmpdir(), `axiom-desktop-smoke-profile-${process.getuid?.() ?? 0}`)
    fs.rmSync(profileDir, { recursive: true, force: true })
    fs.mkdirSync(profileDir, { recursive: true })
    app.setPath('userData', profileDir)
    // No disk cache: aborted requests at shutdown would otherwise log errors.
    app.commandLine.appendSwitch('disable-http-cache')
  } else if (!app.requestSingleInstanceLock()) {
    app.quit()
    return
  } else {
    app.on('second-instance', () => showWindow())
  }

  await app.whenReady()
  lockDownSession()

  if (args.smoke) {
    const timer = setTimeout(() => void finishSmoke(new Error('timed out after 60s')), 60_000)
    timer.unref()
  }

  try {
    await boot()
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (args.smoke) return finishSmoke(err)
    log(`boot failed: ${message}`)
    view = { kind: 'static', html: errorPage('Axiom Wiki could not start', message) }
    if (!tray) createTray()
    showWindow()
    return
  }

  if (args.smoke) {
    try {
      await runSmoke()
      await finishSmoke(null)
    } catch (err) {
      await finishSmoke(err)
    }
  }
}

void main()
