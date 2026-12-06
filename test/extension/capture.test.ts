import { JSDOM } from 'jsdom'
import { describe, it, expect } from 'vitest'

import { contentPlan, preferredLanguages, sanitizeArticle, sanitizeSeconds, sanitizeSnapshot, transcriptContent } from '../../apps/extension/src/lib/capture.js'
import { domToMarkdown } from '../../apps/extension/src/lib/markdown.js'
import { classifyUrl } from '../../apps/extension/src/lib/url.js'
import { DEFAULT_SETTINGS } from '../../apps/extension/src/lib/settings.js'

const plan = (url: string, overrides: Partial<typeof DEFAULT_SETTINGS> = {}) => contentPlan({ ...DEFAULT_SETTINGS, ...overrides }, classifyUrl(url), url)

describe('contentPlan', () => {
  const video = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'

  it('reads the transcript on YouTube by default', () => {
    expect(plan(video)).toBe('transcript')
    expect(plan(video, { attachTranscript: false })).toBe('none')
  })

  it('sends no page text unless the person turned it on', () => {
    expect(plan('https://example.com/post')).toBe('none')
    expect(plan('https://example.com/post', { sendPageText: true })).toBe('article')
  })

  it('never sends text from private hosts without the extra opt-in', () => {
    for (const url of ['http://localhost:3000/', 'http://192.168.1.10/admin', 'http://intranet/wiki', 'http://nas.local/']) {
      expect(plan(url, { sendPageText: true }), url).toBe('none')
      expect(plan(url, { sendPageText: true, sendPrivatePageText: true }), url).toBe('article')
    }
  })

  it('is off entirely when the content flag is off, and for unsupported pages', () => {
    expect(plan(video, { sendContent: false })).toBe('none')
    expect(plan('https://example.com/', { sendContent: false, sendPageText: true })).toBe('none')
    expect(plan('chrome://settings', { sendPageText: true })).toBe('none')
  })
})

describe('sanitizeSnapshot', () => {
  const id = 'dQw4w9WgXcQ'
  const good = {
    videoId: id,
    title: '  A   title ',
    author: 'Channel',
    lengthSeconds: 212,
    isLive: false,
    currentTime: 61.8,
    playerResponse: {
      captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: 'https://www.youtube.com/api/timedtext?v=x', languageCode: 'en' }] } },
    },
  }

  it('keeps a matching snapshot and cleans it', () => {
    expect(sanitizeSnapshot(good, id)).toEqual({
      videoId: id,
      title: 'A title',
      channel: 'Channel',
      durationSeconds: 212,
      currentSeconds: 61,
      live: false,
      tracks: [{ baseUrl: 'https://www.youtube.com/api/timedtext?v=x', languageCode: 'en' }],
    })
  })

  it('drops everything about a different video (a stale player after in-page navigation) but keeps the time', () => {
    expect(sanitizeSnapshot({ ...good, videoId: 'zzzzzzzzzzz' }, id)).toEqual({ videoId: id, currentSeconds: 61, live: false, tracks: [] })
  })

  it('survives hostile values', () => {
    expect(sanitizeSnapshot({ videoId: id, title: { x: 1 }, author: 5, lengthSeconds: 'NaN', currentTime: -3, isLive: 'yes', playerResponse: 'x' }, id)).toEqual({ videoId: id, live: false, tracks: [] })
    expect(sanitizeSnapshot(null, id)).toBeNull()
    expect(sanitizeSnapshot('x', id)).toBeNull()
  })

  it('validates seconds', () => {
    expect(sanitizeSeconds(12.9)).toBe(12)
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1e9, '5', null]) expect(sanitizeSeconds(bad), String(bad)).toBeNull()
  })

  it('marks automatic captions', () => {
    const capture = sanitizeSnapshot(good, id)!
    expect(transcriptContent(capture, { baseUrl: 'x', languageCode: 'en', kind: 'asr' }, [{ startMs: 0, text: 'a' }])).toMatchObject({ kind: 'transcript', language: 'en', automatic: true, durationSeconds: 212 })
    expect(transcriptContent(capture, { baseUrl: 'x', languageCode: 'de' }, [{ startMs: 0, text: 'a' }])).toMatchObject({ automatic: false })
  })
})

describe('sanitizeArticle and languages', () => {
  it('needs text', () => {
    expect(sanitizeArticle({ title: 'T', markdown: 'Body' })).toEqual({ kind: 'article', title: 'T', markdown: 'Body' })
    expect(sanitizeArticle({ title: 'T', markdown: '  ' })).toBeNull()
    expect(sanitizeArticle(null)).toBeNull()
    expect(sanitizeArticle({ markdown: 5 })).toBeNull()
  })

  it('lists the person’s languages without duplicates', () => {
    expect(preferredLanguages({ language: 'en-US', languages: ['en-US', 'de'] }, 'en')).toEqual(['en-US', 'de', 'en'])
    expect(preferredLanguages({})).toEqual([])
  })
})

describe('domToMarkdown', () => {
  const convert = (html: string) => domToMarkdown(new JSDOM(`<body>${html}</body>`).window.document.body)

  it('converts the structure Readability returns', () => {
    const md = convert(`
      <h1>Title</h1>
      <p>Hello <strong>bold</strong> and <em>em</em> with <a href="https://example.com/a b">a link</a> and <code>code</code>.</p>
      <ul><li>one</li><li>two<ul><li>nested</li></ul></li></ul>
      <ol><li>first</li><li>second</li></ol>
      <blockquote><p>quoted</p></blockquote>
      <pre>let x = 1
let y = 2</pre>
      <hr>
      <table><tr><th>a</th><th>b</th></tr><tr><td>1</td><td>2</td></tr></table>`)
    expect(md).toContain('# Title')
    expect(md).toContain('Hello **bold** and *em* with [a link](https://example.com/a%20b) and `code`.')
    expect(md).toContain('- one')
    expect(md).toContain('- two')
    expect(md).toContain('  - nested')
    expect(md).toContain('1. first')
    expect(md).toContain('2. second')
    expect(md).toContain('> quoted')
    expect(md).toContain('```\nlet x = 1\nlet y = 2\n```')
    expect(md).toContain('---')
    expect(md).toContain('a | b')
    expect(md).toContain('1 | 2')
  })

  it('drops scripts, styles, forms, frames and navigation', () => {
    const md = convert('<p>keep</p><script>alert(1)</script><style>p{}</style><nav>menu</nav><iframe src="x"></iframe><form><input value="secret"></form><button>click</button>')
    expect(md).toBe('keep')
  })

  it('keeps only http(s) link targets', () => {
    expect(convert('<p><a href="javascript:alert(1)">bad</a> <a href="https://ok.example/">good</a></p>')).toBe('bad [good](https://ok.example/)')
  })

  it('caps the output', () => {
    expect(domToMarkdown(new JSDOM(`<body><p>${'a'.repeat(1000)}</p></body>`).window.document.body, 100)).toHaveLength(100)
  })
})
