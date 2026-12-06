import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import matter from 'gray-matter'

// Same isolation as scout-drain.test.ts: no agent, no network, no provider.
vi.mock('../../src/agent/index.js', () => ({ createAxiomAgent: vi.fn() }))

vi.mock('../../src/core/ingest.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/core/ingest.js')>('../../src/core/ingest.js')
  return { ...actual, ingest: vi.fn() }
})

vi.mock('../../src/core/clip.js', () => ({
  clipUrl: vi.fn(async (url: string) => ({ filename: 'clipped.md', title: `Clipped ${url}`, reused: false })),
}))

import { ingest, LockBusyError } from '../../src/core/ingest.js'
import { renderMarkdown } from '../../src/core/markdown.js'
import { releaseLock } from '../../src/core/lock.js'
import {
  MAX_SCOUT_ENTRIES,
  buildShareItems,
  drainScout,
  formatClock,
  loadScoutItems,
  normalizeAnchor,
  normalizeCapturedAt,
  pendingNoteSyncs,
  queueShare,
  reduceScoutEvents,
  renderScoutNotes,
  scoutIngestContext,
  shareMetaFromBody,
  type ScoutEvent,
  type ScoutItem,
} from '../../src/core/scout.js'
import type { AxiomConfig } from '../../src/config/index.js'

/** The compilation lock is re-entrant for our own pid, so pose as a live parent process. */
function holdWikiLockAsOtherProcess(wikiDir: string): void {
  fs.writeFileSync(path.join(wikiDir, 'lock'), JSON.stringify({ pid: process.ppid, acquiredAt: new Date().toISOString() }))
}

const VIDEO = 'dQw4w9WgXcQ'
const VIDEO_URL = `https://www.youtube.com/watch?v=${VIDEO}`
const PAGE_ID = 'sources/rick'

