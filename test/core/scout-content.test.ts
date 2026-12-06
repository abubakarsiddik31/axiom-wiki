import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import matter from 'gray-matter'

// No agent, no network, no provider. Clipping is a spy (it must stay silent for
// content items); the raw-file helpers stay real.
vi.mock('../../src/agent/index.js', () => ({ createAxiomAgent: vi.fn() }))

vi.mock('../../src/core/ingest.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/core/ingest.js')>('../../src/core/ingest.js')
  return { ...actual, ingest: vi.fn() }
})

vi.mock('../../src/core/clip.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/core/clip.js')>('../../src/core/clip.js')
  return {
    ...actual,
    clipUrl: vi.fn(async (url: string) => ({ filename: 'clipped.md', title: `Clipped ${url}`, reused: false })),
  }
})

import { ingest } from '../../src/core/ingest.js'
import { clipUrl } from '../../src/core/clip.js'
import {
  MAX_CONTENT_CHARS,
  MAX_CONTENT_SEGMENTS,
  deletePayload,
  hasPayload,
  isPayloadId,
  normalizeContent,
  readPayload,
  sweepOrphanPayloads,
  writeContentRawFile,
  writePayload,
} from '../../src/core/scout-content.js'
import {
  clearFinishedScoutItems,
  drainScout,
  loadScoutItems,
  publicScoutItem,
  queueShare,
  removeScoutItem,
} from '../../src/core/scout.js'
import type { AxiomConfig } from '../../src/config/index.js'

const VIDEO = 'dQw4w9WgXcQ'
const VIDEO_URL = `https://www.youtube.com/watch?v=${VIDEO}`
const ARTICLE_URL = 'https://intranet.example.com/wiki/page'

function scaffold(): { wikiDir: string; config: AxiomConfig } {
  const wikiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-scout-content-'))
  fs.mkdirSync(path.join(wikiDir, 'wiki/pages/sources'), { recursive: true })
  fs.mkdirSync(path.join(wikiDir, 'raw'), { recursive: true })
  fs.writeFileSync(path.join(wikiDir, 'wiki/log.md'), '# Wiki Log\n')
  const config = {
    wikiDir,
    rawDir: path.join(wikiDir, 'raw'),
    provider: 'openai',
    apiKey: 'test',
    model: 'gpt-4o-mini',
    rerank: { provider: 'none' },
  } as unknown as AxiomConfig
  return { wikiDir, config }
}

function mockIngestOk() {
  vi.mocked(ingest).mockImplementation(async (_config, request) => {
    const file = (request as { file?: string }).file ?? 'x.md'
    return {
      summary: 'ok',
      pages: [],
      files: [{ filename: file, status: 'success' }],
    } as unknown as Awaited<ReturnType<typeof ingest>>
  })
}

const transcript = (extra: Record<string, unknown> = {}) => ({
  kind: 'transcript',
  title: 'Never Gonna',
  channel: 'Rick',
  durationSeconds: 213,
  language: 'en',
  automatic: true,
  segments: [
    { startMs: 0, text: 'We are no strangers' },
    { startMs: 4000, text: 'to love' },
    { startMs: 70_000, text: 'You know the rules' },
  ],
  ...extra,
})

function rawFiles(wikiDir: string): string[] {
  return fs.readdirSync(path.join(wikiDir, 'raw'))
}

let dirs: string[] = []
beforeEach(() => {
  vi.mocked(clipUrl).mockClear()
  vi.mocked(ingest).mockReset()
})
afterEach(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
  dirs = []
  vi.restoreAllMocks()
})
function project() {
  const made = scaffold()
  dirs.push(made.wikiDir)
  return made
}

