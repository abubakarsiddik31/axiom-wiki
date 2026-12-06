/** Areas 3 (production build), 6, 7 and 8: commands and badge, worker lifecycle, permissions and security. */
import {
  type Check,
  type Context,
  badge,
  clearRecent,
  expect,
  expectEqual,
  openOptions,
  openPage,
  openPopupTab,
  openRealPopup,
  patchSettings,
  screenshot,
  sleep,
  swEval,
  until,
} from './context.js'
import { ensurePaired } from './checks-capture.js'
import { listTargets } from './cdp.js'
import { ARTICLE_URL, PRIVATE_ARTICLE_URL, SELECTION_URL, YOUTUBE_URL } from './fixtures.js'

const BADGE = {
  working: [63, 63, 70, 255],
  done: [6, 182, 212, 255],
  attention: [245, 158, 11, 255],
}

/** Calls a handler the shim remembered, with the tab found by URL. */
async function trigger(ctx: Context, kind: 'menu' | 'command', url: string, argument: Record<string, unknown> | string): Promise<void> {
  const call = kind === 'menu' ? `(globalThis.__axiomListeners.menu[0])(${JSON.stringify(argument)}, tab)` : `(globalThis.__axiomListeners.command[0])(${JSON.stringify(argument)})`
  await swEval(
    ctx.br.shim,
    `chrome.tabs.query({}).then((tabs) => { const tab = tabs.find((t) => t.url === ${JSON.stringify(url)}); if (!tab) throw new Error('no tab for ' + ${JSON.stringify(url)}); ${call}; return 1 })`,
  )
}

/** Stops every extension worker the way the browser does when it is idle. */
async function stopWorkers(ctx: Context): Promise<void> {
  const helper = await ctx.br.ctx.newPage()
  const session = await ctx.br.ctx.newCDPSession(helper)
  await session.send('ServiceWorker.enable')
  await session.send('ServiceWorker.stopAllWorkers')
  await session.detach()
  await helper.close()
}

/** Running workers of an extension, as the browser lists them (Playwright keeps stopped workers in its own list). */
const workerCount = async (ctx: Context, id: string) => (await listTargets(ctx.br.debugPort)).filter((target) => target.type === 'service_worker' && target.url.includes(id)).length