function scaffold(): { wikiDir: string; config: AxiomConfig } {
  const wikiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-scout-notes-'))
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

function writeSourcePage(wikiDir: string): string {
  const file = path.join(wikiDir, `wiki/pages/${PAGE_ID}.md`)
  fs.writeFileSync(
    file,
    matter.stringify('A summary of the video.\n', {
      title: 'Rick',
      summary: 'A video',
      tags: ['video'],
      category: 'sources',
      sources: ['clipped.md'],
      updatedAt: '2026-01-01',
    }),
  )
  return file
}

function mockIngestWritingPage(wikiDir: string) {
  vi.mocked(ingest).mockImplementation(async () => {
    writeSourcePage(wikiDir)
    return {
      summary: 'ok',
      pages: [`wiki/pages/${PAGE_ID}.md`],
      files: [{ filename: 'clipped.md', status: 'success' }],
    } as unknown as Awaited<ReturnType<typeof ingest>>
  })
}

const event = (partial: Record<string, unknown>) => ({ at: '2026-01-01T00:00:00.000Z', ...partial }) as unknown as ScoutEvent

function baseItem(overrides: Partial<ScoutItem> = {}): ScoutItem {
  return {
    id: 'scout_a',
    key: 'url:https://example.com',
    kind: 'url',
    url: 'https://example.com',
    tags: [],
    source: 'test',
    addedAt: '2026-01-01T00:00:00.000Z',
    status: 'queued',
    attempts: 0,
    ...overrides,
  }
}

describe('validation', () => {
  it('rejects bad anchors', () => {
    for (const seconds of [-1, Number.NaN, Number.POSITIVE_INFINITY, '90', null, 100 * 3600 + 1]) {
      expect(() => normalizeAnchor({ kind: 'time', seconds }), String(seconds)).toThrow(/seconds/)
    }
    expect(() => normalizeAnchor('90')).toThrow(/object/)
    expect(() => normalizeAnchor({ kind: 'page', seconds: 3 })).toThrow(/kind/)
    expect(() => normalizeAnchor({ kind: 'time', seconds: 3, label: 5 })).toThrow(/label/)
  })

  it('floors seconds and trims labels', () => {
    const anchor = normalizeAnchor({ kind: 'time', seconds: 12.9, label: `  ${'x'.repeat(500)}  ` })
    expect(anchor.seconds).toBe(12)
    expect(anchor.label).toHaveLength(120)
  })

  it('rejects a bad capturedAt and normalizes a good one', () => {
    for (const value of ['yesterday', '', 12, '2026-13-45T00:00:00Z', '2026-02-30 nonsense']) {
      expect(() => normalizeCapturedAt(value), String(value)).toThrow(/capturedAt/)
    }
    expect(normalizeCapturedAt('2026-03-04T05:06:07+02:00')).toBe('2026-03-04T03:06:07.000Z')
  })

  it('shareMetaFromBody skips absent fields, caps the title, and reports type errors', () => {
    expect(shareMetaFromBody({})).toEqual({})
    expect(shareMetaFromBody({ title: null, anchor: null })).toEqual({})
    expect(shareMetaFromBody({ title: `  ${'t'.repeat(1000)} ` }).title).toHaveLength(300)
    expect(() => shareMetaFromBody({ title: 5 })).toThrow(/title/)
    expect(() => shareMetaFromBody({ capturedAt: 'nope' })).toThrow(/capturedAt/)
    expect(() => shareMetaFromBody({ anchor: { kind: 'time', seconds: -5 } })).toThrow(/seconds/)
  })

  it('buildShareItems throws on invalid meta and truncates an oversize note', () => {
    expect(() => buildShareItems({ url: VIDEO_URL, anchor: { kind: 'time', seconds: -1 } })).toThrow(/seconds/)
    expect(() => buildShareItems({ url: VIDEO_URL, capturedAt: 'later' })).toThrow(/capturedAt/)
    const built = buildShareItems({ url: VIDEO_URL, note: 'n'.repeat(10_000) })
    expect(built.items[0]?.note).toHaveLength(4000)
    expect(built.items[0]?.meta?.entries?.[0]?.note).toHaveLength(4000)
  })
})

describe('anchors on a share', () => {
  it('stores title, capturedAt, note and anchor on meta', () => {
    const built = buildShareItems({
      url: VIDEO_URL,
      note: 'the key idea',
      title: 'Never gonna',
      capturedAt: '2026-02-01T10:00:00Z',
      anchor: { kind: 'time', seconds: 754, label: 'chorus' },
    })
    const item = built.items[0]
    expect(item?.url).toBe(`https://youtube.com/watch?v=${VIDEO}`)
    expect(item?.meta).toEqual({
      title: 'Never gonna',
      capturedAt: '2026-02-01T10:00:00.000Z',
      entries: [
        {
          at: '2026-02-01T10:00:00.000Z',
          note: 'the key idea',
          anchor: { kind: 'time', seconds: 754, label: 'chorus' },
        },
      ],
    })
  })

  it('derives an anchor from ?t=, &start= and #t= when none is given', () => {
    const seconds = (url: string) => buildShareItems({ url }).items[0]?.meta?.entries?.[0]?.anchor?.seconds
    expect(seconds(`https://youtu.be/${VIDEO}?t=90`)).toBe(90)
    expect(seconds(`${VIDEO_URL}&t=1m30s`)).toBe(90)
    expect(seconds(`${VIDEO_URL}&start=45`)).toBe(45)
    expect(seconds(`${VIDEO_URL}#t=12`)).toBe(12)
    expect(seconds(VIDEO_URL)).toBeUndefined()
    // The queue key still collapses to the video, so the id is stable.
    expect(buildShareItems({ url: `${VIDEO_URL}&t=9` }).items[0]?.key).toBe(`url:https://youtube.com/watch?v=${VIDEO}`)
  })

  it('an explicit anchor wins over the one in the URL', () => {
    const built = buildShareItems({ url: `${VIDEO_URL}&t=9`, anchor: { kind: 'time', seconds: 200 } })
    expect(built.items[0]?.meta?.entries?.[0]?.anchor?.seconds).toBe(200)
  })

  it('does not derive anchors for non-YouTube links', () => {
    expect(buildShareItems({ url: 'https://example.com/a?t=30' }).items[0]?.meta).toBeUndefined()
  })
})

describe('sharing the same thing again', () => {
  let wikiDir: string

  beforeEach(() => {
    ;({ wikiDir } = scaffold())
  })
  afterEach(() => {
    fs.rmSync(wikiDir, { recursive: true, force: true })
  })

  it('appends the new anchor and note to the existing item and still reports a duplicate', () => {
    const first = queueShare(wikiDir, { url: VIDEO_URL, note: 'first', anchor: { kind: 'time', seconds: 10 } })
    const second = queueShare(wikiDir, { url: VIDEO_URL, note: 'second', anchor: { kind: 'time', seconds: 99 }, title: 'T' })

    expect(first.added).toHaveLength(1)
    expect(second.added).toHaveLength(0)
    expect(second.duplicates).toHaveLength(1)
    expect(second.duplicates[0]?.meta?.entries?.map((entry) => entry.anchor?.seconds)).toEqual([10, 99])
    expect(second.duplicates[0]?.meta?.title).toBe('T')

    const [stored] = loadScoutItems(wikiDir)
    expect(stored?.meta?.entries?.map((entry) => entry.note)).toEqual(['first', 'second'])
    expect(loadScoutItems(wikiDir)).toHaveLength(1)
  })

  it('does not append exact duplicates or write an event for them', () => {
    queueShare(wikiDir, { url: VIDEO_URL, note: 'same', anchor: { kind: 'time', seconds: 10 } })
    const before = fs.readFileSync(path.join(wikiDir, 'scout/queue.jsonl'), 'utf-8')
    const again = queueShare(wikiDir, { url: VIDEO_URL, note: 'same', anchor: { kind: 'time', seconds: 10 } })
    expect(again.duplicates).toHaveLength(1)
    expect(fs.readFileSync(path.join(wikiDir, 'scout/queue.jsonl'), 'utf-8')).toBe(before)
  })

  it('treats a ?t= in the repeated URL as a new anchor', () => {
    queueShare(wikiDir, { url: VIDEO_URL })
    const again = queueShare(wikiDir, { url: `https://youtu.be/${VIDEO}?t=300` })
    expect(again.duplicates[0]?.meta?.entries?.[0]?.anchor?.seconds).toBe(300)
  })

  it('bounds the number of entries', () => {
    queueShare(wikiDir, { url: VIDEO_URL })
    for (let i = 0; i < MAX_SCOUT_ENTRIES + 10; i += 1) {
      queueShare(wikiDir, { url: VIDEO_URL, anchor: { kind: 'time', seconds: i } })
    }
    expect(loadScoutItems(wikiDir)[0]?.meta?.entries).toHaveLength(MAX_SCOUT_ENTRIES)
  })

  it('a failed item that is shared again keeps its id and merges entries', () => {
    const id = queueShare(wikiDir, { url: VIDEO_URL, note: 'one' }).added[0]?.id as string
    fs.appendFileSync(
      path.join(wikiDir, 'scout/queue.jsonl'),
      `${JSON.stringify(event({ type: 'failed', id, error: 'boom' }))}\n`,
    )
    const again = queueShare(wikiDir, { url: VIDEO_URL, note: 'two' })
    expect(again.added[0]?.id).toBe(id)
    expect(again.added[0]?.message).toBeUndefined()
    expect(loadScoutItems(wikiDir)[0]?.meta?.entries?.map((entry) => entry.note)).toEqual(['one', 'two'])
  })
})

describe('reducer: progress and annotate', () => {
  const shared = event({ type: 'share', item: baseItem() })

  it('progress sets phase and message on queued and running items', () => {
    const [queued] = reduceScoutEvents([shared, event({ type: 'progress', id: 'scout_a', phase: 'waiting', message: 'waiting for another job' })])
    expect(queued?.status).toBe('queued')
    expect(queued?.phase).toBe('waiting')
    expect(queued?.message).toBe('waiting for another job')

    const [running] = reduceScoutEvents([
      shared,
      event({ type: 'start', id: 'scout_a' }),
      event({ type: 'progress', id: 'scout_a', phase: 'fetching', message: 'Fetching https://example.com' }),
      event({ type: 'progress', id: 'scout_a', phase: 'compiling' }),
    ])
    expect(running?.phase).toBe('compiling')
    expect(running?.message).toBeUndefined()
  })

  it('start clears an earlier waiting phase', () => {
    const [item] = reduceScoutEvents([
      shared,
      event({ type: 'progress', id: 'scout_a', phase: 'waiting', message: 'x' }),
      event({ type: 'start', id: 'scout_a' }),
    ])
    expect(item?.phase).toBeUndefined()
    expect(item?.message).toBeUndefined()
  })

  it('done clears phase and message; failed keeps the reason as message', () => {
    const progress = event({ type: 'progress', id: 'scout_a', phase: 'indexing', message: 'm' })
    const [done] = reduceScoutEvents([shared, event({ type: 'start', id: 'scout_a' }), progress, event({ type: 'done', id: 'scout_a', result: { pages: [] } })])
    expect(done?.status).toBe('done')
    expect(done?.phase).toBeUndefined()
    expect(done?.message).toBeUndefined()

    const [failed] = reduceScoutEvents([shared, event({ type: 'start', id: 'scout_a' }), progress, event({ type: 'failed', id: 'scout_a', error: 'no transcript' })])
    expect(failed?.phase).toBeUndefined()
    expect(failed?.message).toBe('no transcript')
    expect(failed?.lastError).toBe('no transcript')
  })

  it('a late progress event cannot revive a finished item', () => {
    const [item] = reduceScoutEvents([
      shared,
      event({ type: 'done', id: 'scout_a' }),
      event({ type: 'progress', id: 'scout_a', phase: 'compiling' }),
    ])
    expect(item?.phase).toBeUndefined()
  })

  it('a requeue with a message becomes a waiting item; without one it clears', () => {
    const [waiting] = reduceScoutEvents([
      shared,
      event({ type: 'start', id: 'scout_a' }),
      event({ type: 'requeue', id: 'scout_a', undoAttempt: true, message: 'waiting for another job' }),
    ])
    expect(waiting?.status).toBe('queued')
    expect(waiting?.phase).toBe('waiting')
    expect(waiting?.message).toBe('waiting for another job')
    expect(waiting?.lastError).toBeUndefined()

    const [cleared] = reduceScoutEvents([shared, event({ type: 'requeue', id: 'scout_a', message: 'x' }), event({ type: 'requeue', id: 'scout_a' })])
    expect(cleared?.phase).toBeUndefined()
  })

  it('ignores unknown phases and unknown event types', () => {
    const [item] = reduceScoutEvents([
      shared,
      event({ type: 'progress', id: 'scout_a', phase: 'teleporting' }),
      event({ type: 'future-thing', id: 'scout_a', whatever: 1 }),
    ])
    expect(item?.phase).toBeUndefined()
    expect(item?.status).toBe('queued')
  })

  it('annotate merges entries without duplicates, and notes records the applied count', () => {
    const entry = { at: 'x', note: 'hi', anchor: { kind: 'time' as const, seconds: 5 } }
    const [item] = reduceScoutEvents([
      shared,
      event({ type: 'annotate', id: 'scout_a', entries: [entry], title: 'T' }),
      event({ type: 'annotate', id: 'scout_a', entries: [entry] }),
      event({ type: 'done', id: 'scout_a', result: { pages: ['sources/x'] } }),
      event({ type: 'notes', id: 'scout_a', applied: 1, pages: ['sources/x'] }),
    ])
    expect(item?.meta?.entries).toHaveLength(1)
    expect(item?.meta?.title).toBe('T')
    expect(item?.result?.notesApplied).toBe(1)
    expect(item?.result?.notePages).toEqual(['sources/x'])
  })
})

describe('rendering', () => {
  const entries = (list: Array<{ note?: string; seconds?: number; label?: string }>) =>
    list.map((entry) => ({
      at: 'x',
      ...(entry.note ? { note: entry.note } : {}),
      ...(entry.seconds !== undefined
        ? { anchor: { kind: 'time' as const, seconds: entry.seconds, ...(entry.label ? { label: entry.label } : {}) } }
        : {}),
    }))

  it('formats clock times', () => {
    expect(formatClock(5)).toBe('0:05')
    expect(formatClock(754)).toBe('12:34')
    expect(formatClock(3723)).toBe('1:02:03')
  })

  it('links a YouTube timestamp to youtu.be with the verified id', () => {
    const block = renderScoutNotes(
      baseItem({ url: `https://youtube.com/watch?v=${VIDEO}`, meta: { entries: entries([{ note: 'key idea', seconds: 754 }, { note: 'general' }]) } }),
    )
    expect(block).toContain(`- [12:34](https://youtu.be/${VIDEO}?t=754) — key idea`)
    expect(block).toContain('- general')
    expect(block).toContain('## My notes')
  })

  it('never fabricates a link for a non-YouTube source', () => {
    const block = renderScoutNotes(baseItem({ meta: { entries: entries([{ note: 'look here', seconds: 61 }]) } })) ?? ''
    expect(block).toContain('- 1:01 — look here')
    expect(block).not.toMatch(/\]\(/)
    expect(block).not.toContain('youtu')
  })

  it('does not link an id that is not a real video id', () => {
    const block = renderScoutNotes(baseItem({ url: 'https://youtube.com/watch?v=abc123', meta: { entries: entries([{ note: 'n', seconds: 3 }]) } })) ?? ''
    expect(block).not.toMatch(/\]\(/)
  })

  it('returns null when there is nothing to show', () => {
    expect(renderScoutNotes(baseItem())).toBeNull()
  })

  it('neutralizes hostile text: no HTML, no frontmatter fence, no wiki-link, no marker', () => {
    const hostile =
      '</li><script>alert(1)</script><img src=x onerror=alert(2)>\n---\ntitle: pwned\n---\n[[Secret page]] [x](javascript:alert(3)) <!-- /scout:notes --> # heading'
    const block = renderScoutNotes(baseItem({ url: VIDEO_URL, meta: { entries: entries([{ note: hostile, seconds: 5, label: '<b>x</b>' }]) } })) ?? ''

    // One bullet, no line of its own for the injected syntax.
    const lines = block.split('\n')
    expect(lines.filter((line) => line.startsWith('- '))).toHaveLength(1)
    expect(lines).not.toContain('---')
    // The injected marker is escaped text inside the bullet; only our own end marker stands alone.
    expect(lines.filter((line) => line.trim() === '<!-- /scout:notes -->')).toHaveLength(1)
    expect(block).not.toContain('<script')
    expect(block).not.toContain('[[')

    const html = renderMarkdown(block)
    expect(html).not.toMatch(/<script/i)
    // The words survive as inert, entity-escaped text; no element or attribute carries them.
    expect(html).not.toMatch(/<[a-z][^>]*\sonerror/i)
    expect(html).not.toMatch(/<img/i)
    expect(html).not.toMatch(/href="javascript:/i)
    expect(html.match(/<a /g)).toHaveLength(1)
    expect(html).not.toMatch(/<h1/i)
    expect(html).not.toMatch(/class="wiki-link|href="\/page\/Secret/i)
  })

  it('builds the ingest context from notes, not from tags or the url', () => {
    expect(scoutIngestContext(baseItem())).toBeUndefined()
    const context = scoutIngestContext(
      baseItem({ note: 'top note', meta: { entries: entries([{ note: 'top note' }, { note: 'at the end', seconds: 3600 }]) } }),
    )
    expect(context).toContain('- top note')
    expect(context).toContain('- at 1:00:00: at the end')
    expect(context?.match(/top note/g)).toHaveLength(1)
    expect(context).toMatch(/not part of the source/)
  })
})

describe('drain: notes reach ingest and the page', () => {
  let wikiDir: string
  let config: AxiomConfig

  beforeEach(() => {
    ;({ wikiDir, config } = scaffold())
    vi.mocked(ingest).mockReset()
    mockIngestWritingPage(wikiDir)
  })
  afterEach(() => {
    releaseLock(wikiDir)
    fs.rmSync(wikiDir, { recursive: true, force: true })
  })

  it('passes the note as ingest context and writes a My notes block with a deep link', async () => {
    queueShare(wikiDir, { url: VIDEO_URL, note: 'why it matters', anchor: { kind: 'time', seconds: 754 } })
    const result = await drainScout(config, {})

    expect(result.failed).toBe(0)
    const call = vi.mocked(ingest).mock.calls[0]
    expect(call?.[1]).toMatchObject({ file: 'clipped.md' })
    expect((call?.[1] as { context?: string }).context).toContain('why it matters')

    const page = matter(fs.readFileSync(path.join(wikiDir, `wiki/pages/${PAGE_ID}.md`), 'utf-8'))
    expect(page.data['title']).toBe('Rick')
    expect(page.content).toContain('## My notes')
    expect(page.content).toContain(`[12:34](https://youtu.be/${VIDEO}?t=754) — why it matters`)

    const [item] = loadScoutItems(wikiDir)
    expect(item?.status).toBe('done')
    expect(item?.result?.notesApplied).toBe(1)
    expect(item?.result?.notePages).toEqual([PAGE_ID])
    expect(pendingNoteSyncs(wikiDir)).toBe(0)
  })

  it('sends no context when the share has no note', async () => {
    queueShare(wikiDir, { url: VIDEO_URL })
    await drainScout(config, {})
    expect((vi.mocked(ingest).mock.calls[0]?.[1] as { context?: string }).context).toBeUndefined()
    const page = fs.readFileSync(path.join(wikiDir, `wiki/pages/${PAGE_ID}.md`), 'utf-8')
    expect(page).not.toContain('My notes')
  })

  it('keeps the page frontmatter intact for a hostile note', async () => {
    queueShare(wikiDir, { url: VIDEO_URL, note: '---\ntitle: pwned\n---\n<script>x</script>' })
    await drainScout(config, {})
    const page = matter(fs.readFileSync(path.join(wikiDir, `wiki/pages/${PAGE_ID}.md`), 'utf-8'))
    expect(page.data['title']).toBe('Rick')
    expect(page.content).not.toContain('<script')
    expect(page.content.split('\n')).not.toContain('---')
  })

  it('a later share of a done item adds its note to the page on the next drain', async () => {
    queueShare(wikiDir, { url: VIDEO_URL, note: 'first', anchor: { kind: 'time', seconds: 10 } })
    await drainScout(config, {})

    const again = queueShare(wikiDir, { url: VIDEO_URL, note: 'second', anchor: { kind: 'time', seconds: 99 } })
    expect(again.duplicates[0]?.status).toBe('done')
    expect(pendingNoteSyncs(wikiDir)).toBe(1)

    vi.mocked(ingest).mockClear()
    await drainScout(config, {})
    expect(vi.mocked(ingest)).not.toHaveBeenCalled()

    const body = matter(fs.readFileSync(path.join(wikiDir, `wiki/pages/${PAGE_ID}.md`), 'utf-8')).content
    expect(body).toContain(`?t=10) — first`)
    expect(body).toContain(`?t=99) — second`)
    // Replaced in place, not duplicated.
    expect(body.match(/## My notes/g)).toHaveLength(1)
    expect(pendingNoteSyncs(wikiDir)).toBe(0)
    expect(loadScoutItems(wikiDir)[0]?.result?.notesApplied).toBe(2)
    expect(fs.readFileSync(path.join(wikiDir, 'wiki/log.md'), 'utf-8')).toMatch(/maintain \| scout notes added to sources\/rick/)
    // A reshare of a video does not look like a new ingested source.
    expect(fs.readFileSync(path.join(wikiDir, 'wiki/log.md'), 'utf-8')).not.toMatch(/ingest \| .*notes/)
  })

  it('leaves the notes pending while the wiki lock is held, then writes them', async () => {
    queueShare(wikiDir, { url: VIDEO_URL, note: 'first' })
    await drainScout(config, {})
    queueShare(wikiDir, { url: VIDEO_URL, note: 'second' })

    holdWikiLockAsOtherProcess(wikiDir)
    await drainScout(config, {})
    expect(pendingNoteSyncs(wikiDir)).toBe(1)
    expect(fs.readFileSync(path.join(wikiDir, `wiki/pages/${PAGE_ID}.md`), 'utf-8')).not.toContain('second')

    fs.rmSync(path.join(wikiDir, 'lock'))
    await drainScout(config, {})
    expect(pendingNoteSyncs(wikiDir)).toBe(0)
    expect(fs.readFileSync(path.join(wikiDir, `wiki/pages/${PAGE_ID}.md`), 'utf-8')).toContain('second')
  })

  it('files an inbox note with its title and notes block', async () => {
    queueShare(wikiDir, { text: 'remember to read the paper', title: 'Reading list', note: 'for Friday' })
    await drainScout(config, {})
    const [item] = loadScoutItems(wikiDir)
    expect(item?.status).toBe('done')
    const inbox = item?.result?.inbox as string
    const page = matter(fs.readFileSync(path.join(wikiDir, `wiki/pages/${inbox}.md`), 'utf-8'))
    expect(page.data['title']).toBe('Reading list')
    expect(page.content).toContain('- for Friday')
  })
})

describe('drain: progress events', () => {
  let wikiDir: string
  let config: AxiomConfig

  beforeEach(() => {
    ;({ wikiDir, config } = scaffold())
    vi.mocked(ingest).mockReset()
  })
  afterEach(() => {
    releaseLock(wikiDir)
    fs.rmSync(wikiDir, { recursive: true, force: true })
  })

  function progressEvents(id: string) {
    return fs
      .readFileSync(path.join(wikiDir, 'scout/queue.jsonl'), 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as ScoutEvent)
      .filter((entry): entry is Extract<ScoutEvent, { type: 'progress' }> => entry.type === 'progress' && entry.id === id)
  }

  it('walks transcribing, compiling, indexing for a video and clears them when done', async () => {
    mockIngestWritingPage(wikiDir)
    const id = queueShare(wikiDir, { url: VIDEO_URL }).added[0]?.id as string
    await drainScout(config, {})
    expect(progressEvents(id).map((entry) => entry.phase)).toEqual(['transcribing', 'compiling', 'indexing'])
    const [item] = loadScoutItems(wikiDir)
    expect(item?.phase).toBeUndefined()
    expect(item?.message).toBeUndefined()
  })

  it('uses fetching for an ordinary page', async () => {
    mockIngestWritingPage(wikiDir)
    const id = queueShare(wikiDir, { url: 'https://example.com/post' }).added[0]?.id as string
    await drainScout(config, {})
    expect(progressEvents(id)[0]?.phase).toBe('fetching')
  })

  it('records the reason on a failure', async () => {
    vi.mocked(ingest).mockRejectedValue(new Error('model exploded'))
    queueShare(wikiDir, { url: 'https://example.com/broken' })
    await drainScout(config, {})
    const [item] = loadScoutItems(wikiDir)
    expect(item?.status).toBe('failed')
    expect(item?.message).toBe('model exploded')
    expect(item?.phase).toBeUndefined()
  })

  it('marks queued items as waiting when the wiki is busy, once', async () => {
    vi.mocked(ingest).mockRejectedValue(new LockBusyError(1, null))
    queueShare(wikiDir, { url: 'https://example.com/one' })
    queueShare(wikiDir, { url: 'https://example.com/two' })

    await drainScout(config, {})
    const items = loadScoutItems(wikiDir)
    expect(items.map((item) => item.status)).toEqual(['queued', 'queued'])
    expect(items.map((item) => item.phase)).toEqual(['waiting', 'waiting'])
    expect(items.every((item) => item.message === 'waiting for another job')).toBe(true)
    expect(items.every((item) => item.lastError === undefined && item.attempts === 0)).toBe(true)

    // Busy before starting anything: no new progress events on the next poll.
    holdWikiLockAsOtherProcess(wikiDir)
    const before = fs.readFileSync(path.join(wikiDir, 'scout/queue.jsonl'), 'utf-8')
    await drainScout(config, {})
    expect(fs.readFileSync(path.join(wikiDir, 'scout/queue.jsonl'), 'utf-8')).toBe(before)
  })
})
