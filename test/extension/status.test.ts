import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'

import type { ItemView } from '../../apps/extension/src/lib/client.js'
import { describeItem } from '../../apps/extension/src/lib/labels.js'
import {
  MAX_TRACKED,
  POLL_BASE_MS,
  POLL_MAX_MS,
  applyQueue,
  applyView,
  badgeFor,
  createPoller,
  inFlight,
  isTerminal,
  markSeen,
  nextPollDelay,
  trackShare,
  type TrackedItem,
} from '../../apps/extension/src/lib/status.js'

const now = new Date('2026-02-01T10:00:00Z')
const view = (id: string, extra: Partial<ItemView> = {}): ItemView => ({ id, status: 'queued', ...extra })
const ctx = { url: 'https://example.com/a', title: 'Example', now }

function tracked(...views: ItemView[]): TrackedItem[] {
  return trackShare([], views, ctx)
}

describe('trackShare', () => {
  it('records new items first, with the page title when the server has none', () => {
    const items = trackShare(tracked(view('a')), [view('b', { title: 'From server' })], ctx)
    expect(items.map((i) => [i.id, i.title])).toEqual([
      ['b', 'From server'],
      ['a', 'Example'],
    ])
    expect(items[0]).toMatchObject({ status: 'queued', seen: false, url: 'https://example.com/a' })
  })

  it('moves a duplicate to the front and makes it unseen again', () => {
    let items = tracked(view('a'), view('b'))
    items = markSeen(applyQueue(items, { items: [view('a', { status: 'done' })], missing: [] }))
    items = trackShare(items, [view('a', { status: 'done' })], ctx)
    expect(items.map((i) => i.id)).toEqual(['a', 'b'])
    expect(items[0]?.seen).toBe(false)
  })

  it('keeps at most MAX_TRACKED items', () => {
    let items: TrackedItem[] = []
    for (let i = 0; i < MAX_TRACKED + 5; i += 1) items = trackShare(items, [view(`i${i}`)], ctx)
    expect(items).toHaveLength(MAX_TRACKED)
    expect(items[0]?.id).toBe(`i${MAX_TRACKED + 4}`)
  })
})

describe('applyQueue', () => {
  it('follows queued -> running (with phase and message) -> done (with a link)', () => {
    let items = tracked(view('a'))
    items = applyQueue(items, { items: [view('a', { status: 'running', phase: 'transcribing', message: 'Fetching the transcript' })], missing: [] })
    expect(items[0]).toMatchObject({ status: 'running', phase: 'transcribing', message: 'Fetching the transcript' })
    items = applyQueue(items, { items: [view('a', { status: 'done', webUrl: 'http://localhost:1717/page/sources/a' })], missing: [] })
    expect(items[0]).toMatchObject({ status: 'done', webUrl: 'http://localhost:1717/page/sources/a' })
    expect(items[0]?.phase).toBeUndefined()
    expect(isTerminal(items[0]!.status)).toBe(true)
  })

  it('uses the failure reason as the message', () => {
    const items = applyQueue(tracked(view('a')), { items: [view('a', { status: 'failed', lastError: 'no transcript', message: 'ignored' })], missing: [] })
    expect(items[0]).toMatchObject({ status: 'failed', message: 'no transcript' })
  })

  it('marks ids the listener no longer knows as missing', () => {
    const items = applyQueue(tracked(view('a'), view('b')), { items: [view('b', { status: 'running' })], missing: ['a'] })
    expect(items.find((i) => i.id === 'a')).toMatchObject({ status: 'missing' })
    expect(items.find((i) => i.id === 'b')).toMatchObject({ status: 'running' })
  })

  it('leaves finished items alone and un-sees a change of state', () => {
    let items = tracked(view('a'), view('b'))
    items = applyQueue(items, { items: [view('a', { status: 'done' }), view('b', { status: 'running' })], missing: [] })
    items = markSeen(items)
    expect(items.find((i) => i.id === 'a')?.seen).toBe(true)
    const again = applyQueue(items, { items: [view('a', { status: 'queued' })], missing: [] })
    expect(again.find((i) => i.id === 'a')?.status).toBe('done')
  })

  it('applies a retry result to a failed item', () => {
    let items = applyQueue(tracked(view('a')), { items: [view('a', { status: 'failed', lastError: 'x' })], missing: [] })
    items = markSeen(items)
    items = applyView(items, view('a', { status: 'queued' }))
    expect(items[0]).toMatchObject({ status: 'queued', seen: false })
    expect(items[0]?.message).toBeUndefined()
  })
})