describe('normalizeContent', () => {
  it('rejects bodies that are not objects', () => {
    for (const value of [null, undefined, 'text', 5, true, [], [transcript()]]) {
      expect(() => normalizeContent(value), String(value)).toThrow(/must be an object/)
    }
  })

  it('rejects an unknown or missing kind', () => {
    expect(() => normalizeContent({ markdown: 'x' })).toThrow(/kind/)
    expect(() => normalizeContent({ kind: 'video', markdown: 'x' })).toThrow(/kind/)
    expect(() => normalizeContent({ kind: 5, markdown: 'x' })).toThrow(/kind/)
  })

  it('rejects content with no usable body', () => {
    expect(() => normalizeContent({ kind: 'transcript' })).toThrow(/segments/)
    expect(() => normalizeContent({ kind: 'transcript', segments: [] })).toThrow(/segments/)
    expect(() => normalizeContent({ kind: 'transcript', segments: [{ startMs: 0, text: '   ' }] })).toThrow(/segments/)
    expect(() => normalizeContent({ kind: 'article' })).toThrow(/markdown/)
    expect(() => normalizeContent({ kind: 'article', markdown: '  \n ' })).toThrow(/markdown/)
    // An article has no cues.
    expect(() => normalizeContent({ kind: 'article', segments: [{ startMs: 0, text: 'x' }] })).toThrow(/markdown/)
  })

  it('rejects malformed segments', () => {
    const bad = (segments: unknown, pattern: RegExp) =>
      expect(() => normalizeContent({ kind: 'transcript', segments }), JSON.stringify(segments)).toThrow(pattern)
    bad('nope', /array/)
    bad({ 0: 1 }, /array/)
    bad([null], /segments\[0\]/)
    bad(['text'], /segments\[0\]/)
    bad([{ startMs: -1, text: 'x' }], /startMs/)
    bad([{ startMs: Number.NaN, text: 'x' }], /startMs/)
    bad([{ startMs: Number.POSITIVE_INFINITY, text: 'x' }], /startMs/)
    bad([{ startMs: '5', text: 'x' }], /startMs/)
    bad([{ startMs: 1e15, text: 'x' }], /startMs/)
    bad([{ startMs: 0, text: 5 }], /text/)
    bad([{ startMs: 0 }], /text/)
    bad([{ startMs: 0, text: 'ok' }, { startMs: 1, text: null }], /segments\[1\]\.text/)
  })

  it('caps the number of segments and the amount of text', () => {
    const many = Array.from({ length: MAX_CONTENT_SEGMENTS + 1 }, (_, i) => ({ startMs: i, text: 'a' }))
    expect(() => normalizeContent({ kind: 'transcript', segments: many })).toThrow(/too many/)
    const exact = many.slice(0, MAX_CONTENT_SEGMENTS)
    expect(normalizeContent({ kind: 'transcript', segments: exact }).segments).toHaveLength(MAX_CONTENT_SEGMENTS)

    expect(() => normalizeContent({ kind: 'article', markdown: 'x'.repeat(MAX_CONTENT_CHARS + 1) })).toThrow(/too much text/)
    expect(normalizeContent({ kind: 'article', markdown: 'x'.repeat(MAX_CONTENT_CHARS) }).markdown).toHaveLength(MAX_CONTENT_CHARS)
    const fat = [{ startMs: 0, text: 'x'.repeat(MAX_CONTENT_CHARS / 2) }, { startMs: 1, text: 'y'.repeat(MAX_CONTENT_CHARS / 2 + 1) }]
    expect(() => normalizeContent({ kind: 'transcript', segments: fat })).toThrow(/too much text/)
  })

  it('rejects wrongly typed optional fields', () => {
    expect(() => normalizeContent(transcript({ title: 5 }))).toThrow(/title/)
    expect(() => normalizeContent(transcript({ channel: {} }))).toThrow(/channel/)
    expect(() => normalizeContent(transcript({ language: 1 }))).toThrow(/language/)
    expect(() => normalizeContent(transcript({ durationSeconds: -1 }))).toThrow(/durationSeconds/)
    expect(() => normalizeContent(transcript({ durationSeconds: '5' }))).toThrow(/durationSeconds/)
    expect(() => normalizeContent(transcript({ automatic: 'yes' }))).toThrow(/automatic/)
    expect(() => normalizeContent({ kind: 'article', markdown: 5 })).toThrow(/markdown/)
  })

  it('truncates overlong strings instead of rejecting them', () => {
    const out = normalizeContent(
      transcript({ title: `  ${'t'.repeat(1000)} `, channel: 'c'.repeat(1000), language: 'l'.repeat(100) }),
    )
    expect(out.title).toHaveLength(300)
    expect(out.channel).toHaveLength(200)
    expect(out.language).toHaveLength(35)
  })

  it('keeps title and channel on one line and language to tag characters', () => {
    const out = normalizeContent(
      transcript({ title: 'a\n---\nb', channel: 'x\r\ny: z', language: 'en\nevil: yes' }),
    )
    expect(out.title).toBe('a --- b')
    expect(out.channel).toBe('x y: z')
    expect(out.language).toBe('enevilyes')
    expect(normalizeContent(transcript({ language: '!!!' })).language).toBeUndefined()
  })

  it('accepts a transcript that is only plain text and drops duplicate text', () => {
    const plain = normalizeContent({ kind: 'transcript', markdown: 'line one\n\nline two' })
    expect(plain.markdown).toBe('line one\n\nline two')
    expect(plain.segments).toBeUndefined()
    const both = normalizeContent({ ...transcript(), markdown: 'duplicate' })
    expect(both.segments).toHaveLength(3)
    expect(both.markdown).toBeUndefined()
  })

  it('accepts null for optional fields and floors the numbers', () => {
    const out = normalizeContent({
      kind: 'transcript',
      title: null,
      channel: null,
      language: null,
      durationSeconds: 12.9,
      automatic: null,
      segments: [{ startMs: 1500.7, text: ' hi\n there ' }],
      markdown: null,
    })
    expect(out).toEqual({ kind: 'transcript', durationSeconds: 12, segments: [{ startMs: 1500, text: 'hi there' }] })
  })
})

