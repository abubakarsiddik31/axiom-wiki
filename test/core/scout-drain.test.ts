import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

// ingest.ts reaches scout.ts through the agent tools. Cut that cycle so
// importActual below cannot hand scout.ts an unmocked ingest.
vi.mock('../../src/agent/index.js', () => ({ createAxiomAgent: vi.fn() }))

vi.mock('../../src/core/ingest.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/core/ingest.js')>('../../src/core/ingest.js')
  return { ...actual, ingest: vi.fn() }
})

vi.mock('../../src/core/clip.js', () => ({
  clipUrl: vi.fn(async (url: string) => ({
    filename: 'clipped.md',
    title: `Clipped ${url}`,
    reused: false,
  })),
}))

import { ingest, LockBusyError } from '../../src/core/ingest.js'
import {
  SCOUT_STALE_RUNNING_MS,
  appendScoutEvent,
  drainScout,
  loadScoutItems,
  queueShare,
  reduceScoutEvents,
  type ScoutEvent,
} from '../../src/core/scout.js'
import type { AxiomConfig } from '../../src/config/index.js'

function scaffold(): { wikiDir: string; config: AxiomConfig } {
  const wikiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-scout-drain-'))
  fs.mkdirSync(path.join(wikiDir, 'wiki/pages/concepts'), { recursive: true })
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

describe('drain when the wiki lock is taken mid-run', () => {
  let wikiDir: string
  let config: AxiomConfig

  beforeEach(() => {
    ;({ wikiDir, config } = scaffold())
    vi.mocked(ingest).mockReset()
  })

  afterEach(() => {
    fs.rmSync(wikiDir, { recursive: true, force: true })
  })

  it('leaves the item queued, stops the pass, and records no failure', async () => {
    queueShare(wikiDir, { url: 'https://example.com/first' })
    queueShare(wikiDir, { url: 'https://example.com/second' })
    vi.mocked(ingest).mockRejectedValue(new LockBusyError(4242, '2026-01-01T00:00:00.000Z'))

    const lines: string[] = []
    const result = await drainScout(config, { onStatus: (line) => lines.push(line) })

    expect(vi.mocked(ingest)).toHaveBeenCalledTimes(1)
    expect(result.failed).toBe(0)
    expect(result.processed).toHaveLength(0)
    expect(result.busy).toBe(true)
    expect(result.reason).toMatch(/busy/i)
    expect(result.remaining).toBe(2)

    const items = loadScoutItems(wikiDir)
    expect(items.map((item) => item.status)).toEqual(['queued', 'queued'])
    expect(items.every((item) => item.lastError === undefined)).toBe(true)
    // The aborted attempt must not eat into the retry count.
    expect(items.every((item) => item.attempts === 0)).toBe(true)
    expect(lines.some((line) => /busy/i.test(line) && /queued/i.test(line))).toBe(true)
  })

  it('still marks a real ingest error as failed', async () => {
    queueShare(wikiDir, { url: 'https://example.com/broken' })
    vi.mocked(ingest).mockRejectedValue(new Error('model exploded'))

    const result = await drainScout(config, {})

    expect(result.failed).toBe(1)
    expect(result.busy).toBe(false)
    const [item] = loadScoutItems(wikiDir)
    expect(item?.status).toBe('failed')
    expect(item?.lastError).toBe('model exploded')
  })

  it('picks the item up again on the next pass once the wiki is free', async () => {
    queueShare(wikiDir, { url: 'https://example.com/retry-me' })
    vi.mocked(ingest).mockRejectedValueOnce(new LockBusyError(null, null))
    vi.mocked(ingest).mockResolvedValueOnce({
      summary: 'ok',
      pages: ['wiki/pages/sources/retry-me.md'],
      files: [{ filename: 'clipped.md', status: 'success' }],
    } as unknown as Awaited<ReturnType<typeof ingest>>)

    const first = await drainScout(config, {})
    expect(first.busy).toBe(true)
    expect(loadScoutItems(wikiDir)[0]?.status).toBe('queued')

    const second = await drainScout(config, {})
    expect(second.busy).toBe(false)
    expect(second.failed).toBe(0)
    expect(loadScoutItems(wikiDir)[0]?.status).toBe('done')
  })
})

describe('recovering items left running by a crashed drain', () => {
  let wikiDir: string
  let config: AxiomConfig

  beforeEach(() => {
    ;({ wikiDir, config } = scaffold())
    vi.mocked(ingest).mockReset()
  })

  afterEach(() => {
    fs.rmSync(wikiDir, { recursive: true, force: true })
  })

  /** Queues a text share (no network, no ingest) and marks it started `ageMs` ago. */
  function startedItem(ageMs: number, text = 'a note that was mid-drain') {
    const id = queueShare(wikiDir, { text }).added[0]?.id as string
    appendScoutEvent(wikiDir, { type: 'start', at: new Date(Date.now() - ageMs).toISOString(), id })
    return id
  }

  it('requeues and then drains a running item older than the threshold', async () => {
    const id = startedItem(SCOUT_STALE_RUNNING_MS + 60_000)
    expect(loadScoutItems(wikiDir)[0]?.status).toBe('running')

    const lines: string[] = []
    const result = await drainScout(config, { ingest: false, onStatus: (line) => lines.push(line) })

    expect(lines.some((line) => /recovered/i.test(line))).toBe(true)
    expect(result.processed.map((item) => item.id)).toEqual([id])
    const item = loadScoutItems(wikiDir)[0]
    expect(item?.status).toBe('done')
    // The crashed attempt and the new one both count.
    expect(item?.attempts).toBe(2)
  })

  it('does NOT requeue a running item that started recently', async () => {
    const id = startedItem(30_000)

    const result = await drainScout(config, { ingest: false })

    expect(result.processed).toHaveLength(0)
    const item = loadScoutItems(wikiDir).find((entry) => entry.id === id)
    expect(item?.status).toBe('running')
    expect(item?.attempts).toBe(1)
  })

  it('honours a custom threshold', async () => {
    startedItem(5_000)

    const result = await drainScout(config, { ingest: false, staleRunningMs: 1_000 })

    expect(result.processed).toHaveLength(1)
    expect(loadScoutItems(wikiDir)[0]?.status).toBe('done')
  })

  it('recovers a running item that has no start timestamp', async () => {
    const item = queueShare(wikiDir, { text: 'timestamp lost' }).added[0]
    if (!item) throw new Error('missing item')
    // Hand-written event log: a `running` share with no startedAt cannot prove it is live.
    const running = { ...item, status: 'running' as const, startedAt: undefined }
    fs.writeFileSync(
      path.join(wikiDir, 'scout/queue.jsonl'),
      `${JSON.stringify({ type: 'share', at: item.addedAt, item: running })}\n`,
    )

    const result = await drainScout(config, { ingest: false })

    expect(result.processed).toHaveLength(1)
  })
})

describe('requeue events', () => {
  it('undoAttempt gives the attempt back, a plain requeue keeps it', () => {
    const base = {
      id: 'scout_a',
      key: 'url:https://example.com',
      kind: 'url' as const,
      url: 'https://example.com',
      tags: [],
      source: 'test',
      addedAt: '2026-01-01T00:00:00.000Z',
      status: 'queued' as const,
      attempts: 0,
    }
    const started: ScoutEvent[] = [
      { type: 'share', at: base.addedAt, item: base },
      { type: 'start', at: '2026-01-01T00:00:01.000Z', id: base.id },
    ]
    const kept = reduceScoutEvents([...started, { type: 'requeue', at: '2026-01-01T00:00:02.000Z', id: base.id }])
    expect(kept[0]?.attempts).toBe(1)
    expect(kept[0]?.status).toBe('queued')

    const undone = reduceScoutEvents([
      ...started,
      { type: 'requeue', at: '2026-01-01T00:00:02.000Z', id: base.id, undoAttempt: true },
    ])
    expect(undone[0]?.attempts).toBe(0)
    expect(undone[0]?.startedAt).toBeUndefined()
  })
})