describe('badgeFor', () => {
  it('shows the in-flight count', () => {
    const items = tracked(view('a'), view('b', { status: 'running' }))
    expect(badgeFor(items)).toMatchObject({ text: '2', kind: 'working' })
  })

  it('shows a check when something finished and was not looked at, then clears', () => {
    let items = applyQueue(tracked(view('a')), { items: [view('a', { status: 'done' })], missing: [] })
    expect(badgeFor(items)).toMatchObject({ text: '✓', kind: 'done' })
    items = markSeen(items)
    expect(badgeFor(items)).toMatchObject({ text: '', kind: 'none' })
  })

  it('shows ! for a failure, and failures win over successes', () => {
    const items = applyQueue(tracked(view('a'), view('b')), {
      items: [view('a', { status: 'done' }), view('b', { status: 'failed', lastError: 'x' })],
      missing: [],
    })
    expect(badgeFor(items)).toMatchObject({ text: '!', kind: 'attention' })
  })

  it('shows ! for an error from a save that had no popup', () => {
    expect(badgeFor([], 'Axiom is not running')).toMatchObject({ text: '!', title: expect.stringContaining('not running') })
  })

  it('caps the count at 99', () => {
    const items = Array.from({ length: 120 }, (_, i) => ({ ...tracked(view(`i${i}`))[0]! }))
    expect(badgeFor(items).text).toBe('99')
  })
})

describe('nextPollDelay', () => {
  it('does not poll when nothing is in flight', () => {
    expect(nextPollDelay({ inFlight: 0, consecutiveFailures: 0 })).toBeNull()
    expect(nextPollDelay({ inFlight: 0, consecutiveFailures: 5 })).toBeNull()
  })

  it('polls every 2 seconds while the listener answers', () => {
    expect(nextPollDelay({ inFlight: 3, consecutiveFailures: 0 })).toBe(POLL_BASE_MS)
  })

  it('backs off exponentially while the listener is down, up to 30 seconds', () => {
    const delays = [1, 2, 3, 4, 5, 10].map((n) => nextPollDelay({ inFlight: 1, consecutiveFailures: n }))
    expect(delays).toEqual([4000, 8000, 16_000, POLL_MAX_MS, POLL_MAX_MS, POLL_MAX_MS])
  })
})

describe('createPoller', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('polls while items are in flight, stops by itself when they settle, and does not stack timers', async () => {
    let remaining = 2
    const tick = vi.fn(async () => remaining)
    const poller = createPoller({ tick })

    poller.kick()
    poller.kick()
    await vi.advanceTimersByTimeAsync(0)
    expect(tick).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(POLL_BASE_MS)
    expect(tick).toHaveBeenCalledTimes(2)

    remaining = 0
    await vi.advanceTimersByTimeAsync(POLL_BASE_MS)
    expect(tick).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(tick).toHaveBeenCalledTimes(3)
  })

  it('backs off while ticks fail and recovers when they succeed', async () => {
    let down = true
    const delays: Array<number | null> = []
    const tick = vi.fn(async () => {
      if (down) throw new Error('offline')
      return 1
    })
    const poller = createPoller({ tick, onDelay: (ms) => delays.push(ms) })

    poller.kick()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(4000)
    await vi.advanceTimersByTimeAsync(8000)
    expect(delays).toEqual([4000, 8000, 16_000])
    expect(poller.failures).toBe(3)

    down = false
    await vi.advanceTimersByTimeAsync(16_000)
    expect(poller.failures).toBe(0)
    expect(delays.at(-1)).toBe(POLL_BASE_MS)
    poller.stop()
  })

  it('kick(true) polls immediately even when a poll is scheduled', async () => {
    const tick = vi.fn(async () => 1)
    const poller = createPoller({ tick })
    poller.kick()
    await vi.advanceTimersByTimeAsync(0)
    expect(tick).toHaveBeenCalledTimes(1)
    poller.kick(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(tick).toHaveBeenCalledTimes(2)
    poller.stop()
  })

  it('stop() cancels the next poll', async () => {
    const tick = vi.fn(async () => 1)
    const poller = createPoller({ tick })
    poller.kick()
    await vi.advanceTimersByTimeAsync(0)
    poller.stop()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(tick).toHaveBeenCalledTimes(1)
  })
})

describe('describeItem', () => {
  it('words each state and offers Retry only where it makes sense', () => {
    const base = tracked(view('a'))[0]!
    expect(describeItem(base)).toMatchObject({ label: 'Saved', canRetry: false })
    expect(describeItem({ ...base, status: 'running', phase: 'compiling' })).toMatchObject({ label: 'Processing', detail: 'Writing wiki pages' })
    expect(describeItem({ ...base, status: 'running', phase: 'transcribing', message: 'Fetching the transcript' }).detail).toBe('Fetching the transcript')
    expect(describeItem({ ...base, status: 'done', webUrl: 'http://localhost:1717/page/x' })).toMatchObject({ label: 'Ready', openUrl: 'http://localhost:1717/page/x' })
    expect(describeItem({ ...base, status: 'failed', message: 'boom' })).toMatchObject({ label: 'Failed', detail: 'boom', canRetry: true })
    expect(describeItem({ ...base, status: 'skipped' })).toMatchObject({ canRetry: true })
    expect(describeItem({ ...base, status: 'missing' })).toMatchObject({ canRetry: false })
  })

  it('never offers an unsafe link', () => {
    const base = tracked(view('a'))[0]!
    expect(describeItem({ ...base, status: 'done', webUrl: 'javascript:alert(1)' }).openUrl).toBeNull()
  })

  it('lists only non-terminal items as in flight', () => {
    const items = applyQueue(tracked(view('a'), view('b')), { items: [view('a', { status: 'done' })], missing: [] })
    expect(inFlight(items).map((i) => i.id)).toEqual(['b'])
  })
})
