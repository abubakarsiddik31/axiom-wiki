/** What every check receives, and the small helpers they share. */
import fs from 'fs'
import path from 'path'
import type { Page, Request } from 'playwright-core'

import type { Backend } from './backend.js'
import type { Ext, Launched } from './browser.js'
import { PopupHandle, WorkerLog, listTargets } from './cdp.js'

export interface RecordedShare {
  url: string
  body: Record<string, any>
  at: number
}

export interface Context {
  backend: Backend
  br: Launched
  /** The repository root. */
  root: string
  outDir: string
  axiomHome: string
  primaryLog: WorkerLog
  /** Every `POST /share` the extensions sent, in order. */
  shares: RecordedShare[]
  /** Every request a service worker made, as `METHOD url`. */
  workerRequests: string[]
}

export interface Check {
  id: string
  /** Which of the eight verification areas this belongs to. */
  area: number
  title: string
  /** Defaults to 90 seconds. */
  timeoutMs?: number
  run(ctx: Context): Promise<string | void>
}

export class CheckFailure extends Error {}

export function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new CheckFailure(message)
}

/** JSON with object keys in a fixed order, so equal values compare equal wherever they came from. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner) =>
    inner && typeof inner === 'object' && !Array.isArray(inner) ? Object.fromEntries(Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) : inner,
  )
}

export function expectEqual<T>(actual: T, wanted: T, what: string): void {
  if (canonical(actual) !== canonical(wanted)) {
    throw new CheckFailure(`${what}: expected ${canonical(wanted)}, got ${canonical(actual)}`)
  }
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export async function until<T>(read: () => T | Promise<T>, done: (value: T) => boolean, what: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: T | undefined
  let error: unknown
  while (Date.now() < deadline) {
    try {
      last = await read()
      if (done(last)) return last
    } catch (caught) {
      error = caught
    }
    await sleep(80)
  }
  throw new CheckFailure(`timed out after ${timeoutMs}ms waiting for ${what} (last: ${JSON.stringify(last)}${error ? `, error: ${String(error)}` : ''})`)
}

/** Runs an expression inside an extension's service worker. A string, not a function, so the transpiler cannot rewrite it. */
export async function swEval<T = unknown>(ext: Ext, expression: string): Promise<T> {
  return (await (await ext.wake()).evaluate(expression)) as T
}

export function recordShares(ctx: Pick<Context, 'shares' | 'workerRequests'>, request: Request): void {
  if (!request.serviceWorker()) return
  ctx.workerRequests.push(`${request.method()} ${request.url()}`)
  if (request.method() === 'POST' && /\/share$/.test(new URL(request.url()).pathname)) {
    let body: Record<string, any> = {}
    try {
      body = JSON.parse(request.postData() ?? '{}')
    } catch {
      /* keep an empty body so the check fails on content, not on parsing */
    }
    ctx.shares.push({ url: request.url(), body, at: Date.now() })
  }
}

export async function getSettings(ext: Ext): Promise<Record<string, any>> {
  return swEval(ext, `chrome.storage.local.get('settings').then((r) => r.settings)`)
}

export async function patchSettings(ext: Ext, patch: Record<string, unknown>): Promise<void> {
  await swEval(ext, `chrome.storage.local.get('settings').then((r) => chrome.storage.local.set({ settings: { ...(r.settings || {}), ...${JSON.stringify(patch)} } }))`)
}

export async function recentItems(ext: Ext): Promise<Array<Record<string, any>>> {
  return swEval(ext, `chrome.storage.local.get('recent').then((r) => r.recent || [])`)
}

export async function clearRecent(ext: Ext): Promise<void> {
  await swEval(ext, `chrome.storage.local.remove(['recent', 'lastError']).then(() => 1)`)
  await swEval(ext, `chrome.action.setBadgeText({ text: '' }).then(() => 1)`)
}

export async function badge(ext: Ext): Promise<{ text: string; color: number[]; title: string }> {
  return swEval(
    ext,
    `Promise.all([chrome.action.getBadgeText({}), chrome.action.getBadgeBackgroundColor({}), chrome.action.getTitle({})]).then(([text, color, title]) => ({ text, color, title }))`,
  )
}

export async function screenshot(ctx: Context, target: Page | PopupHandle, name: string): Promise<void> {
  fs.mkdirSync(ctx.outDir, { recursive: true })
  const file = path.join(ctx.outDir, `${name}.png`)
  try {
    if ('eval' in target) await target.screenshot(file)
    else await target.screenshot({ path: file })
  } catch {
    /* a screenshot is evidence, never the reason a check fails */
  }
}

export async function openPage(ctx: Context, url: string): Promise<Page> {
  const page = await ctx.br.ctx.newPage()
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  await page.bringToFront()
  return page
}

export async function closeStrayPopups(ctx: Context): Promise<void> {
  for (const target of await listTargets(ctx.br.debugPort)) {
    if (target.type === 'page' && /popup\.html/.test(target.url)) {
      await fetch(`http://127.0.0.1:${ctx.br.debugPort}/json/close/${target.id}`).catch(() => undefined)
    }
  }
  await sleep(150)
}

/** Clicks the toolbar button the way a person would: `chrome.action.openPopup()` on the active tab. */
export async function openRealPopup(ctx: Context, page: Page, ext: Ext = ctx.br.primary): Promise<PopupHandle> {
  await closeStrayPopups(ctx)
  await page.bringToFront()
  await swEval(ext, `chrome.action.openPopup().then(() => 1)`)
  return PopupHandle.attach(ctx.br.debugPort)
}

/** The popup page opened in a tab, with `chrome.tabs.query` pointed at a target tab. */
export async function openPopupTab(ctx: Context, target: Page | null): Promise<Page> {
  const page = await ctx.br.ctx.newPage()
  if (target) {
    const tabId = await swEval<number>(
      ctx.br.primary,
      `chrome.tabs.query({}).then((tabs) => tabs.find((t) => t.url === ${JSON.stringify(target.url())}).id)`,
    )
    await page.addInitScript(`chrome.tabs.query = () => Promise.resolve([{ id: ${tabId} }]);`)
  }
  await page.goto(ctx.br.primary.url('popup.html'))
  return page
}

export async function openOptions(ctx: Context, ext: Ext = ctx.br.primary): Promise<Page> {
  const page = await ctx.br.ctx.newPage()
  await page.goto(ext.url('options.html'))
  await page.waitForSelector('#app:not([aria-busy])', { timeout: 8000 })
  return page
}

export async function pillText(page: Page): Promise<string> {
  return (await page.locator('.pill').first().innerText()).trim()
}
