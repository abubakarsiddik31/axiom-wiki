/**
 * Launching a real Chromium with the built extension, and the fixture routing
 * that keeps every page offline.
 *
 * Two copies of the extension are loaded side by side:
 *  - `primary` is `apps/extension/dist` exactly as built. Almost every check uses it.
 *  - `shim` is a copy of the same bundle with a few lines in front of it that
 *    remember the context-menu and keyboard-command listeners, plus site access
 *    for the fixture origins. A context-menu click and a command key cannot be
 *    produced from a script, and `activeTab` is only granted by a real click, so
 *    this copy is the only way to run those two handlers inside a real worker.
 *    The code under test is the same bundle.
 */
import { listTargets } from './cdp.js'
import { chromium, type BrowserContext, type Route, type Worker } from 'playwright-core'
import fs from 'fs'
import os from 'os'
import path from 'path'

import { NO_CAPTIONS_ID, NO_CAPTIONS_TITLE, SELECTION_URL, VIDEO_ID, VIDEO_TITLE, VTT_ID, VTT_TITLE, articlePage, json3, privateArticlePage, selectionPage, vtt, watchPage } from './fixtures.js'

/** Hosts a real YouTube watch page needs, for the optional best-effort step only. */
const REAL_YOUTUBE_HOSTS = /(^|\.)(youtube\.com|youtube-nocookie\.com|ytimg\.com|googlevideo\.com|google\.com|gstatic\.com|googleapis\.com|ggpht\.com|googleusercontent\.com)$/

export interface FixtureState {
  /** What the timedtext endpoint answers for each video: json3 and VTT, VTT only, rate limited, or an empty body. */
  timedtext: Record<string, 'ok' | 'vtt-only' | '429' | 'empty'>
  /** The playback position the watch page reports. */
  currentTime: number
  timedtextRequests: string[]
  blocked: string[]
  /** Let YouTube's own hosts through to the real network (the optional real-YouTube step). */
  allowRealYouTube: boolean
}

export interface Ext {
  id: string
  /** The newest service worker for this extension (a stopped worker is replaced by a new one). */
  worker(): Worker
  url(file: string): string
  /** Makes sure a worker is running (the browser stops idle ones) and returns it. Opens a page of the extension if it must. */
  wake(): Promise<Worker>
}

export interface Launched {
  ctx: BrowserContext
  userDataDir: string
  debugPort: number
  primary: Ext
  shim: Ext
  state: FixtureState
  close(): Promise<void>
}

const SHIM_BANNER = `// e2e shim: remember the handlers a script cannot trigger (context menu, command keys).
;(() => {
  const listeners = (globalThis.__axiomListeners = { menu: [], command: [] });
  const remember = (event, name) => {
    const add = event.addListener.bind(event);
    event.addListener = (fn, ...rest) => { listeners[name].push(fn); return add(fn, ...rest); };
  };
  const menus = (globalThis.__axiomMenus = []);
  const create = chrome.contextMenus.create.bind(chrome.contextMenus);
  chrome.contextMenus.create = (props, callback) => { menus.push(props); return create(props, callback); };
  remember(chrome.contextMenus.onClicked, 'menu');
  remember(chrome.commands.onCommand, 'command');
})();
`

export const FIXTURE_HOSTS = ['https://www.youtube.com/*', 'https://articles.example/*']

/** Copies the built extension and adds the shim and the fixture origins. */
export function makeShimCopy(distDir: string, target: string): void {
  fs.cpSync(distDir, target, { recursive: true })
  const manifestPath = path.join(target, 'manifest.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as { name: string; host_permissions: string[] }
  manifest.name = 'Axiom Wiki (e2e shim)'
  manifest.host_permissions = [...manifest.host_permissions, ...FIXTURE_HOSTS]
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
  const background = path.join(target, 'background.js')
  fs.writeFileSync(background, SHIM_BANNER + fs.readFileSync(background, 'utf-8'))
}

const VIDEOS: Record<string, string> = { [VIDEO_ID]: VIDEO_TITLE, [NO_CAPTIONS_ID]: NO_CAPTIONS_TITLE, [VTT_ID]: VTT_TITLE }

function pageRoute(state: FixtureState, route: Route): Promise<void> | void {
  const url = new URL(route.request().url())
  if (state.allowRealYouTube && REAL_YOUTUBE_HOSTS.test(url.hostname)) return route.continue()
  const html = (body: string) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body })
  // Only web requests are routed; the browser's own pages and the extension's pages are not network.
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return route.continue()

  if (url.origin === 'https://www.youtube.com') {
    const id = url.searchParams.get('v') ?? ''
    if (url.pathname === '/watch' && VIDEOS[id]) {
      return html(watchPage({ id, title: VIDEOS[id] as string, captionsBase: `https://www.youtube.com/api/timedtext?v=${id}&caps=asr`, currentTime: state.currentTime }))
    }
    if (url.pathname === '/api/timedtext') {
      const format = url.searchParams.get('fmt') ?? ''
      state.timedtextRequests.push(`${id}:${url.searchParams.get('lang')}${url.searchParams.get('kind') ? ':asr' : ''}:${format}`)
      const mode = state.timedtext[id] ?? 'ok'
      if (mode === '429') return route.fulfill({ status: 429, contentType: 'text/plain', body: 'Too Many Requests' })
      if (mode === 'empty') return route.fulfill({ status: 200, contentType: 'text/plain', body: '' })
      if (format === 'json3') return route.fulfill({ status: 200, contentType: 'application/json', body: mode === 'vtt-only' ? '' : json3() })
      if (format === 'vtt') return route.fulfill({ status: 200, contentType: 'text/vtt', body: vtt() })
    }
  }
  if (url.origin === 'https://articles.example') {
    if (url.pathname === '/long-read') return html(articlePage())
    if (url.pathname === new URL(SELECTION_URL).pathname) return html(selectionPage())
  }
  if (url.origin === 'http://localhost:4173') {
    return url.pathname === '/internal-wiki' ? html(privateArticlePage()) : route.fulfill({ status: 404, body: 'not found' })
  }

  // The backend (loopback), nothing else. `*.localhost` resolves to loopback and is left to the real network stack so the browser's own cross-origin rules apply to it.
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname.endsWith('.localhost')) return route.continue()
  state.blocked.push(url.href)
  return route.abort('blockedbyclient')
}

