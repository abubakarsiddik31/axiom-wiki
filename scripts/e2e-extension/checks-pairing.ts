/** Areas 1 and 2: the worker starts cleanly, and pairing in every state. */
import { type Check, CheckFailure, expect, expectEqual, getSettings, openOptions, openPopupTab, patchSettings, pillText, screenshot, sleep, swEval, until } from './context.js'

export const pairingChecks: Check[] = [
  {
    id: 'worker-starts',
    area: 1,
    title: 'the service worker starts without errors and the menu items exist',
    async run(ctx) {
      const { primary, shim } = ctx.br
      // Point the extension at this run's ports before anything can talk to a real Axiom on the default ones.
      await swEval(primary, `chrome.storage.local.get('settings').then((r) => chrome.storage.local.set({ settings: { ...(r.settings || {}), serverPort: ${ctx.backend.serverPort}, scoutPort: ${ctx.backend.scoutPort} } }))`)
      await swEval(shim, `chrome.storage.local.get('settings').then((r) => chrome.storage.local.set({ settings: { ...(r.settings || {}), serverPort: ${ctx.backend.serverPort}, scoutPort: ${ctx.backend.scoutPort} } }))`)

      // Everything the worker logged since it started is replayed when the log attaches.
      await ctx.primaryLog.attach()
      await sleep(500)
      expectEqual(ctx.primaryLog.problems, [], 'service worker console problems after a fresh start')

      // The log must be able to see a problem at all: log one on purpose, expect it, then forget it.
      await swEval(primary, `console.error('e2e self-test'); setTimeout(() => { throw new Error('e2e self-test exception') }, 0); 1`)
      await until(() => ctx.primaryLog.problems.length, (count) => count >= 2, 'the worker log to report the deliberate error and exception', 4000)
      ctx.primaryLog.problems.length = 0

      const manifest = await swEval<{ name: string; version: string; manifest_version: number }>(primary, 'chrome.runtime.getManifest()')
      expectEqual([manifest.name, manifest.manifest_version], ['Axiom Wiki', 3], 'manifest name and version')

      // Titles and contexts as the worker created them (read from the shim copy, which records `contextMenus.create`).
      const menus = await swEval<Array<{ id: string; title: string; contexts: string[] }>>(shim, 'globalThis.__axiomMenus')
      const byId = Object.fromEntries(menus.map((menu) => [menu.id, menu]))
      expectEqual([byId['save-page']?.title, byId['save-page']?.contexts], ['Save page to Axiom', ['page']], 'page menu item')
      expectEqual([byId['save-selection']?.title, byId['save-selection']?.contexts], ['Save selection to Axiom', ['selection']], 'selection menu item')

      // And they are registered in the browser: creating the same id again is refused.
      for (const id of ['save-page', 'save-selection']) {
        const error = await swEval<string | null>(
          primary,
          `new Promise((resolve) => chrome.contextMenus.create({ id: ${JSON.stringify(id)}, title: 'probe' }, () => resolve(chrome.runtime.lastError ? chrome.runtime.lastError.message : null)))`,
        )
        expect(error && /duplicate id/i.test(error), `the menu item ${id} is not registered in the browser (${error})`)
      }
      return 'menu items: "Save page to Axiom", "Save selection to Axiom"'
    },
  },

  {
    id: 'pair-states',
    area: 2,
    title: 'offline, not paired, bad token and paired states, with the backend down and up',
    async run(ctx) {
      const { backend } = ctx
      const popupText = async () => {
        const page = await openPopupTab(ctx, null)
        await page.waitForSelector('#app:not([aria-busy])', { timeout: 8000 })
        return page
      }

      // 1. Everything down.
      let page = await popupText()
      expectEqual(await pillText(page), "Axiom isn't running", 'pill with nothing running')
      expect(await page.getByText('Start the Axiom desktop app').first().isVisible(), 'the offline hint is missing')
      await screenshot(ctx, page, 'pair-1-offline')
      await page.close()

      // 2. The listener is up, but there is no token and the web server is down: not paired, and automatic pairing says why.
      await backend.startScout()
      page = await popupText()
      await until(() => pillText(page), (text) => text === 'Not paired yet', 'the Not paired yet pill')
      await page.getByRole('button', { name: 'Pair automatically' }).click()
      const failed = await page.locator('.notice-error').innerText()
      expect(/Nothing answered on port/.test(failed), `automatic pairing against a stopped server said: ${failed}`)
      await screenshot(ctx, page, 'pair-2-not-paired')
      await page.close()

      // 3. A wrong token typed into the options page is refused and not saved.
      const options = await openOptions(ctx)
      await options.fill('#scout-port', String(backend.scoutPort))
      await options.fill('#token', 'wrong-token-1234567890')
      await options.getByRole('button', { name: 'Save and test' }).click()
      await options.locator('.notice-error').waitFor({ timeout: 5000 })
      expect(/didn't accept that token/.test(await options.locator('.notice-error').innerText()), 'a bad token was not reported')
      expectEqual((await getSettings(ctx.br.primary))['token'], '', 'a refused token must not be stored')
      await screenshot(ctx, options, 'pair-3-bad-token')

      // 4. Automatic discovery against the real `serve --allow-write`.
      await backend.startServer(ctx.root)
      await options.fill('#server-port', String(backend.serverPort))
      await options.getByRole('button', { name: 'Pair automatically' }).click()
      await until(() => pillText(options), (text) => text === 'Paired', 'Paired after automatic discovery', 8000)
      const settings = await getSettings(ctx.br.primary)
      expectEqual(settings['token'], backend.token, 'the discovered token')
      expectEqual(settings['scoutPort'], backend.scoutPort, 'the discovered listener port')
      await screenshot(ctx, options, 'pair-4-auto-paired')

      // 5. Manual fallback: forget the token, paste it back with the port.
      await swEval(ctx.br.primary, `chrome.storage.local.get('settings').then((r) => chrome.storage.local.set({ settings: { ...r.settings, token: '' } }))`)
      await options.reload()
      await options.waitForSelector('#app:not([aria-busy])')
      expectEqual(await pillText(options), 'Not paired yet', 'pill after forgetting the token')
      await options.fill('#scout-port', String(backend.scoutPort))
      await options.fill('#token', backend.token)
      await options.getByRole('button', { name: 'Save and test' }).click()
      await options.getByText('Saved. The connection works.').waitFor({ timeout: 5000 })
      expectEqual(await pillText(options), 'Paired', 'pill after manual pairing')
      expectEqual((await getSettings(ctx.br.primary))['token'], backend.token, 'the manually pasted token')
      await screenshot(ctx, options, 'pair-5-manual')
      await options.close()

      // 6. A saved token the listener no longer accepts.
      await patchSettings(ctx.br.primary, { token: 'stale-token-1234567890' })
      page = await popupText()
      await until(() => pillText(page), (text) => text === 'Token not accepted', 'the Token not accepted pill')
      await page.getByRole('button', { name: 'Pair automatically' }).click()
      await until(() => pillText(page), (text) => text === 'Paired', 'Paired again after re-pairing', 8000)
      await screenshot(ctx, page, 'pair-6-repaired')

      // 7. The listener stops and starts under an open popup: the arrow re-checks.
      await backend.stopScout()
      await page.getByRole('button', { name: 'Check the connection again' }).click()
      await until(() => pillText(page), (text) => text === "Axiom isn't running", 'offline after the listener stopped')
      await backend.startScout()
      await page.getByRole('button', { name: 'Check the connection again' }).click()
      await until(() => pillText(page), (text) => text === 'Paired', 'Paired after the listener came back')
      await page.close()

      // The Scout token must not appear in any request that is not to the loopback listener or server.
      const stray = ctx.workerRequests.filter((request) => !/^\w+ http:\/\/127\.0\.0\.1:\d+\//.test(request))
      if (stray.length > 0) throw new CheckFailure(`the worker contacted something other than 127.0.0.1: ${stray.join(', ')}`)
      return 'offline -> not paired -> bad token -> auto-paired -> manual -> stale token -> re-paired -> listener restart'
    },
  },
]