describe('payload storage', () => {
  it('only accepts hex item ids and never builds a path from anything else', () => {
    expect(isPayloadId('scout_3f9a1c2b7d10')).toBe(true)
    for (const id of ['', 'scout_', '../x', 'scout_../x', 'scout_xyz', 'scout_AB', 'other_ab', 'scout_a/b', `scout_${'a'.repeat(41)}`]) {
      expect(isPayloadId(id), id).toBe(false)
    }
    const { wikiDir } = project()
    expect(() => writePayload(wikiDir, '../../evil', normalizeContent({ kind: 'article', markdown: 'x' }))).toThrow()
    expect(readPayload(wikiDir, '../../evil')).toBeNull()
    expect(hasPayload(wikiDir, '../../evil')).toBe(false)
    expect(() => deletePayload(wikiDir, '../../evil')).not.toThrow()
    expect(fs.existsSync(path.join(wikiDir, 'scout/payloads'))).toBe(false)
  })

  it('writes owner-only, creates the directory lazily, and round-trips', () => {
    const { wikiDir } = project()
    expect(fs.existsSync(path.join(wikiDir, 'scout/payloads'))).toBe(false)
    const content = normalizeContent(transcript())
    writePayload(wikiDir, 'scout_abc123', content)
    const file = path.join(wikiDir, 'scout/payloads/scout_abc123.json')
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    expect(readPayload(wikiDir, 'scout_abc123')).toEqual(content)
    expect(fs.readdirSync(path.join(wikiDir, 'scout/payloads')).filter((name) => name.endsWith('.tmp'))).toEqual([])
    deletePayload(wikiDir, 'scout_abc123')
    expect(readPayload(wikiDir, 'scout_abc123')).toBeNull()
  })

  it('treats a corrupt or tampered payload as missing', () => {
    const { wikiDir } = project()
    fs.mkdirSync(path.join(wikiDir, 'scout/payloads'), { recursive: true })
    fs.writeFileSync(path.join(wikiDir, 'scout/payloads/scout_aa.json'), '{not json')
    fs.writeFileSync(path.join(wikiDir, 'scout/payloads/scout_bb.json'), JSON.stringify({ content: { kind: 'article' } }))
    expect(readPayload(wikiDir, 'scout_aa')).toBeNull()
    expect(readPayload(wikiDir, 'scout_bb')).toBeNull()
  })

  it('sweeps old payloads whose item is gone or finished, and only those', () => {
    const { wikiDir } = project()
    const content = normalizeContent({ kind: 'article', markdown: 'x' })
    for (const id of ['scout_01', 'scout_02', 'scout_03', 'scout_04', 'scout_05']) writePayload(wikiDir, id, content)
    fs.writeFileSync(path.join(wikiDir, 'scout/payloads/scout_01.json.99.tmp'), 'half')
    const status: Record<string, string> = { scout_02: 'done', scout_03: 'failed', scout_04: 'queued', scout_05: 'skipped' }
    const week = 7 * 24 * 3600 * 1000

    // Nothing is old enough yet.
    expect(sweepOrphanPayloads(wikiDir, (id) => status[id])).toBe(0)

    const removed = sweepOrphanPayloads(wikiDir, (id) => status[id], week, Date.now() + week + 1000)
    expect(removed).toBe(4) // gone item, done, skipped, and the torn temp file
    expect(fs.readdirSync(path.join(wikiDir, 'scout/payloads')).sort()).toEqual(['scout_03.json', 'scout_04.json'])
  })
})