export async function launch(options: { extensionDir: string; shimDir: string; headed: boolean; env: NodeJS.ProcessEnv }): Promise<Launched> {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-ext-profile-'))
  const debugPort = await (await import('./backend.js')).freePort()
  const ctx = await chromium.launchPersistentContext(userDataDir, {
    channel: 'chromium',
    headless: !options.headed,
    env: { ...options.env, PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS: '1' },
    args: [
      `--disable-extensions-except=${options.extensionDir},${options.shimDir}`,
      `--load-extension=${options.extensionDir},${options.shimDir}`,
      `--remote-debugging-port=${debugPort}`,
      '--no-first-run',
      '--no-default-browser-check',
    ],
    viewport: { width: 1100, height: 800 },
  })

  const state: FixtureState = { timedtext: { [NO_CAPTIONS_ID]: '429', [VTT_ID]: 'vtt-only' }, currentTime: 754, timedtextRequests: [], blocked: [], allowRealYouTube: false }
  await ctx.route('**/*', (route) => pageRoute(state, route))

  const found = new Map<string, string>()
  const deadline = Date.now() + 15_000
  while (found.size < 2 && Date.now() < deadline) {
    for (const worker of ctx.serviceWorkers()) {
      if (found.has(worker.url())) continue
      const name = (await worker.evaluate('chrome.runtime.getManifest().name')) as string
      found.set(worker.url(), name)
    }
    if (found.size < 2) await new Promise((resolve) => setTimeout(resolve, 100))
  }
  const idOf = (name: string): string => {
    const entry = [...found.entries()].find(([, n]) => n === name)
    if (!entry) throw new Error(`the extension "${name}" did not start a service worker`)
    return new URL(entry[0]).host
  }

  const make = (id: string): Ext => ({
    id,
    worker: () => {
      const workers = ctx.serviceWorkers().filter((worker) => new URL(worker.url()).host === id)
      const latest = workers[workers.length - 1]
      if (!latest) throw new Error(`no running service worker for ${id}`)
      return latest
    },
    url: (file) => `chrome-extension://${id}/${file}`,
    async wake() {
      const running = async () => (await listTargets(debugPort)).some((target) => target.type === 'service_worker' && target.url.includes(id))
      if (!(await running())) {
        const page = await ctx.newPage()
        await page.goto(`chrome-extension://${id}/options.html`).catch(() => undefined)
        const deadline = Date.now() + 10_000
        while (!(await running()) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100))
        await page.close()
      }
      // Playwright keeps stopped workers in its list; take the newest one that answers.
      const candidates = ctx.serviceWorkers().filter((worker) => new URL(worker.url()).host === id).reverse()
      for (let attempt = 0; attempt < 50; attempt += 1) {
        for (const worker of candidates.length > 0 ? candidates : ctx.serviceWorkers().filter((entry) => new URL(entry.url()).host === id).reverse()) {
          const alive = await Promise.race([worker.evaluate('1').then(() => true, () => false), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1500))])
          if (alive) return worker
        }
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
      throw new Error(`the service worker for ${id} did not come back`)
    },
  })

  return {
    ctx,
    userDataDir,
    debugPort,
    primary: make(idOf('Axiom Wiki')),
    shim: make(idOf('Axiom Wiki (e2e shim)')),
    state,
    async close() {
      await ctx.close().catch(() => undefined)
      fs.rmSync(userDataDir, { recursive: true, force: true })
    },
  }
}
