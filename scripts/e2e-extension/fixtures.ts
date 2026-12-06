/** Page and caption fixtures. No real site is contacted: the browser is served these through request routing. */

export const VIDEO_ID = 'dQw4w9WgXcQ'
export const VIDEO_TITLE = 'Fixture Video: how incentives work'
export const VIDEO_CHANNEL = 'Fixture Channel'
export const YOUTUBE_URL = `https://www.youtube.com/watch?v=${VIDEO_ID}`

/** A second video, served without usable captions, for the link-only fallback. */
export const NO_CAPTIONS_ID = 'aqz-KE-bpKQ'
export const NO_CAPTIONS_TITLE = 'Fixture Video: captions are blocked'
export const NO_CAPTIONS_URL = `https://www.youtube.com/watch?v=${NO_CAPTIONS_ID}`

/** A third video whose json3 answer is empty, so only the VTT format works. */
export const VTT_ID = 'Zi_XLOBDo_Y'
export const VTT_TITLE = 'Fixture Video: only WebVTT works'
export const VTT_URL = `https://www.youtube.com/watch?v=${VTT_ID}`

/** The text lines that the json3 and VTT fixtures both carry. */
export const CAPTION_LINES = ['Welcome to the fixture video.', 'Incentives shape behaviour.', 'That is the whole argument.']

export function watchPage(options: { id: string; title: string; captionsBase: string | null; currentTime: number }): string {
  const player = {
    videoDetails: { videoId: options.id, title: options.title, author: VIDEO_CHANNEL, lengthSeconds: '213', isLive: false },
    ...(options.captionsBase
      ? {
          captions: {
            playerCaptionsTracklistRenderer: {
              captionTracks: [
                { baseUrl: `${options.captionsBase}&lang=de`, languageCode: 'de', name: { simpleText: 'German' } },
                { baseUrl: `${options.captionsBase}&lang=en&kind=asr`, languageCode: 'en', kind: 'asr', name: { simpleText: 'English (auto-generated)' } },
                { baseUrl: `${options.captionsBase}&lang=en`, languageCode: 'en', name: { simpleText: 'English' } },
              ],
            },
          },
        }
      : {}),
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${options.title} - YouTube</title></head>
<body style="background:#0f0f0f;color:#fff;font-family:sans-serif">
<h1>${options.title}</h1>
<div id="movie_player"><video class="html5-main-video" width="320" height="180" muted playsinline></video></div>
<script>
  window.ytInitialPlayerResponse = ${JSON.stringify(player)};
  const video = document.querySelector('video');
  video.currentTime = ${options.currentTime};
  window.__setTime = (seconds) => { video.currentTime = seconds; return video.currentTime; };
</script>
</body></html>`
}

export function json3(): string {
  return JSON.stringify({
    wireMagic: 'pb3',
    events: [
      { tStartMs: 0, dDurationMs: 4000, segs: [{ utf8: CAPTION_LINES[0] }] },
      { tStartMs: 4000, dDurationMs: 4000, segs: [{ utf8: 'Incentives ' }, { utf8: 'shape behaviour.' }] },
      { tStartMs: 8000, dDurationMs: 4000, segs: [{ utf8: CAPTION_LINES[2] }] },
    ],
  })
}

export function vtt(): string {
  return `WEBVTT

00:00:00.000 --> 00:00:04.000
${CAPTION_LINES[0]}

00:00:04.000 --> 00:00:08.000
${CAPTION_LINES[1]}

00:00:08.000 --> 00:00:12.000
${CAPTION_LINES[2]}
`
}

export const ARTICLE_URL = 'https://articles.example/long-read?utm_source=newsletter&id=7#comments'

export function articlePage(): string {
  const paragraph = (n: number) =>
    `<p>Paragraph ${n}. The fixture article talks about spaced repetition, retrieval practice and why a personal wiki keeps what a bookmark folder forgets. It is long enough for the readability heuristics to treat this page as an article and not as navigation.</p>`
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>A Long Read About Wikis</title></head>
<body><nav><a href="/">Home</a> <a href="/about">About</a></nav>
<article><h1>A Long Read About Wikis</h1>${[1, 2, 3, 4, 5, 6, 7, 8].map(paragraph).join('\n')}
<h2>A second section</h2>${[9, 10, 11, 12].map(paragraph).join('\n')}</article>
<footer>Subscribe to the newsletter</footer></body></html>`
}

export const PRIVATE_ARTICLE_URL = 'http://localhost:4173/internal-wiki'
export const PRIVATE_SECRET = 'INTRANET-ONLY-SECRET-PHRASE'

export function privateArticlePage(): string {
  const paragraph = (n: number) =>
    `<p>Internal paragraph ${n}. ${PRIVATE_SECRET} lives only on this intranet page about quarterly planning, headcount and the private roadmap for the platform team, which is long enough to count as an article.</p>`
  return `<!doctype html><html><head><meta charset="utf-8"><title>Internal Wiki</title></head>
<body><article><h1>Internal Wiki</h1>${[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(paragraph).join('\n')}</article></body></html>`
}

export const SELECTION_URL = 'https://articles.example/selection-page'

export function selectionPage(): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Selection Page</title></head>
<body><p id="quote">This sentence is the part worth keeping.</p></body></html>`
}