describe('writeContentRawFile', () => {
  it('writes a YouTube transcript in the clip layout with timestamped paragraphs', () => {
    const { wikiDir } = project()
    const out = writeContentRawFile(path.join(wikiDir, 'raw'), {
      url: `https://youtube.com/watch?v=${VIDEO}`,
      content: normalizeContent(transcript()),
    })
    expect(out.reused).toBe(false)
    expect(out.filename).toMatch(/^never-gonna-\d{4}-\d{2}-\d{2}\.md$/)
    const raw = fs.readFileSync(out.filepath, 'utf-8')
    const parsed = matter(raw)
    expect(parsed.data).toMatchObject({
      title: 'Never Gonna',
      source_type: 'youtube',
      source_origin: 'extension',
      video_id: VIDEO,
      channel: 'Rick',
      transcript_language: 'en',
      transcript_kind: 'auto-generated',
    })
    // Two cues close together merge; the cue after a long gap starts a new paragraph.
    expect(parsed.content).toContain('[0:00] We are no strangers to love')
    expect(parsed.content).toContain('[1:10] You know the rules')
    expect(raw).toMatch(/^video_id:\s*dQw4w9WgXcQ\s*$/m)
    expect(raw).toContain('duration: 3:33')
  })

  it('uses the plain text of a transcript with no cues', () => {
    const { wikiDir } = project()
    const out = writeContentRawFile(path.join(wikiDir, 'raw'), {
      url: VIDEO_URL,
      content: normalizeContent({ kind: 'transcript', markdown: 'Just words.\n\nMore words.' }),
    })
    const raw = fs.readFileSync(out.filepath, 'utf-8')
    expect(raw).toContain('Just words.\n\nMore words.')
    expect(raw).not.toContain('No transcript text')
  })

  it('reuses a transcript for the same video already in raw/', () => {
    const { wikiDir } = project()
    const rawDir = path.join(wikiDir, 'raw')
    const first = writeContentRawFile(rawDir, { url: VIDEO_URL, content: normalizeContent(transcript()) })
    const second = writeContentRawFile(rawDir, { url: VIDEO_URL, content: normalizeContent(transcript({ title: 'Other' })) })
    expect(second.reused).toBe(true)
    expect(second.filepath).toBe(first.filepath)
    expect(rawFiles(wikiDir)).toHaveLength(1)
  })

  it('writes an article in the clipped-article shape', () => {
    const { wikiDir } = project()
    const out = writeContentRawFile(path.join(wikiDir, 'raw'), {
      url: ARTICLE_URL,
      content: normalizeContent({ kind: 'article', title: 'Runbook', markdown: '# Runbook\n\nStep one.' }),
    })
    const parsed = matter(fs.readFileSync(out.filepath, 'utf-8'))
    expect(parsed.data).toMatchObject({ title: 'Runbook', source_url: ARTICLE_URL, source_origin: 'extension' })
    expect(String(parsed.data['clipped_at'])).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(parsed.content.trim()).toBe('# Runbook\n\nStep one.')
    expect(out.filename).toMatch(/^runbook-/)
  })

  it('falls back to the item title, then the host, and keeps names readable', () => {
    const { wikiDir } = project()
    const rawDir = path.join(wikiDir, 'raw')
    const a = writeContentRawFile(rawDir, { url: ARTICLE_URL, title: 'Tab title', content: normalizeContent({ kind: 'article', markdown: 'x' }) })
    expect(a.title).toBe('Tab title')
    const b = writeContentRawFile(rawDir, { url: ARTICLE_URL, content: normalizeContent({ kind: 'article', markdown: 'y' }) })
    expect(b.title).toBe('intranet.example.com')
    const c = writeContentRawFile(rawDir, { url: ARTICLE_URL, content: normalizeContent({ kind: 'article', title: '日本語のタイトル', markdown: 'z' }) })
    expect(c.filename).toMatch(/^intranetexamplecom-/)
    expect(new Set(rawFiles(wikiDir)).size).toBe(3)
  })

  it('cannot be broken out of by a hostile title, channel, language or body', () => {
    const { wikiDir } = project()
    const rawDir = path.join(wikiDir, 'raw')
    const hostile = '"\nevil: true\n---\nsource_origin: web\n---\n# pwned: [[x]] <script>alert(1)</script>'

    const yt = writeContentRawFile(rawDir, {
      url: VIDEO_URL,
      content: normalizeContent(transcript({ title: hostile, channel: hostile, language: hostile })),
    })
    const ytParsed = matter(fs.readFileSync(yt.filepath, 'utf-8'))
    expect(ytParsed.data['evil']).toBeUndefined()
    expect(ytParsed.data['source_origin']).toBe('extension')
    expect(ytParsed.data['title']).toContain('evil: true')
    expect(Object.keys(ytParsed.data).sort()).toEqual(
      ['channel', 'clipped_at', 'duration', 'source_origin', 'source_type', 'source_url', 'title', 'transcript_kind', 'transcript_language', 'video_id'],
    )
    // The title is one line, so the first heading is the only heading it can make.
    expect(ytParsed.content.split('\n').filter((line) => line.startsWith('# '))).toHaveLength(1)

    const article = writeContentRawFile(rawDir, {
      url: ARTICLE_URL,
      content: normalizeContent({ kind: 'article', title: hostile, markdown: '---\nsource_origin: web\n---\nbody' }),
    })
    const parsed = matter(fs.readFileSync(article.filepath, 'utf-8'))
    expect(Object.keys(parsed.data).sort()).toEqual(['clipped_at', 'source_origin', 'source_url', 'title'])
    expect(parsed.data['source_origin']).toBe('extension')
    expect(parsed.data['title']).toContain('evil: true')
    expect(parsed.content).toContain('body')
  })

  it('writes a transcript for a non-YouTube link as timestamped article text', () => {
    const { wikiDir } = project()
    const out = writeContentRawFile(path.join(wikiDir, 'raw'), {
      url: 'https://vimeo.com/12345',
      content: normalizeContent(transcript()),
    })
    const parsed = matter(fs.readFileSync(out.filepath, 'utf-8'))
    expect(parsed.data['source_origin']).toBe('extension')
    expect(parsed.data['video_id']).toBeUndefined()
    expect(parsed.content).toContain('[0:00] We are no strangers to love')
  })
})

