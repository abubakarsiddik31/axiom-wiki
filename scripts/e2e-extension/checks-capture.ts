/** Areas 3, 4 and 5: the real popup, YouTube capture, and ordinary pages. */
import type { Page } from 'playwright-core'

import type { PopupHandle } from './cdp.js'
import {
  type Check,
  CheckFailure,
  type Context,
  badge,
  clearRecent,
  expect,
  expectEqual,
  getSettings,
  openOptions,
  openPage,
  openRealPopup,
  patchSettings,
  recentItems,
  screenshot,
  sleep,
  until,
} from './context.js'
import {
  ARTICLE_URL,
  CAPTION_LINES,
  NO_CAPTIONS_ID,
  NO_CAPTIONS_TITLE,
  NO_CAPTIONS_URL,
  PRIVATE_ARTICLE_URL,
  PRIVATE_SECRET,
  SELECTION_URL,
  VIDEO_CHANNEL,
  VIDEO_ID,
  VIDEO_TITLE,
  VTT_ID,
  VTT_TITLE,
  VTT_URL,
  YOUTUBE_URL,
} from './fixtures.js'

/**
 * The extension under test for the flows that need a page on a fixture origin.
 * `activeTab` is only granted by a real click on the toolbar button, which a
 * script cannot produce (`chrome.action.openPopup()` does not grant it), so these
 * flows use the e2e copy, whose manifest also lists the fixture origins. The
 * bundle is identical; `prod-popup-localhost` runs the unmodified build.
 */
const ext = (ctx: Context) => ctx.br.shim

const META = 4 // the Command/Meta bit of a CDP key modifier mask

/** Makes sure the extension is paired with this run's backend and the backend is up. */
export async function ensurePaired(ctx: Context): Promise<void> {
  await ctx.br.primary.wake()
  await ctx.primaryLog.follow()
  await ctx.backend.startServer(ctx.root)
  await ctx.backend.startScout()
  for (const target of [ctx.br.primary, ctx.br.shim]) {
    await patchSettings(target, { token: ctx.backend.token, scoutPort: ctx.backend.scoutPort, serverPort: ctx.backend.serverPort })
  }
}

async function loadedPopup(ctx: Context, page: Page): Promise<PopupHandle> {
  const popup = await openRealPopup(ctx, page, ext(ctx))
  await popup.waitFor(`!document.getElementById('app').hasAttribute('aria-busy')`, 8000, 'the popup to finish loading')
  await popup.waitFor(`document.querySelector('.pill') && document.querySelector('.pill').innerText.trim() === 'Paired'`, 8000, 'the Paired pill')
  await popup.waitFor(`document.getElementById('note') || document.querySelector('.capture .panel-text')`, 8000, 'the capture form')
  if (!(await popup.eval(`Boolean(document.getElementById('note'))`))) {
    await screenshot(ctx, popup, 'popup-no-form')
    throw new CheckFailure(`the popup shows no capture form for ${page.url()}: ${JSON.stringify(await popup.text())}`)
  }
  return popup
}

async function typeNote(popup: PopupHandle, note: string): Promise<void> {
  await popup.eval(`document.getElementById('note').focus()`)
  await popup.type(note)
}

async function submit(popup: PopupHandle): Promise<string> {
  await popup.press('Enter', META)
  await popup.waitFor(`(() => { const n = document.querySelector('.notice'); return n && !n.hidden && n.textContent.length > 0 })()`, 8000, 'a notice after saving')
  return popup.eval<string>(`document.querySelector('.notice').textContent`)
}

const chips = (popup: PopupHandle) =>
  popup.eval<Array<{ title: string; chip: string; detail: string; link: string | null }>>(
    `Array.from(document.querySelectorAll('.recent-list .item')).map((li) => ({ title: li.querySelector('.item-title').textContent, chip: li.querySelector('.chip').textContent, detail: li.querySelector('.item-detail').textContent, link: li.querySelector('a.link') ? li.querySelector('a.link').href : null }))`,
  )

async function waitChip(popup: PopupHandle, chip: string, what: string, timeoutMs = 9000): Promise<Array<{ title: string; chip: string; detail: string; link: string | null }>> {
  return until(() => chips(popup), (list) => list[0]?.chip === chip, what, timeoutMs)
}

