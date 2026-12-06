/**
 * Optional, best-effort, NOT part of `pnpm e2e:extension`'s pass/fail:
 *
 *   pnpm e2e:extension --real-youtube
 *
 * Opens one real public YouTube watch page over the network and reports what
 * the extension's transcript capture actually gets back, because YouTube changes
 * how captions are served and the fixtures cannot tell us. It never fails the
 * run: it prints what happened. Only YouTube's own hosts are reachable from the
 * browser; the Axiom side stays offline.
 */
import { type Context, openPage, sleep, swEval } from './context.js'
import { ensurePaired } from './checks-capture.js'

/** "Me at the zoo": the first YouTube video, 19 seconds, public. */
const VIDEO = 'jNQXAC9IVRw'

export async function runRealYouTube(ctx: Context): Promise<string[]> {
  const lines: string[] = []
  const say = (line: string) => lines.push(line)
  await ensurePaired(ctx)
  ctx.br.state.allowRealYouTube = true

  const url = `https://www.youtube.com/watch?v=${VIDEO}`
  const page = await openPage(ctx, url)
  say(`opened ${url}; final URL ${page.url()}`)
  await sleep(5000)

  const probe = await page.evaluate(`(async () => {
    const text = document.body.innerText.slice(0, 400).replace(/\\s+/g, ' ');
    const consent = /before you continue|consent\\.youtube|Accept all|Reject all/i.test(document.body.innerText) || location.hostname.startsWith('consent.');
    const player = document.getElementById('movie_player');
    const response = (player && player.getPlayerResponse && player.getPlayerResponse()) || window.ytInitialPlayerResponse || null;
    const details = response && response.videoDetails;
    const tracks = response && response.captions && response.captions.playerCaptionsTracklistRenderer && response.captions.playerCaptionsTracklistRenderer.captionTracks;
    const video = document.querySelector('video');
    const out = {
      consentWall: consent,
      title: details && details.title,
      videoIdMatches: Boolean(details && details.videoId === ${JSON.stringify(VIDEO)}),
      playabilityStatus: response && response.playabilityStatus && response.playabilityStatus.status,
      captionTracks: (tracks || []).map((t) => ({ lang: t.languageCode, kind: t.kind || 'manual', hasBaseUrl: typeof t.baseUrl === 'string' })),
      videoElement: Boolean(video),
      currentTime: video ? video.currentTime : null,
      paused: video ? video.paused : null,
      pageTextHead: text,
      fetches: [],
    };
    for (const t of (tracks || []).slice(0, 2)) {
      for (const fmt of ['json3', 'vtt']) {
        try {
          const u = new URL(t.baseUrl); u.searchParams.set('fmt', fmt);
          const r = await fetch(u.toString(), { credentials: 'same-origin' });
          const body = await r.text();
          out.fetches.push({ lang: t.languageCode, kind: t.kind || 'manual', fmt, status: r.status, bytes: body.length, hasPoToken: /[?&]pot=/.test(t.baseUrl), head: body.slice(0, 80) });
        } catch (e) {
          out.fetches.push({ lang: t.languageCode, fmt, error: String(e) });
        }
      }
    }
    return out;
  })()`)
  say(`page probe: ${JSON.stringify(probe, null, 2)}`)

  // What the page's own player sends when captions are switched on: does it add a token the track address lacks?
  const playerRequests: string[] = []
  page.on('response', async (response) => {
    const target = new URL(response.url())
    if (target.hostname.endsWith('youtube.com') && target.pathname === '/api/timedtext') {
      const body = await response.body().catch(() => Buffer.alloc(0))
      playerRequests.push(`status ${response.status()}, ${body.length} bytes, params: ${[...target.searchParams.keys()].join(',')}`)
    }
  })
  const toggled = await page.evaluate(`(() => { const button = document.querySelector('.ytp-subtitles-button'); if (!button) return 'no CC button'; button.click(); return 'clicked CC (pressed before: ' + button.getAttribute('aria-pressed') + ')'; })()`)
  await sleep(5000)
  say(`player captions: ${toggled}; its own timedtext requests: ${playerRequests.length === 0 ? 'none seen' : playerRequests.join(' | ')}`)

  // The extension's own path.
  const before = ctx.shares.length
  try {
    await swEval(
      ctx.br.shim,
      `chrome.tabs.query({}).then((tabs) => { const tab = tabs.find((t) => t.url && t.url.includes(${JSON.stringify(VIDEO)})); if (!tab) throw new Error('no tab'); globalThis.__axiomListeners.menu[0]({ menuItemId: 'save-page' }, tab); return 1 })`,
    )
    await sleep(8000)
    const share = ctx.shares.slice(before).at(-1)
    if (!share) say('the extension sent no share')
    else {
      const content = share.body['content']
      say(`extension share: url=${share.body['url']} title=${JSON.stringify(share.body['title'])} anchor=${JSON.stringify(share.body['anchor'])}`)
      say(
        content
          ? `extension share carried a ${content.kind} (${content.segments?.length ?? 0} segments, language ${content.language}, automatic ${content.automatic})`
          : 'extension share carried NO transcript content (link-only fallback)',
      )
    }
  } catch (error) {
    say(`driving the extension failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  await page.close()
  ctx.br.state.allowRealYouTube = false
  return lines
}