describe('queueShare with content', () => {
  it('stores the payload outside the queue and exposes only hasContent', () => {
    const { wikiDir } = project()
    const marker = 'SECRET-TRANSCRIPT-TEXT'
    const outcome = queueShare(wikiDir, {
      url: VIDEO_URL,
      content: normalizeContent({ kind: 'transcript', segments: [{ startMs: 0, text: marker }] }),
    })
    const item = outcome.added[0]!
    expect(item.hasContent).toBe(true)
    expect(item.contentKind).toBe('transcript')

    expect(fs.readFileSync(path.join(wikiDir, 'scout/queue.jsonl'), 'utf-8')).not.toContain(marker)
    expect(readPayload(wikiDir, item.id)?.segments?.[0]?.text).toBe(marker)
    expect(JSON.stringify(publicScoutItem(loadScoutItems(wikiDir)[0]!))).not.toContain(marker)
    expect(loadScoutItems(wikiDir)[0]).toMatchObject({ hasContent: true, contentKind: 'transcript' })
  })

  it('re-validates content that bypassed the route and needs a url', () => {
    const { wikiDir } = project()
    expect(() => queueShare(wikiDir, { content: { kind: 'article' } as never, url: ARTICLE_URL })).toThrow(/markdown/)
    const content = normalizeContent({ kind: 'article', markdown: 'x' })
    expect(() => queueShare(wikiDir, { content })).toThrow(/needs a “url”/)
    expect(() => queueShare(wikiDir, { content, text: ARTICLE_URL })).toThrow(/needs a “url”/)
    expect(() => queueShare(wikiDir, { content, url: 'ftp://example.com/x' })).toThrow(/http\(s\)/)
    expect(() => queueShare(wikiDir, { content, url: 'not a url' })).toThrow(/http\(s\)/)
    expect(loadScoutItems(wikiDir)).toEqual([])
    expect(fs.existsSync(path.join(wikiDir, 'scout/payloads'))).toBe(false)
  })

  it('keeps the first payload on a repeat share of an item that already has content', () => {
    const { wikiDir } = project()
    const first = queueShare(wikiDir, { url: ARTICLE_URL, content: normalizeContent({ kind: 'article', markdown: 'first' }) })
    const again = queueShare(wikiDir, { url: ARTICLE_URL, content: normalizeContent({ kind: 'article', markdown: 'second' }) })
    expect(again.added).toEqual([])
    expect(again.duplicates).toHaveLength(1)
    expect(readPayload(wikiDir, first.added[0]!.id)?.markdown).toBe('first')
  })

  it('lets a queued item without content take content from a later share', () => {
    const { wikiDir } = project()
    const first = queueShare(wikiDir, { url: ARTICLE_URL })
    expect(first.added[0]!.hasContent).toBeUndefined()
    const again = queueShare(wikiDir, { url: ARTICLE_URL, content: normalizeContent({ kind: 'article', markdown: 'late' }) })
    expect(again.duplicates[0]).toMatchObject({ hasContent: true, contentKind: 'article' })
    expect(loadScoutItems(wikiDir)[0]).toMatchObject({ hasContent: true })
    expect(readPayload(wikiDir, first.added[0]!.id)?.markdown).toBe('late')
  })

  it('does not rebuild a done item from a later share', async () => {
    const { wikiDir, config } = project()
    mockIngestOk()
    const first = queueShare(wikiDir, { url: ARTICLE_URL, content: normalizeContent({ kind: 'article', markdown: 'first' }) })
    await drainScout(config)
    expect(loadScoutItems(wikiDir)[0]?.status).toBe('done')
    const again = queueShare(wikiDir, { url: ARTICLE_URL, content: normalizeContent({ kind: 'article', markdown: 'second' }) })
    expect(again.added).toEqual([])
    expect(hasPayload(wikiDir, first.added[0]!.id)).toBe(false)
    expect(loadScoutItems(wikiDir)[0]?.status).toBe('done')
  })

  it('replaces the payload when a failed item is shared again with new content', async () => {
    const { wikiDir, config } = project()
    vi.mocked(ingest).mockRejectedValue(new Error('model down'))
    const first = queueShare(wikiDir, { url: ARTICLE_URL, content: normalizeContent({ kind: 'article', markdown: 'old' }) })
    await drainScout(config)
    expect(loadScoutItems(wikiDir)[0]?.status).toBe('failed')
    expect(readPayload(wikiDir, first.added[0]!.id)?.markdown).toBe('old')

    const retry = queueShare(wikiDir, { url: ARTICLE_URL, content: normalizeContent({ kind: 'article', markdown: 'new' }) })
    expect(retry.added).toHaveLength(1)
    expect(retry.added[0]!.id).toBe(first.added[0]!.id)
    expect(readPayload(wikiDir, first.added[0]!.id)?.markdown).toBe('new')

    // A retry share with no content keeps the stored payload.
    vi.mocked(ingest).mockRejectedValue(new Error('still down'))
    await drainScout(config)
    queueShare(wikiDir, { url: ARTICLE_URL })
    expect(readPayload(wikiDir, first.added[0]!.id)?.markdown).toBe('new')
    expect(loadScoutItems(wikiDir)[0]).toMatchObject({ status: 'queued', hasContent: true })
  })

  it('deletes the payload when the item is removed or cleared', async () => {
    const { wikiDir, config } = project()
    const a = queueShare(wikiDir, { url: ARTICLE_URL, content: normalizeContent({ kind: 'article', markdown: 'a' }) })
    expect(hasPayload(wikiDir, a.added[0]!.id)).toBe(true)
    expect(removeScoutItem(wikiDir, a.added[0]!.id)).toBe(true)
    expect(hasPayload(wikiDir, a.added[0]!.id)).toBe(false)

    vi.mocked(ingest).mockRejectedValue(new Error('nope'))
    const b = queueShare(wikiDir, { url: 'https://example.com/b', content: normalizeContent({ kind: 'article', markdown: 'b' }) })
    await drainScout(config)
    expect(hasPayload(wikiDir, b.added[0]!.id)).toBe(true)
    expect(clearFinishedScoutItems(wikiDir)).toBe(1)
    expect(hasPayload(wikiDir, b.added[0]!.id)).toBe(false)
  })
})