const lastShare = (ctx: Context) => {
  const share = ctx.shares.at(-1)
  expect(share, 'no share reached the listener')
  return share.body
}

const rawWith = (ctx: Context, needle: string): string | undefined => ctx.backend.rawFiles().find((name) => ctx.backend.readRaw(name).includes(needle))

export const captureChecks: Check[] = [
  {
    id: 'popup-states',
    area: 3,
    title: 'popup renders, focuses the note, saves with Cmd+Enter and walks Saved -> Processing -> Ready',
    async run(ctx) {
      await ensurePaired(ctx)
      await clearRecent(ext(ctx))
      const page = await openPage(ctx, SELECTION_URL)
      const popup = await loadedPopup(ctx, page)

      // What it shows.
      expectEqual(await popup.eval(`document.querySelector('.page-title').textContent`), 'Selection Page', 'popup title')
      expectEqual(await popup.eval(`document.querySelector('.page-url').textContent`), 'articles.example/selection-page', 'popup host line')
      expectEqual(await popup.eval(`document.querySelector('.kind').textContent`), 'Page', 'popup kind')
      expectEqual(await popup.eval(`document.activeElement && document.activeElement.id`), 'note', 'the focused element on open')
      expect((await popup.text()).includes('Sends the link, the title and your note.'), 'the privacy line is missing')
      await screenshot(ctx, popup, 'popup-1-open')

      // Hold the wiki so the listener leaves the item queued: the popup must show "Saved".
      ctx.backend.holdWikiLock()
      const before = ctx.shares.length
      await typeNote(popup, 'remember this paragraph')
      const notice = await submit(popup)
      expect(notice.startsWith('Saved. Axiom is working on it.'), `unexpected notice after saving: ${notice}`)
      expectEqual(ctx.shares.length, before + 1, 'number of shares sent')
      const body = lastShare(ctx)
      expectEqual([body['url'], body['title'], body['note']], [SELECTION_URL, 'Selection Page', 'remember this paragraph'], 'share url, title and note')
      expect(!('content' in body), 'a link-only page must not carry content')
      expect(typeof body['capturedAt'] === 'string' && Number.isFinite(Date.parse(body['capturedAt'])), 'capturedAt missing from the share')
      expect(await popup.eval(`document.getElementById('note').value === ''`), 'the note box is not cleared after saving')

      let list = await waitChip(popup, 'Saved', 'the Saved chip')
      await until(() => chips(popup), (items) => /waiting for another job/i.test(items[0]?.detail ?? ''), 'the waiting detail')
      await screenshot(ctx, popup, 'popup-2-saved')
      expectEqual((await badge(ext(ctx))).text, '1', 'badge while a save is in flight')

      // The listener starts the item: "Processing" with the step.
      const item = ctx.backend.items().find((entry) => entry.url === SELECTION_URL)
      expect(item, 'the item is not in the Scout queue')
      ctx.backend.event({ type: 'start', at: new Date().toISOString(), id: item.id })
      ctx.backend.event({ type: 'progress', at: new Date().toISOString(), id: item.id, phase: 'compiling', message: 'Compiling the page' })
      list = await waitChip(popup, 'Processing', 'the Processing chip')
      expect(/Compiling the page/.test(list[0]?.detail ?? ''), `processing detail: ${list[0]?.detail}`)
      await screenshot(ctx, popup, 'popup-3-processing')

      // It finishes with a page to open.
      const pageId = ctx.backend.writeSourcePage('selection-page-fixture', 'Selection Page')
      ctx.backend.event({ type: 'done', at: new Date().toISOString(), id: item.id, result: { pages: [pageId], filename: 'selection-page.md', reused: false, message: 'ok' } })
      ctx.backend.releaseWikiLock()
      list = await waitChip(popup, 'Ready', 'the Ready chip')
      const link = list[0]?.link
      expect(link === `${ctx.backend.webUrl}/page/${pageId}`, `the Open link was ${link}`)
      const opened = await fetch(link)
      expectEqual(opened.status, 200, 'the Open link target (the real web server)')
      expect((await opened.text()).length > 0, 'the Open link returned nothing')
      expectEqual(await popup.eval(`document.querySelector('.recent-list a.link').getAttribute('rel')`), 'noopener noreferrer', 'Open link rel')
      await screenshot(ctx, popup, 'popup-4-ready')
      expectEqual((await badge(ext(ctx))).text, '✓', 'badge after the save finished')

      // Reopening shows the result, then the badge clears.
      await popup.press('Escape').catch(() => undefined) // the popup closes itself on Escape
      await popup.close()
      const again = await loadedPopup(ctx, page)
      await until(() => badge(ext(ctx)), (state) => state.text === '', 'the badge to clear after the popup opened', 6000)
      await again.close()
      await page.close()
      return 'title/host, note autofocus, Cmd+Enter, Saved -> Processing -> Ready, Open link, badge clears'
    },
  },

  {
    id: 'unsupported-pages',
    area: 3,
    title: 'pages that cannot be saved (chrome://, a blank tab) say so plainly instead of offering a form',
    async run(ctx) {
      await ensurePaired(ctx)
      const seen: string[] = []
      for (const url of ['chrome://version/', 'about:blank']) {
        const page = await ctx.br.ctx.newPage()
        await page.goto(url)
        await page.bringToFront()
        const popup = await openRealPopup(ctx, page, ctx.br.primary)
        await popup.waitFor(`!document.getElementById('app').hasAttribute('aria-busy')`, 8000, 'the popup to finish loading')
        await popup.waitFor(`document.querySelector('.capture .panel-text') || document.getElementById('note')`, 8000, 'the capture area')
        const text = await popup.eval<string>(`document.querySelector('.capture').innerText`)
        expect(!(await popup.eval(`Boolean(document.getElementById('note'))`)), `a save form is offered on ${url}`)
        expect(/only (web pages|http)/i.test(text) || /cannot be saved/i.test(text), `${url}: the popup says "${text}", which does not tell the person the page cannot be saved`)
        seen.push(`${url}: "${text}"`)
        await screenshot(ctx, popup, `unsupported-${url.startsWith('chrome') ? 'chrome' : 'blank'}`)
        await popup.close()
        await page.close()
      }
      return seen.join(' | ')
    },
  },

  {
    id: 'failed-and-retry',
    area: 3,
    title: 'a page the server cannot fetch ends Failed with a reason, and Retry requeues it',
    async run(ctx) {
      await ensurePaired(ctx)
      await clearRecent(ext(ctx))
      const url = 'https://articles.example/long-read?id=fail-1'
      const page = await openPage(ctx, url)
      const popup = await loadedPopup(ctx, page)
      await typeNote(popup, 'this one cannot be fetched')
      await submit(popup)
      expect(!('content' in lastShare(ctx)), 'page text is off by default, so no content should be sent')

      let list = await waitChip(popup, 'Failed', 'the Failed chip')
      expect(/network disabled|fetch failed|ENOTFOUND|could not/i.test(list[0]?.detail ?? ''), `failure reason: ${list[0]?.detail}`)
      await screenshot(ctx, popup, 'popup-5-failed')
      expectEqual((await badge(ext(ctx))).text, '!', 'badge for a failed save')
      const attempts = () => ctx.backend.items().find((entry) => entry.url === url)?.attempts ?? 0
      const first = attempts()

      await popup.click('.recent-list button')
      await until(() => attempts(), (count) => count > first, 'a second attempt after Retry')
      list = await waitChip(popup, 'Failed', 'Failed again after the retry')
      expect(list.length === 1, 'Retry must not create a second list entry')
      await popup.close()
      await page.close()
      return `failure reason shown: "${list[0]?.detail}"; Retry made attempt ${attempts()}`
    },
  },

  {
    id: 'youtube-transcript',
    area: 4,
    title: 'YouTube: time chip, transcript parsed from the page, server file, merged notes, chip off, bad time, Now',
    async run(ctx) {
      await ensurePaired(ctx)
      await clearRecent(ext(ctx))
      ctx.br.state.timedtextRequests.length = 0
      const page = await openPage(ctx, YOUTUBE_URL)
      expectEqual(await page.evaluate(`document.querySelector('video').currentTime`), 754, 'the fixture player time')

      const popup = await loadedPopup(ctx, page)
      expectEqual(await popup.eval(`document.querySelector('.kind').textContent`), 'YouTube', 'popup kind')
      expect((await popup.eval<string>(`document.querySelector('.page-title').textContent`)).includes(VIDEO_TITLE), 'popup title')
      expectEqual(await popup.eval(`document.getElementById('time').value`), '12:34', 'the Save at chip')
      expectEqual(await popup.eval(`document.getElementById('use-time').checked`), true, 'the time chip is on by default')
      expect((await popup.text()).includes('Also reads the transcript from this page.'), 'the transcript privacy line')
      await screenshot(ctx, popup, 'youtube-1-open')

      await typeNote(popup, 'the argument starts here')
      await popup.eval(`document.getElementById('tags').focus()`)
      await popup.type('econ, #Read-Later')
      await popup.eval(`document.getElementById('note').focus()`)
      const shares = ctx.shares.length
      const notice = await submit(popup)
      expect(notice.startsWith('Saved. Axiom is working on it.'), `notice: ${notice}`)
      expectEqual(ctx.shares.length, shares + 1, 'shares sent')

      const body = lastShare(ctx)
      expectEqual(body['url'], YOUTUBE_URL, 'share url')
      expectEqual(body['title'], VIDEO_TITLE, 'share title (the video title, not the tab title)')
      expectEqual(body['note'], 'the argument starts here', 'share note')
      expectEqual(body['tags'], ['econ', 'read-later'], 'share tags')
      expectEqual(body['anchor'], { kind: 'time', seconds: 754 }, 'share anchor')
      expectEqual(body['content']?.kind, 'transcript', 'content kind')
      expectEqual([body['content']?.language, body['content']?.automatic, body['content']?.channel], ['en', false, VIDEO_CHANNEL], 'transcript language, automatic flag and channel')
      expectEqual(
        body['content']?.segments,
        [
          { startMs: 0, text: CAPTION_LINES[0] },
          { startMs: 4000, text: CAPTION_LINES[1] },
          { startMs: 8000, text: CAPTION_LINES[2] },
        ],
        'transcript segments',
      )
      expect(ctx.br.state.timedtextRequests.includes(`${VIDEO_ID}:en:json3`), `timedtext requests: ${ctx.br.state.timedtextRequests.join(', ')}`)
      expect(!ctx.br.state.timedtextRequests.some((request) => request.includes(':asr')), 'the automatic track was fetched although a human-written English track exists')

      // The server stored what the browser read.
      await waitChip(popup, 'Ready', 'the YouTube save to finish')
      const raw = rawWith(ctx, `video_id: ${VIDEO_ID}`)
      expect(raw, 'no raw file for the video')
      const text = ctx.backend.readRaw(raw)
      expect(text.includes('source_origin: extension'), 'the raw file does not say it came from the extension')
      expect(/^\[0:00\] Welcome to the fixture video\. Incentives shape behaviour\. That is the whole argument\.$/m.test(text), `timestamped paragraph missing:\n${text}`)
      const item = ctx.backend.items().find((entry) => entry.url === `https://youtube.com/watch?v=${VIDEO_ID}` || entry.url === YOUTUBE_URL)
      expect(item, `the queue item is missing: ${JSON.stringify(ctx.backend.items().map((entry) => entry.url))}`)
      expectEqual(item.tags, ['econ', 'read-later'], 'item tags')
      expectEqual([item.meta?.entries?.[0]?.note, item.meta?.entries?.[0]?.anchor?.seconds], ['the argument starts here', 754], 'item note and anchor')
      await screenshot(ctx, popup, 'youtube-2-ready')
      await popup.close()

      // The same video at another time with another note joins the same item.
      let again = await loadedPopup(ctx, page)
      await again.eval(`(() => { const t = document.getElementById('time'); t.focus(); t.select() })()`)
      await again.type('1:05')
      await typeNote(again, 'second look')
      const second = await submit(again)
      expect(second.startsWith('Already in your queue. Your note was added to it.'), `notice for the same video: ${second}`)
      expectEqual(ctx.backend.items().filter((entry) => entry.url === item.url).length, 1, 'items for the same video')
      expectEqual(ctx.backend.items().find((entry) => entry.id === item.id)?.meta?.entries?.map((entry) => entry.anchor?.seconds), [754, 65], 'merged anchors')
      expectEqual((await recentItems(ext(ctx))).length, 1, 'recent saves list entries')
      await again.close()

      // Chip off: no time is recorded.
      again = await loadedPopup(ctx, page)
      await again.click('#use-time')
      expectEqual(await again.eval(`document.getElementById('time').disabled`), true, 'the time field is disabled with the chip off')
      await typeNote(again, 'no time on this one')
      await submit(again)
      const entries = ctx.backend.items().find((entry) => entry.id === item.id)?.meta?.entries ?? []
      expectEqual([entries[2]?.note, entries[2]?.anchor], ['no time on this one', undefined], 'the entry saved with the chip off')
      expect(!('anchor' in lastShare(ctx)), 'the share must carry no anchor with the chip off')
      await again.close()

      // An invalid time is reported and nothing is sent.
      again = await loadedPopup(ctx, page)
      await again.eval(`(() => { const t = document.getElementById('time'); t.focus(); t.select() })()`)
      await again.type('abc')
      await typeNote(again, 'must not be sent')
      const count = ctx.shares.length
      await again.press('Enter', META)
      await again.waitFor(`!document.getElementById('time-error').hidden`, 4000, 'the time error')
      await sleep(400)
      expectEqual(ctx.shares.length, count, 'shares sent after an invalid time')
      expectEqual(await again.eval(`document.getElementById('time').getAttribute('aria-invalid')`), 'true', 'aria-invalid on the time field')
      await screenshot(ctx, again, 'youtube-3-bad-time')

      // "Now" re-reads the player.
      expectEqual(await page.evaluate(`window.__setTime(300)`), 300, 'seeking the fixture player')
      await again.click('.time-row .button-small')
      await again.waitFor(`document.getElementById('time').value === '5:00'`, 4000, 'the Now button to re-read the player')
      await again.close()
      await page.close()
      return 'chip 12:34, transcript (json3, manual en over asr) -> raw file with [0:00] paragraphs, note+anchor on item, merge, chip off, invalid time, Now'
    },
  },

  {
    id: 'youtube-fallbacks',
    area: 4,
    title: 'YouTube: VTT when json3 is empty; a blocked timedtext (429) still saves as a link and Axiom fetches the transcript',
    async run(ctx) {
      await ensurePaired(ctx)
      await clearRecent(ext(ctx))

      // json3 empty, VTT fine.
      ctx.br.state.timedtextRequests.length = 0
      let page = await openPage(ctx, VTT_URL)
      let popup = await loadedPopup(ctx, page)
      await typeNote(popup, 'vtt path')
      await submit(popup)
      let body = lastShare(ctx)
      expectEqual(body['content']?.kind, 'transcript', 'content kind on the VTT path')
      expectEqual(body['content']?.segments?.map((segment: { text: string }) => segment.text), CAPTION_LINES, 'VTT transcript text')
      expect(ctx.br.state.timedtextRequests.some((request) => request === `${VTT_ID}:en:json3`) && ctx.br.state.timedtextRequests.some((request) => request === `${VTT_ID}:en:vtt`), `requests: ${ctx.br.state.timedtextRequests.join(', ')}`)
      await waitChip(popup, 'Ready', 'the VTT save to finish')
      expect(rawWith(ctx, `video_id: ${VTT_ID}`), 'no raw file for the VTT video')
      await popup.close()
      await page.close()

      // Rate limited: link-only share, and the popup says Axiom will fetch it.
      await clearRecent(ext(ctx))
      ctx.backend.seedYouTubeCache(ctx.axiomHome, NO_CAPTIONS_ID, NO_CAPTIONS_TITLE)
      page = await openPage(ctx, NO_CAPTIONS_URL)
      popup = await loadedPopup(ctx, page)
      await typeNote(popup, 'blocked path')
      const notice = await submit(popup)
      expect(/No transcript could be read from the page, so Axiom will fetch it\./.test(notice), `notice: ${notice}`)
      body = lastShare(ctx)
      expect(!('content' in body), 'a failed transcript read must fall back to a link-only share')
      expectEqual([body['url'], body['note'], body['anchor']?.seconds], [NO_CAPTIONS_URL, 'blocked path', 754], 'link-only share still carries url, note and time')
      await screenshot(ctx, popup, 'youtube-4-fallback')
      await waitChip(popup, 'Ready', 'the server-side transcript to finish')
      const raw = rawWith(ctx, `video_id: ${NO_CAPTIONS_ID}`)
      expect(raw && ctx.backend.readRaw(raw).includes('Server side cached line one.'), 'the server did not write its own transcript for the fallback save')
      await popup.close()
      await page.close()
      return 'VTT after empty json3; 429 -> link-only share with warning, server filled in the transcript'
    },
  },

  {
    id: 'page-capture',
    area: 5,
    title: 'ordinary pages: link only by default, Readability text with the opt-in, never localhost without the second opt-in',
    async run(ctx) {
      await ensurePaired(ctx)
      await clearRecent(ext(ctx))
      const settings = await getSettings(ext(ctx))
      expectEqual([settings['sendPageText'], settings['sendPrivatePageText'], settings['sendContent']], [false, false, true], 'default content settings')

      // Default: URL and title only, tracking parameters stripped.
      const defaultUrl = ARTICLE_URL.replace('id=7', 'id=default')
      let page = await openPage(ctx, defaultUrl)
      let popup = await loadedPopup(ctx, page)
      expect((await popup.text()).includes('Sends the link, the title and your note.'), 'the default privacy line')
      await submit(popup)
      let body = lastShare(ctx)
      expectEqual(body['url'], 'https://articles.example/long-read?id=default', 'cleaned url')
      expectEqual(body['title'], 'A Long Read About Wikis', 'share title')
      expect(!('content' in body), 'page text is off by default, so no content may be sent')
      await popup.close()
      await page.close()

      // Opt in on the real settings page.
      const options = await openOptions(ctx, ext(ctx))
      await options.locator('#send-text').check()
      await options.getByText('Saved.').first().waitFor({ timeout: 4000 })
      expectEqual((await getSettings(ext(ctx)))['sendPageText'], true, 'sendPageText after ticking the box')
      await screenshot(ctx, options, 'page-1-options')
      await options.close()

      page = await openPage(ctx, ARTICLE_URL.replace('id=7', 'id=text'))
      popup = await loadedPopup(ctx, page)
      expect((await popup.text()).includes('Also sends the readable text of this page.'), 'the page-text privacy line')
      await submit(popup)
      body = lastShare(ctx)
      expectEqual(body['content']?.kind, 'article', 'content kind with page text on')
      const markdown: string = body['content']?.markdown ?? ''
      expect(markdown.includes('Paragraph 1.') && markdown.includes('spaced repetition') && markdown.includes('A second section'), `article markdown missing the body:\n${markdown.slice(0, 400)}`)
      expect(!markdown.includes('Subscribe to the newsletter'), 'Readability should have dropped the footer')
      await waitChip(popup, 'Ready', 'the article save to finish')
      const raw = rawWith(ctx, 'articles.example/long-read?id=text')
      expect(raw && ctx.backend.readRaw(raw).includes('source_origin: extension'), 'the raw file for the article is missing or does not say it came from the extension')
      await screenshot(ctx, popup, 'page-2-article')
      await popup.close()
      await page.close()

      // localhost: page text stays off until the second opt-in.
      const privateUrl = (n: number) => `${PRIVATE_ARTICLE_URL}?v=${n}`
      page = await openPage(ctx, privateUrl(1))
      popup = await loadedPopup(ctx, page)
      expect((await popup.text()).includes('This is a private address, so page text is not sent.'), 'the private address line')
      await submit(popup)
      body = lastShare(ctx)
      expect(!('content' in body) && !JSON.stringify(body).includes(PRIVATE_SECRET), 'text from a localhost page was sent without the second opt-in')
      await screenshot(ctx, popup, 'page-3-private')
      await popup.close()
      await page.close()

      await patchSettings(ext(ctx), { sendPrivatePageText: true })
      page = await openPage(ctx, privateUrl(2))
      popup = await loadedPopup(ctx, page)
      await submit(popup)
      body = lastShare(ctx)
      expectEqual(body['content']?.kind, 'article', 'content kind for localhost with both opt-ins')
      expect(String(body['content']?.markdown).includes(PRIVATE_SECRET), 'localhost text missing with both opt-ins')
      await popup.close()
      await page.close()

      // Back to defaults for the checks that follow.
      await patchSettings(ext(ctx), { sendPageText: false, sendPrivatePageText: false })
      return 'default link-only; opt-in sends Readability markdown; localhost needs the second opt-in'
    },
  },
]