export const miscChecks: Check[] = [
  {
    id: 'prod-popup-localhost',
    area: 3,
    title: 'the unmodified build: real popup on a localhost page (site access comes from its own manifest)',
    async run(ctx) {
      await ensurePaired(ctx)
      await clearRecent(ctx.br.primary)
      const page = await openPage(ctx, `${PRIVATE_ARTICLE_URL}?v=prod`)
      const popup = await openRealPopup(ctx, page, ctx.br.primary)
      await popup.waitFor(`document.getElementById('note') || document.querySelector('.capture .panel-text')`, 8000, 'the capture form')
      expect(await popup.eval(`Boolean(document.getElementById('note'))`), `no form in the production popup: ${await popup.text()}`)
      expectEqual(await popup.eval(`document.querySelector('.page-title').textContent`), 'Internal Wiki', 'popup title')
      expectEqual(await popup.eval(`document.activeElement.id`), 'note', 'note focus')
      await popup.type('saved from the unmodified build')
      const before = ctx.shares.length
      await popup.press('Enter', 4)
      await until(() => ctx.shares.length, (count) => count === before + 1, 'the share from the production popup')
      expectEqual(ctx.shares.at(-1)?.body['note'], 'saved from the unmodified build', 'note in the share')
      await screenshot(ctx, popup, 'prod-popup')
      await popup.close()
      await page.close()
      return 'unmodified manifest: popup form, focus, Cmd+Enter, share sent'
    },
  },

  {
    id: 'commands-badge',
    area: 6,
    title: 'commands registered, Alt+Shift+S attempted, menu and quick-save handlers run in the real worker, badge text and colour',
    async run(ctx) {
      await ensurePaired(ctx)
      const shim = ctx.br.shim
      await clearRecent(shim)

      // Registered commands.
      const commands = await swEval<Array<{ name: string; shortcut: string }>>(ctx.br.primary, 'chrome.commands.getAll()')
      const byName = Object.fromEntries(commands.map((command) => [command.name, command.shortcut]))
      expect(/S$/.test(byName['_execute_action'] ?? ''), `Alt+Shift+S is not bound (${JSON.stringify(commands)})`)
      expectEqual(byName['quick-save'], '', 'quick-save has no default key')

      // A key press on the page does not reach the browser's accelerators from a script; record what happened.
      const keyPage = await openPage(ctx, SELECTION_URL)
      await keyPage.keyboard.press('Alt+Shift+S')
      await sleep(1200)
      const keyOpened = (await (await fetch(`http://127.0.0.1:${ctx.br.debugPort}/json/list`)).json()).some((target: { type: string; url: string }) => target.type === 'page' && /popup\.html/.test(target.url))
      await keyPage.close()

      // Context menu "Save page": in flight shows 1 on the working colour, then a check on the done colour.
      const page = await openPage(ctx, `${SELECTION_URL}?via=menu`)
      ctx.backend.holdWikiLock()
      const before = ctx.shares.length
      await trigger(ctx, 'menu', page.url(), { menuItemId: 'save-page' })
      await until(() => badge(shim), (state) => state.text === '1', 'badge 1 while the save is in flight')
      expectEqual((await badge(shim)).color, BADGE.working, 'working badge colour')
      expectEqual(ctx.shares.length, before + 1, 'shares from the menu')
      expect(!('note' in (ctx.shares.at(-1)?.body ?? {})), 'a page save has no note')
      ctx.backend.event({ type: 'done', at: new Date().toISOString(), id: ctx.backend.items().find((item) => item.url === page.url())!.id, result: { pages: [], filename: 'x.md', reused: false, message: 'ok' } })
      ctx.backend.releaseWikiLock()
      await until(() => badge(shim), (state) => state.text === '✓', 'the check badge')
      expectEqual((await badge(shim)).color, BADGE.done, 'done badge colour')

      // "Save selection": the selected text becomes the note.
      const selection = 'This sentence is the part worth keeping.'
      await trigger(ctx, 'menu', page.url(), { menuItemId: 'save-selection', selectionText: selection })
      await until(() => ctx.shares.length, (count) => count === before + 2, 'the selection share')
      expectEqual(ctx.shares.at(-1)?.body['note'], selection, 'selection note')
      await page.close()

      // Quick save on a YouTube page: reads the player time and the transcript without opening the panel.
      const video = await openPage(ctx, `${YOUTUBE_URL}&t=1`)
      await clearRecent(shim)
      await trigger(ctx, 'command', video.url(), 'quick-save')
      await until(() => ctx.shares.length, (count) => count === before + 3, 'the quick-save share')
      const quick = ctx.shares.at(-1)!.body
      expectEqual([quick['anchor']?.seconds, quick['content']?.kind], [754, 'transcript'], 'quick-save anchor and content')
      await video.close()

      // A save that fails on the server: exclamation mark on the attention colour, with the count in the title.
      const failing = await openPage(ctx, ARTICLE_URL.replace('id=7', 'id=quick-fail'))
      await clearRecent(shim)
      await trigger(ctx, 'command', failing.url(), 'quick-save')
      await until(() => badge(shim), (state) => state.text === '!', 'the failure badge')
      const failed = await badge(shim)
      expectEqual(failed.color, BADGE.attention, 'attention badge colour')
      expect(/1 save needs attention/.test(failed.title), `badge title: ${failed.title}`)
      await failing.close()

      // Listener down: the save fails quietly, the badge says so, and the next popup explains.
      await ctx.backend.stopScout()
      const offline = await openPage(ctx, `${SELECTION_URL}?via=offline`)
      await clearRecent(shim)
      await trigger(ctx, 'command', offline.url(), 'quick-save')
      await until(() => badge(shim), (state) => state.text === '!', 'the offline badge')
      expect(/Axiom isn't running/.test((await badge(shim)).title), `offline badge title: ${(await badge(shim)).title}`)
      await ctx.backend.startScout()
      const popup = await openRealPopup(ctx, offline, shim)
      await popup.waitFor(`document.querySelector('.notice') && /Axiom isn't running/.test(document.querySelector('.notice').textContent)`, 8000, 'the popup to explain the failed quick save')
      await screenshot(ctx, popup, 'commands-offline-notice')
      await popup.close()
      await offline.close()

      return `Alt+Shift+S bound; key press from a script ${keyOpened ? 'DID' : 'did not'} open the popup; menu/quick-save handlers ran in the real worker; badge 1 -> check -> ! with colours`
    },
  },

  {
    id: 'worker-lifecycle',
    area: 7,
    title: 'a stopped service worker is woken by the poll alarm and the save still completes',
    timeoutMs: 150_000,
    async run(ctx) {
      await ensurePaired(ctx)
      const shim = ctx.br.shim
      await clearRecent(shim)
      // An extension page lets the check read storage without sending the worker a message that would wake it.
      const reader = await ctx.br.ctx.newPage()
      await reader.goto(shim.url('options.html'))
      const recent = () => reader.evaluate(`chrome.storage.local.get('recent').then((r) => (r.recent || []).map((i) => ({ id: i.id, status: i.status })))`) as Promise<Array<{ id: string; status: string }>>

      const page = await openPage(ctx, `${SELECTION_URL}?via=lifecycle`)
      ctx.backend.holdWikiLock()
      await trigger(ctx, 'menu', page.url(), { menuItemId: 'save-page' })
      await until(recent, (items) => items.length === 1 && items[0]!.status === 'queued', 'the queued item in storage')
      const alarm = await swEval<{ name: string; periodInMinutes: number } | null>(shim, `chrome.alarms.get('axiom-poll')`)
      expectEqual(alarm?.periodInMinutes, 0.5, 'the poll alarm while a save is in flight')

      await stopWorkers(ctx)
      await until(() => workerCount(ctx, shim.id), (count) => count === 0, 'the worker to stop', 6000)

      // The server finishes while the worker is down; nothing may wake it except the alarm.
      const id = ctx.backend.items().find((item) => item.url === page.url())!.id
      ctx.backend.event({ type: 'done', at: new Date().toISOString(), id, result: { pages: [], filename: 'x.md', reused: false, message: 'ok' } })
      ctx.backend.releaseWikiLock()
      const stoppedAt = Date.now()
      expectEqual(await workerCount(ctx, shim.id), 0, 'worker count right after the server finished')

      const settled = await until(recent, (items) => items[0]?.status === 'done', 'the alarm to wake the worker and finish the save', 75_000)
      const seconds = Math.round((Date.now() - stoppedAt) / 1000)
      expectEqual(settled[0]?.status, 'done', 'item status after the worker was woken')
      expectEqual(await workerCount(ctx, shim.id), 1, 'running workers after the alarm woke it')
      const state = await badge(shim)
      expectEqual(state.text, '✓', 'badge after the woken worker finished the save')
      await screenshot(ctx, reader, 'lifecycle-options')
      await reader.close()
      await page.close()
      return `stopped worker was restarted by the alarm and the save completed ${seconds}s later`
    },
  },

  {
    id: 'permissions',
    area: 8,
    title: 'manifest permissions and real site access: 127.0.0.1 and localhost only',
    async run(ctx) {
      await ensurePaired(ctx)
      const manifest = await swEval<Record<string, any>>(ctx.br.primary, 'chrome.runtime.getManifest()')
      expectEqual(manifest['host_permissions'], ['http://127.0.0.1/*', 'http://localhost/*'], 'host_permissions')
      expectEqual([...manifest['permissions']].sort(), ['activeTab', 'alarms', 'contextMenus', 'scripting', 'storage'], 'permissions')
      expect(!manifest['content_scripts'] && !manifest['externally_connectable'] && !manifest['web_accessible_resources'], 'the manifest declares content scripts, external connections or web-accessible resources')
      expectEqual(manifest['content_security_policy']?.extension_pages, "script-src 'self'; object-src 'self'", 'extension page CSP')

      // What the browser actually granted.
      const granted = await swEval<{ origins: string[]; permissions: string[] }>(ctx.br.primary, 'chrome.permissions.getAll()')
      expectEqual([...granted.origins].sort(), ['http://127.0.0.1/*', 'http://localhost/*'], 'granted origins')
      expect(!granted.permissions.includes('tabs') && !granted.permissions.includes('webRequest'), `unexpected API permissions: ${granted.permissions}`)

      // Behaviourally, against the real web server: the worker may read 127.0.0.1 (site access from host_permissions), but the same
      // server under another loopback name is a different origin without access, so the browser's cross-origin rules block the read.
      const port = ctx.backend.serverPort
      const read = (host: string) => `fetch('http://${host}:${port}/healthz').then((r) => r.status, (e) => 'blocked: ' + e.message)`
      expectEqual(await swEval(ctx.br.primary, read('127.0.0.1')), 200, 'read of 127.0.0.1 from the unmodified worker')
      expectEqual(await swEval(ctx.br.primary, read('localhost')), 200, 'read of localhost from the unmodified worker')
      const other = await swEval<string | number>(ctx.br.primary, read('other.localhost'))
      expect(typeof other === 'string' && other.startsWith('blocked'), `the unmodified extension could read an origin outside its permissions: ${other}`)
      return 'host_permissions limited; getAll() origins limited; non-listed site blocked, loopback allowed'
    },
  },

  {
    id: 'token-and-messages',
    area: 8,
    title: 'the token only moves through trusted pages; a web page or an injected script cannot message the extension',
    async run(ctx) {
      await ensurePaired(ctx)
      const primary = ctx.br.primary
      const token = ctx.backend.token

      // The popup is not allowed to ask for settings (they carry the token); the options page is.
      const popupTab = await openPopupTab(ctx, null)
      const refused = await popupTab.evaluate(`chrome.runtime.sendMessage({ type: 'getSettings' })`)
      expectEqual(refused, { ok: false, error: 'Request not allowed.' }, 'popup asking for settings')
      const pairRefused = await popupTab.evaluate(`chrome.runtime.sendMessage({ type: 'pairManual', token: 'abcdefgh12345678', port: 1 })`)
      expectEqual(pairRefused, { ok: false, error: 'Request not allowed.' }, 'popup changing the token')
      const optionsTab = await openOptions(ctx, primary)
      const allowed = (await optionsTab.evaluate(`chrome.runtime.sendMessage({ type: 'getSettings' })`)) as { ok: boolean; data: { token: string } }
      expect(allowed.ok && allowed.data.token === token, 'the options page should be able to read settings')
      await optionsTab.close()
      await popupTab.close()

      // A page and a script injected into it, on a localhost page (where the unmodified extension has site access).
      const page = await openPage(ctx, `${PRIVATE_ARTICLE_URL}?v=sec`)
      const fromPage = (await page.evaluate(`(async () => {
        const runtime = typeof chrome !== 'undefined' ? chrome.runtime : undefined
        let sent = 'no runtime.sendMessage'
        if (runtime && typeof runtime.sendMessage === 'function') {
          try { sent = JSON.stringify(await runtime.sendMessage(${JSON.stringify(primary.id)}, { type: 'getSettings' })) } catch (e) { sent = 'threw: ' + e.message }
        }
        const stored = typeof chrome !== 'undefined' && chrome.storage ? 'chrome.storage visible' : 'no chrome.storage'
        return { sent, stored, hasExtractor: typeof window.__axiomExtractArticle }
      })()`)) as { sent: string; stored: string; hasExtractor: string }
      expectEqual(fromPage['stored'], 'no chrome.storage', 'chrome.storage in the page world')
      expect(/^(no runtime\.sendMessage|threw:)/.test(fromPage['sent']), `a web page could message the extension: ${fromPage['sent']}`)
      expect(!fromPage['sent'].includes(token), 'the token reached the page')

      // A content script (the isolated world) is not a trusted sender either.
      const isolated = await swEval<{ reply: unknown; storage: unknown }>(
        primary,
        `chrome.tabs.query({}).then((tabs) => tabs.find((t) => t.url && t.url.startsWith(${JSON.stringify(PRIVATE_ARTICLE_URL)})).id).then((tabId) => chrome.scripting.executeScript({ target: { tabId }, world: 'ISOLATED', func: () => chrome.runtime.sendMessage({ type: 'getSettings' }).then(async (reply) => ({ reply, storage: await chrome.storage.local.get('settings').then((r) => (r.settings ? 'readable' : 'empty'), (e) => 'blocked: ' + e.message) })) })).then(([r]) => r.result)`,
      )
      expectEqual(isolated.reply, { ok: false, error: 'Request not allowed.' }, 'a content script asking for settings')
      expect(isolated.storage !== 'readable', `a script injected into a page can read chrome.storage.local directly (${String(isolated.storage)}); the token is stored there`)
      await page.close()

      // The article extractor lives in the isolated world and is not visible to the page.
      await patchSettings(ctx.br.shim, { sendPageText: true })
      const article = await openPage(ctx, ARTICLE_URL.replace('id=7', 'id=iso'))
      await trigger(ctx, 'menu', article.url(), { menuItemId: 'save-page' })
      await until(() => ctx.shares.some((share) => share.body['url']?.includes('id=iso')), (found) => found, 'the article save')
      expectEqual(await article.evaluate(`typeof window.__axiomExtractArticle`), 'undefined', 'the extractor in the page world')
      await patchSettings(ctx.br.shim, { sendPageText: false })
      await article.close()
      return 'popup refused getSettings/pairManual; page and content script refused; storage not readable from injected scripts; extractor hidden from the page'
    },
  },

  {
    id: 'worker-network',
    area: 8,
    title: 'the extension only ever contacted 127.0.0.1',
    async run(ctx) {
      const hosts = new Set(ctx.workerRequests.map((request) => new URL(request.split(' ')[1]!).hostname))
      expect(hosts.size > 0, 'no worker requests were recorded; the network probe is broken')
      // `other.localhost` is the deliberate out-of-permission probe in the permissions check.
      const other = [...hosts].filter((host) => host !== '127.0.0.1' && host !== 'localhost' && host !== 'other.localhost')
      expectEqual(other, [], 'hosts contacted by the workers other than loopback')
      const shares = ctx.shares.length
      return `${ctx.workerRequests.length} worker requests to ${[...hosts].join(', ')} (other.localhost only from the permission probe); ${shares} shares`
    },
  },
]