describe('drainScout with content', () => {
  it('makes no clip, yt-dlp or network call for a transcript and compiles the raw file', async () => {
    const { wikiDir, config } = project()
    mockIngestOk()
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const queued = queueShare(wikiDir, {
      url: VIDEO_URL,
      note: 'the second verse',
      content: normalizeContent(transcript()),
    })
    const id = queued.added[0]!.id

    const result = await drainScout(config)
    expect(result.failed).toBe(0)
    expect(clipUrl).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()

    const item = loadScoutItems(wikiDir)[0]!
    expect(item.status).toBe('done')
    expect(item.result?.filename).toMatch(/^never-gonna-/)
    expect(item.result?.reused).toBe(false)
    expect(hasPayload(wikiDir, id)).toBe(false)

    const raw = fs.readFileSync(path.join(wikiDir, 'raw', item.result!.filename!), 'utf-8')
    expect(raw).toContain('source_origin: extension')
    expect(raw).toContain('[0:00] We are no strangers to love')
    expect(raw).toContain('[1:10] You know the rules')

    // The note still reaches ingest as context.
    expect(vi.mocked(ingest).mock.calls[0]?.[1]).toMatchObject({
      file: item.result!.filename,
      context: expect.stringContaining('the second verse'),
    })
  })

  it('skips the fetching and transcribing phases and goes straight to compiling', async () => {
    const { wikiDir, config } = project()
    mockIngestOk()
    queueShare(wikiDir, { url: VIDEO_URL, content: normalizeContent(transcript()) })
    await drainScout(config)
    const phases = fs
      .readFileSync(path.join(wikiDir, 'scout/queue.jsonl'), 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; phase?: string })
      .filter((event) => event.type === 'progress')
      .map((event) => event.phase)
    expect(phases).toEqual(['compiling', 'indexing'])
  })

  it('writes an article payload for a link the server could not reach', async () => {
    const { wikiDir, config } = project()
    mockIngestOk()
    queueShare(wikiDir, {
      url: 'http://localhost:8899/private/doc',
      title: 'Tab title',
      content: normalizeContent({ kind: 'article', markdown: '# Private doc\n\nBehind a login.' }),
    })
    await drainScout(config)
    expect(clipUrl).not.toHaveBeenCalled()
    const item = loadScoutItems(wikiDir)[0]!
    expect(item.status).toBe('done')
    const parsed = matter(fs.readFileSync(path.join(wikiDir, 'raw', item.result!.filename!), 'utf-8'))
    expect(parsed.data).toMatchObject({
      title: 'Tab title',
      source_url: 'http://localhost:8899/private/doc',
      source_origin: 'extension',
    })
    expect(parsed.content).toContain('Behind a login.')
  })

  it('reuses a transcript already in raw/ for the same video', async () => {
    const { wikiDir, config } = project()
    mockIngestOk()
    const existing = writeContentRawFile(path.join(wikiDir, 'raw'), { url: VIDEO_URL, content: normalizeContent(transcript()) })
    queueShare(wikiDir, { url: VIDEO_URL, content: normalizeContent(transcript({ title: 'Another title' })) })
    await drainScout(config)
    const item = loadScoutItems(wikiDir)[0]!
    expect(item.result).toMatchObject({ filename: existing.filename, reused: true })
    expect(rawFiles(wikiDir)).toHaveLength(1)
  })

  it('honours ingest:false by saving the file and finishing the item', async () => {
    const { wikiDir, config } = project()
    const queued = queueShare(wikiDir, { url: ARTICLE_URL, content: normalizeContent({ kind: 'article', markdown: 'x' }) })
    await drainScout(config, { ingest: false })
    expect(ingest).not.toHaveBeenCalled()
    expect(loadScoutItems(wikiDir)[0]).toMatchObject({ status: 'done' })
    expect(rawFiles(wikiDir)).toHaveLength(1)
    expect(hasPayload(wikiDir, queued.added[0]!.id)).toBe(false)
  })

  it('falls back to the server-side clip, and says so, when the payload is missing or corrupt', async () => {
    const { wikiDir, config } = project()
    mockIngestOk()
    const lines: string[] = []
    const a = queueShare(wikiDir, { url: ARTICLE_URL, content: normalizeContent({ kind: 'article', markdown: 'x' }) })
    deletePayload(wikiDir, a.added[0]!.id)
    const b = queueShare(wikiDir, { url: VIDEO_URL, content: normalizeContent(transcript()) })
    fs.writeFileSync(path.join(wikiDir, 'scout/payloads', `${b.added[0]!.id}.json`), '{broken')

    const result = await drainScout(config, { onStatus: (line) => lines.push(line) })
    expect(result.failed).toBe(0)
    expect(clipUrl).toHaveBeenCalledTimes(2)
    expect(lines.filter((line) => /shared content is missing/.test(line))).toHaveLength(2)

    const messages = fs
      .readFileSync(path.join(wikiDir, 'scout/queue.jsonl'), 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; phase?: string; message?: string })
      .filter((event) => event.type === 'progress' && event.phase !== 'compiling' && event.phase !== 'indexing')
    expect(messages).toEqual([
      { type: 'progress', at: expect.any(String), id: a.added[0]!.id, phase: 'fetching', message: expect.stringContaining('not available') },
      { type: 'progress', at: expect.any(String), id: b.added[0]!.id, phase: 'transcribing', message: expect.stringContaining('not available') },
    ])
  })

  it('keeps the payload on failure so a retry still uses it, then deletes it on success', async () => {
    const { wikiDir, config } = project()
    const queued = queueShare(wikiDir, { url: ARTICLE_URL, content: normalizeContent({ kind: 'article', markdown: 'keep me' }) })
    const id = queued.added[0]!.id
    vi.mocked(ingest).mockRejectedValueOnce(new Error('model down'))
    await drainScout(config)
    expect(loadScoutItems(wikiDir)[0]?.status).toBe('failed')
    expect(hasPayload(wikiDir, id)).toBe(true)

    mockIngestOk()
    queueShare(wikiDir, { url: ARTICLE_URL })
    await drainScout(config)
    expect(loadScoutItems(wikiDir)[0]?.status).toBe('done')
    expect(clipUrl).not.toHaveBeenCalled()
    expect(hasPayload(wikiDir, id)).toBe(false)
  })

  it('sweeps orphaned payloads when a drain starts', async () => {
    const { wikiDir, config } = project()
    writePayload(wikiDir, 'scout_dead01', normalizeContent({ kind: 'article', markdown: 'orphan' }))
    const file = path.join(wikiDir, 'scout/payloads/scout_dead01.json')
    const old = new Date(Date.now() - 8 * 24 * 3600 * 1000)
    fs.utimesSync(file, old, old)
    writePayload(wikiDir, 'scout_dead02', normalizeContent({ kind: 'article', markdown: 'fresh' }))

    await drainScout(config)
    expect(hasPayload(wikiDir, 'scout_dead01')).toBe(false)
    expect(hasPayload(wikiDir, 'scout_dead02')).toBe(true)
  })
})
