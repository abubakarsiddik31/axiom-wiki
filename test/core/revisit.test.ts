import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import matter from 'gray-matter'

import {
  REVISIT_LADDER,
  addDays,
  applyRevisitOp,
  autoEnrollSources,
  captureRevisitStates,
  daysBetween,
  enrollPage,
  enrollState,
  extractMyNotes,
  formatRevisitPlan,
  isValidDate,
  localDate,
  nextInterval,
  parseRevisit,
  pauseState,
  planRevisit,
  rateState,
  readRevisitState,
  renderRevisitDigest,
  resolveRevisitConfig,
  resolveRevisitPageId,
  restoreRevisitStates,
  resumeState,
  runRevisit,
  setRevisitInRaw,
  snoozeState,
  type RevisitState,
} from '../../src/core/revisit.js'
import { acquireLock, releaseLock } from '../../src/core/lock.js'
import { parseLogEntries, getIngestedFromLog } from '../../src/core/sources.js'
import { buildWikiSnapshot } from '../../src/core/snapshot.js'
import { PageOpError } from '../../src/core/page-ops.js'
import type { AxiomConfig } from '../../src/config/index.js'

const TODAY = '2026-12-06'

function writeRaw(wikiDir: string, id: string, raw: string): string {
  const abs = path.join(wikiDir, 'wiki/pages', `${id}.md`)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, raw, 'utf-8')
  return abs
}

function writePage(
  wikiDir: string,
  id: string,
  data: Record<string, unknown>,
  body = 'Body text.',
): string {
  return writeRaw(wikiDir, id, matter.stringify(`${body}\n`, data))
}

function readPageRaw(wikiDir: string, id: string): string {
  return fs.readFileSync(path.join(wikiDir, 'wiki/pages', `${id}.md`), 'utf-8')
}

function state(next: string, extra: Partial<RevisitState> = {}): RevisitState {
  return { next, interval: 3, count: 1, ...extra }
}

describe('dates', () => {
  it('uses the local calendar date, not UTC', () => {
    // 23:30 local on the 6th is already the 7th in UTC for any zone west of it.
    expect(localDate(new Date(2026, 11, 6, 23, 30))).toBe('2026-12-06')
    expect(localDate(new Date(2026, 11, 6, 0, 5))).toBe('2026-12-06')
  })

  it('adds days across months, years and leap days', () => {
    expect(addDays('2026-12-30', 3)).toBe('2027-01-02')
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29')
    expect(addDays('2027-02-28', 1)).toBe('2027-03-01')
    expect(addDays('2026-12-06', -6)).toBe('2026-11-30')
  })

  it('counts days between dates', () => {
    expect(daysBetween('2026-12-06', '2026-12-09')).toBe(3)
    expect(daysBetween('2026-12-06', '2026-12-01')).toBe(-5)
  })

  it('validates calendar dates', () => {
    expect(isValidDate('2026-02-29')).toBe(false)
    expect(isValidDate('2026-13-01')).toBe(false)
    expect(isValidDate('2026-12-6')).toBe(false)
    expect(isValidDate('2028-02-29')).toBe(true)
  })
})

describe('nextInterval', () => {
  it('walks the ladder with good', () => {
    const seen: number[] = [1]
    for (let i = 0; i < REVISIT_LADDER.length; i += 1) {
      seen.push(nextInterval(seen[seen.length - 1] as number, 'good'))
    }
    expect(seen).toEqual([1, 3, 7, 14, 30, 60, 120, 240, 240])
  })

  it('skips a rung with easy and stops at the ceiling', () => {
    expect(nextInterval(1, 'easy')).toBe(7)
    expect(nextInterval(30, 'easy')).toBe(120)
    expect(nextInterval(120, 'easy')).toBe(240)
    expect(nextInterval(240, 'easy')).toBe(240)
  })

  it('resets to the first rung with again', () => {
    expect(nextInterval(120, 'again')).toBe(1)
    expect(nextInterval(1, 'again')).toBe(1)
  })

  it('treats an off-ladder interval as the rung below it', () => {
    expect(nextInterval(5, 'good')).toBe(7)
    expect(nextInterval(5, 'easy')).toBe(14)
    expect(nextInterval(400, 'good')).toBe(240)
  })

  it('survives nonsense input', () => {
    expect(nextInterval(Number.NaN, 'good')).toBe(3)
    expect(nextInterval(-4, 'good')).toBe(3)
    expect(nextInterval(Number.POSITIVE_INFINITY, 'good')).toBe(3)
  })
})

describe('state transitions', () => {
  it('enrolls for tomorrow by default and clamps custom days', () => {
    expect(enrollState(TODAY)).toEqual({ next: '2026-12-07', interval: 1, count: 0 })
    expect(enrollState(TODAY, 5)).toEqual({ next: '2026-12-11', interval: 5, count: 0 })
    expect(enrollState(TODAY, 0).interval).toBe(1)
    expect(enrollState(TODAY, 999_999).interval).toBe(3650)
    expect(enrollState(TODAY, Number.NaN).interval).toBe(1)
  })

  it('rates from today, not from the old due date', () => {
    const overdue = state('2026-11-01', { interval: 7 })
    expect(rateState(overdue, 'good', TODAY)).toEqual({
      next: addDays(TODAY, 14),
      interval: 14,
      count: 2,
      last: TODAY,
    })
    expect(rateState(overdue, 'again', TODAY)).toMatchObject({ interval: 1, next: '2026-12-07', count: 2 })
    expect(rateState(overdue, 'easy', TODAY)).toMatchObject({ interval: 30 })
  })

  it('un-pauses a page that is rated', () => {
    const rated = rateState(state('2026-12-01', { paused: true }), 'good', TODAY)
    expect(rated.paused).toBeUndefined()
  })

  it('snoozes without touching interval or count and clamps the days', () => {
    const snoozed = snoozeState(state('2026-12-06', { interval: 14, count: 4 }), 5, TODAY)
    expect(snoozed).toMatchObject({ next: '2026-12-11', interval: 14, count: 4 })
    expect(snoozeState(state(TODAY), 0, TODAY).next).toBe('2026-12-07')
    expect(snoozeState(state(TODAY), 100_000, TODAY).next).toBe(addDays(TODAY, 365))
  })

  it('pauses and resumes, never resuming into the past', () => {
    const paused = pauseState(state('2026-10-01'))
    expect(paused.paused).toBe(true)
    expect(resumeState(paused, TODAY)).toEqual(state(TODAY))
    expect(resumeState(pauseState(state('2027-01-01')), TODAY).next).toBe('2027-01-01')
  })
})

describe('parseRevisit', () => {
  it('reads a well-formed block', () => {
    expect(parseRevisit({ next: '2026-12-07', interval: 3, count: 2, last: '2026-12-04', paused: true })).toEqual({
      next: '2026-12-07',
      interval: 3,
      count: 2,
      last: '2026-12-04',
      paused: true,
    })
  })

  it('accepts the Date YAML produces for an unquoted date', () => {
    const parsed = matter('---\nrevisit:\n  next: 2026-12-07\n  interval: 3\n---\nx').data['revisit']
    expect(parseRevisit(parsed)?.next).toBe('2026-12-07')
  })

  it('ignores anything that is not an object with a real next date', () => {
    for (const bad of [null, undefined, 'tomorrow', 5, [], { interval: 3 }, { next: 'soon' }, { next: '2026-02-30' }, { next: 20261207 }, { next: {} }]) {
      expect(parseRevisit(bad)).toBeNull()
    }
  })

  it('falls back to defaults for bad optional fields', () => {
    expect(parseRevisit({ next: '2026-12-07', interval: 'weekly', count: -3, last: 'never', paused: 'yes' })).toEqual({
      next: '2026-12-07',
      interval: 1,
      count: 0,
    })
    expect(parseRevisit({ next: '2026-12-07', interval: 99999, count: 2.9 })).toMatchObject({ interval: 3650, count: 2 })
    expect(parseRevisit({ next: '2026-12-07', interval: Number.NaN })).toMatchObject({ interval: 1 })
  })

  it('returns null instead of throwing on broken YAML', () => {
    expect(readRevisitState('---\nrevisit: [unclosed\n---\nbody')).toBeNull()
    expect(readRevisitState('no frontmatter at all')).toBeNull()
  })
})

describe('setRevisitInRaw', () => {
  const page = [
    '---',
    'title: "Quoted: title"',
    "summary: 'single quotes'",
    '# a comment that must survive',
    'tags: [alpha, beta]',
    'category: sources',
    'sources: [talk.md]',
    'updatedAt: "2026-12-01"',
    '---',
    '',
    '# Heading',
    '',
    'Body.',
    '',
  ].join('\n')

  it('appends a block and leaves every other byte alone', () => {
    const next = setRevisitInRaw(page, state('2026-12-07')) as string
    const lines = next.split('\n')
    const original = page.split('\n')
    // Everything before the closing fence is unchanged, the block sits at the end.
    expect(lines.slice(0, 8)).toEqual(original.slice(0, 8))
    expect(next.endsWith(['---', '', '# Heading', '', 'Body.', ''].join('\n'))).toBe(true)
    expect(next).toContain('revisit:\n  next: "2026-12-07"\n  interval: 3\n  count: 1\n---')
    expect(matter(next).data['revisit']).toEqual({ next: '2026-12-07', interval: 3, count: 1 })
  })

  it('replaces an existing block in place, whatever its YAML style', () => {
    const block = '---\ntitle: T\nrevisit: { next: 2026-01-01, interval: 1, count: 9 }\nafter: kept\n---\nBody\n'
    const replaced = setRevisitInRaw(block, state('2026-12-07', { last: TODAY })) as string
    expect(replaced).toBe(
      '---\ntitle: T\nrevisit:\n  next: "2026-12-07"\n  interval: 3\n  count: 1\n  last: "2026-12-06"\nafter: kept\n---\nBody\n',
    )
    const multi = '---\ntitle: T\nrevisit:\n  next: "2026-01-01"\n  interval: 1\n  count: 2\n\nafter: kept\n---\nBody\n'
    expect(setRevisitInRaw(multi, state('2026-12-07')) as string).toBe(
      '---\ntitle: T\nrevisit:\n  next: "2026-12-07"\n  interval: 3\n  count: 1\n\nafter: kept\n---\nBody\n',
    )
  })

  it('removes the block when state is null', () => {
    const withBlock = setRevisitInRaw(page, state('2026-12-07')) as string
    expect(setRevisitInRaw(withBlock, null)).toBe(page)
  })

  it('keeps CRLF line endings', () => {
    const crlf = '---\r\ntitle: T\r\n---\r\nBody\r\n'
    const next = setRevisitInRaw(crlf, state('2026-12-07')) as string
    expect(next).toBe('---\r\ntitle: T\r\nrevisit:\r\n  next: "2026-12-07"\r\n  interval: 3\r\n  count: 1\r\n---\r\nBody\r\n')
  })

  it('adds frontmatter to a page that has none, and refuses a broken fence', () => {
    expect(setRevisitInRaw('Just text\n', state('2026-12-07'))).toBe(
      '---\nrevisit:\n  next: "2026-12-07"\n  interval: 3\n  count: 1\n---\nJust text\n',
    )
    expect(setRevisitInRaw('---\ntitle: never closed\nBody', state('2026-12-07'))).toBeNull()
  })
})

describe('operations on a wiki', () => {
  let wikiDir: string

  beforeEach(() => {
    wikiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-revisit-'))
    fs.mkdirSync(path.join(wikiDir, 'wiki/pages'), { recursive: true })
    fs.writeFileSync(path.join(wikiDir, 'wiki/log.md'), '# Log\n')
  })

  afterEach(() => {
    fs.rmSync(wikiDir, { recursive: true, force: true })
  })

  const fm = { title: 'Video: "Deep" talk', summary: 'About depth.', tags: ['video', 'ml'], category: 'sources', sources: ['talk.md'], updatedAt: '2026-12-01' }

  it('round-trips enroll, rate, snooze, pause and resume without touching other frontmatter or the body', () => {
    writePage(wikiDir, 'sources/talk', fm, '# Talk\n\nBody with [[concepts/x]].')
    const original = readPageRaw(wikiDir, 'sources/talk')
    const otherData = { ...matter(original).data }

    const enrolled = enrollPage(wikiDir, 'sources/talk', { today: TODAY })
    expect(enrolled).toMatchObject({ changed: true, state: { next: '2026-12-07', interval: 1, count: 0 } })

    const rated = applyRevisitOp(wikiDir, { type: 'rate', id: 'sources/talk', rating: 'good' }, '2026-12-07')
    expect(rated.state).toEqual({ next: '2026-12-10', interval: 3, count: 1, last: '2026-12-07' })

    const snoozed = applyRevisitOp(wikiDir, { type: 'snooze', id: 'sources/talk', days: 2 }, '2026-12-08')
    expect(snoozed.state).toMatchObject({ next: '2026-12-10', interval: 3, count: 1 })

    const paused = applyRevisitOp(wikiDir, { type: 'pause', id: 'sources/talk' }, '2026-12-08')
    expect(paused.state?.paused).toBe(true)

    const resumed = applyRevisitOp(wikiDir, { type: 'resume', id: 'sources/talk' }, '2026-12-20')
    expect(resumed.state).toMatchObject({ next: '2026-12-20', count: 1 })
    expect(resumed.state?.paused).toBeUndefined()

    const gone = applyRevisitOp(wikiDir, { type: 'unenroll', id: 'sources/talk' }, TODAY)
    expect(gone).toMatchObject({ changed: true, state: null })
    expect(readPageRaw(wikiDir, 'sources/talk')).toBe(original)

    const after = matter(readPageRaw(wikiDir, 'sources/talk'))
    expect(after.data).toEqual(otherData)
  })

  it('keeps other keys in order and the body identical while scheduled', () => {
    writePage(wikiDir, 'sources/talk', fm, '# Talk\n\nBody.')
    const before = matter(readPageRaw(wikiDir, 'sources/talk'))
    enrollPage(wikiDir, 'sources/talk', { today: TODAY })
    const after = matter(readPageRaw(wikiDir, 'sources/talk'))
    expect(Object.keys(after.data)).toEqual([...Object.keys(before.data), 'revisit'])
    expect(after.content).toBe(before.content)
    expect(after.data['updatedAt']).toBe('2026-12-01')
  })

  it('does not rewrite the file for a no-op', () => {
    writePage(wikiDir, 'sources/talk', fm)
    enrollPage(wikiDir, 'sources/talk', { today: TODAY })
    const once = readPageRaw(wikiDir, 'sources/talk')
    expect(enrollPage(wikiDir, 'sources/talk', { today: '2027-01-01' })).toMatchObject({ changed: false })
    expect(applyRevisitOp(wikiDir, { type: 'resume', id: 'sources/talk' }).changed).toBe(false)
    writePage(wikiDir, 'sources/other', fm)
    expect(applyRevisitOp(wikiDir, { type: 'unenroll', id: 'sources/other' }, TODAY).changed).toBe(false)
    expect(readPageRaw(wikiDir, 'sources/talk')).toBe(once)
  })

  it('rejects bad ids, missing pages, and pages that are not scheduled', () => {
    writePage(wikiDir, 'sources/talk', fm)
    expect(() => applyRevisitOp(wikiDir, { type: 'enroll', id: '../../etc/passwd' })).toThrow(PageOpError)
    expect(() => applyRevisitOp(wikiDir, { type: 'enroll', id: 'sources/missing' })).toThrow(/No wiki page/)
    expect(() => applyRevisitOp(wikiDir, { type: 'rate', id: 'sources/talk', rating: 'good' })).toThrow(/not scheduled/)
    expect(() => applyRevisitOp(wikiDir, { type: 'snooze', id: 'sources/talk', days: 3 })).toThrow(/not scheduled/)
    expect(() => applyRevisitOp(wikiDir, { type: 'pause', id: 'sources/talk' })).toThrow(/not scheduled/)
    enrollPage(wikiDir, 'sources/talk', { today: TODAY })
    expect(() => applyRevisitOp(wikiDir, { type: 'rate', id: 'sources/talk', rating: 'great' as never })).toThrow(PageOpError)
    expect(() => applyRevisitOp(wikiDir, { type: 'snooze', id: 'sources/talk', days: 0 })).toThrow(PageOpError)
    expect(() => applyRevisitOp(wikiDir, { type: 'snooze', id: 'sources/talk', days: Number.NaN })).toThrow(PageOpError)
  })

  it('leaves a page with malformed frontmatter alone', () => {
    const broken = '---\ntitle: never closed\nBody\n'
    writeRaw(wikiDir, 'sources/broken', broken)
    expect(() => enrollPage(wikiDir, 'sources/broken', { today: TODAY })).toThrow(/malformed/)
    expect(readPageRaw(wikiDir, 'sources/broken')).toBe(broken)
  })

  it('overwrites an unreadable revisit block when enrolling', () => {
    writeRaw(wikiDir, 'sources/odd', '---\ntitle: Odd\nrevisit: nonsense\n---\nBody\n')
    const result = enrollPage(wikiDir, 'sources/odd', { today: TODAY })
    expect(result.changed).toBe(true)
    expect(readRevisitState(readPageRaw(wikiDir, 'sources/odd'))).toMatchObject({ next: '2026-12-07' })
    expect(matter(readPageRaw(wikiDir, 'sources/odd')).data['title']).toBe('Odd')
  })

  it('resolves page arguments', () => {
    writePage(wikiDir, 'sources/talk', fm)
    writePage(wikiDir, 'concepts/talk', fm)
    writePage(wikiDir, 'concepts/unique-thing', fm)
    expect(resolveRevisitPageId(wikiDir, 'wiki/pages/sources/talk.md')).toEqual({ id: 'sources/talk' })
    expect(resolveRevisitPageId(wikiDir, 'unique-thing')).toEqual({ id: 'concepts/unique-thing' })
    expect(resolveRevisitPageId(wikiDir, 'talk')).toMatchObject({ error: expect.stringContaining('more than one') })
    expect(resolveRevisitPageId(wikiDir, 'nope')).toMatchObject({ error: expect.stringContaining('No page') })
    expect(resolveRevisitPageId(wikiDir, '../x')).toMatchObject({ error: expect.stringContaining('not a page') })
  })
})

describe('planRevisit', () => {
  let wikiDir: string

  beforeEach(() => {
    wikiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-revisit-plan-'))
    fs.mkdirSync(path.join(wikiDir, 'raw'), { recursive: true })
  })

  afterEach(() => {
    fs.rmSync(wikiDir, { recursive: true, force: true })
  })

  function scheduled(id: string, revisit: Record<string, unknown>, extra: Record<string, unknown> = {}, body = 'Body.') {
    writePage(wikiDir, id, { title: id.split('/')[1], summary: `About ${id}.`, tags: ['t'], category: id.split('/')[0], ...extra, revisit }, body)
  }

  it('orders by most overdue, then fewest reviews, then id', () => {
    scheduled('sources/c', { next: '2026-12-01', interval: 3, count: 2 })
    scheduled('sources/a', { next: '2026-12-01', interval: 3, count: 2 })
    scheduled('sources/fresh', { next: '2026-12-01', interval: 1, count: 0 })
    scheduled('sources/older', { next: '2026-11-20', interval: 7, count: 5 })
    scheduled('sources/today', { next: TODAY, interval: 1, count: 0 })

    const plan = planRevisit(wikiDir, TODAY)
    expect(plan.due.map((item) => item.id)).toEqual([
      'sources/older',
      'sources/fresh',
      'sources/a',
      'sources/c',
      'sources/today',
    ])
    expect(plan.due.map((item) => item.status)).toEqual(['overdue', 'overdue', 'overdue', 'overdue', 'today'])
    expect(plan.due[0]).toMatchObject({ daysOverdue: 16, daysUntil: 0 })
    expect(plan).toMatchObject({ dueCount: 5, overdueCount: 4, dueTodayCount: 1, scheduled: 5, hidden: 0 })
  })

  it('splits due, upcoming and paused and orders upcoming by date', () => {
    scheduled('sources/due', { next: TODAY, interval: 1, count: 0 })
    scheduled('sources/later', { next: '2026-12-20', interval: 14, count: 2 })
    scheduled('sources/soon', { next: '2026-12-08', interval: 3, count: 1 })
    scheduled('sources/asleep', { next: '2026-12-01', interval: 3, count: 1, paused: true })
    writePage(wikiDir, 'sources/plain', { title: 'Plain' })

    const plan = planRevisit(wikiDir, TODAY)
    expect(plan.due.map((item) => item.id)).toEqual(['sources/due'])
    expect(plan.upcoming.map((item) => item.id)).toEqual(['sources/soon', 'sources/later'])
    expect(plan.upcoming[0]).toMatchObject({ daysUntil: 2, status: 'upcoming' })
    expect(plan.paused.map((item) => item.id)).toEqual(['sources/asleep'])
    expect(plan).toMatchObject({ dueCount: 1, upcomingCount: 2, pausedCount: 1, scheduled: 4 })
  })

  it('caps the queue but reports the true counts', () => {
    for (let i = 0; i < 6; i += 1) scheduled(`sources/p${i}`, { next: '2026-12-01', interval: 1, count: i })
    const plan = planRevisit(wikiDir, TODAY, { limit: 4 })
    expect(plan.due).toHaveLength(4)
    expect(plan).toMatchObject({ dueCount: 6, hidden: 2, dailyLimit: 4 })
    expect(plan.due.map((item) => item.count)).toEqual([0, 1, 2, 3])
  })

  it('is stable: the same wiki gives the same plan', () => {
    for (let i = 0; i < 5; i += 1) scheduled(`sources/x${i}`, { next: '2026-12-01', interval: 1, count: 0 })
    expect(planRevisit(wikiDir, TODAY)).toEqual(planRevisit(wikiDir, TODAY))
  })

  it('skips pages with malformed schedules without failing', () => {
    scheduled('sources/good', { next: '2026-12-01', interval: 1, count: 0 })
    writeRaw(wikiDir, 'sources/bad-date', '---\ntitle: Bad\nrevisit:\n  next: whenever\n---\nBody\n')
    writeRaw(wikiDir, 'sources/bad-yaml', '---\ntitle: Bad\nrevisit: [unclosed\n---\nBody\n')
    writeRaw(wikiDir, 'sources/scalar', '---\ntitle: Bad\nrevisit: 7\n---\nBody\n')
    const plan = planRevisit(wikiDir, TODAY)
    expect(plan.due.map((item) => item.id)).toEqual(['sources/good'])
    expect(plan.scheduled).toBe(1)
  })

  it('rejects a date that is not a date', () => {
    expect(() => planRevisit(wikiDir, '12/06/2026')).toThrow(RangeError)
  })

  it('attaches the reader’s notes and the original link', () => {
    fs.writeFileSync(
      path.join(wikiDir, 'raw/talk.md'),
      '---\nsource_url: https://www.youtube.com/watch?v=dQw4w9WgXcQ\ntitle: "x"\n---\n' + 'x'.repeat(20_000),
    )
    scheduled(
      'sources/talk',
      { next: '2026-12-01', interval: 1, count: 0 },
      { sources: ['talk.md'] },
      '# Talk\n\nText.\n\n<!-- scout:notes -->\n\n## My notes\n\n- [12:34](https://youtu.be/dQw4w9WgXcQ?t=754) — the key idea\n- also this\n\n<!-- /scout:notes -->\n',
    )
    const plan = planRevisit(wikiDir, TODAY, { rawDir: path.join(wikiDir, 'raw') })
    const item = plan.due[0]
    expect(item?.sources).toEqual(['talk.md'])
    expect(item?.notes).toBe('- [12:34](https://youtu.be/dQw4w9WgXcQ?t=754) — the key idea\n- also this')
    expect(item?.source).toEqual({
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      kind: 'youtube',
      jumpUrl: 'https://youtu.be/dQw4w9WgXcQ?t=754',
      jumpLabel: '12:34',
    })
  })

  it('only offers a jump link for the same video, and only http(s) sources', () => {
    fs.writeFileSync(path.join(wikiDir, 'raw/a.md'), '---\nsource_url: https://example.com/post\n---\nx')
    fs.writeFileSync(path.join(wikiDir, 'raw/b.md'), '---\nsource_url: javascript:alert(1)\n---\nx')
    scheduled('sources/web', { next: '2026-12-01', interval: 1, count: 0 }, { sources: ['a.md'] },
      '## My notes\n\n- [1:00](https://youtu.be/dQw4w9WgXcQ?t=60)\n')
    scheduled('sources/evil', { next: '2026-12-01', interval: 1, count: 1 }, { sources: ['b.md', '../etc/passwd'] })
    const plan = planRevisit(wikiDir, TODAY, { rawDir: path.join(wikiDir, 'raw') })
    const byId = Object.fromEntries(plan.due.map((item) => [item.id, item]))
    expect(byId['sources/web']?.source).toEqual({ url: 'https://example.com/post', kind: 'web' })
    expect(byId['sources/evil']?.source).toBeUndefined()
  })

  it('extracts a hand-written My notes section', () => {
    expect(extractMyNotes('# T\n\n## My notes\n\nI liked the part about X.\n\n## Related\n\n- y')).toBe('I liked the part about X.')
    expect(extractMyNotes('# T\n\nNo notes here.')).toBeUndefined()
    expect(extractMyNotes('## My notes\n\n\n')).toBeUndefined()
    expect(extractMyNotes(`## My notes\n\n${'line\n'.repeat(1000)}`)?.length).toBeLessThanOrEqual(2001)
  })

  it('formats a readable listing, including the empty states', () => {
    expect(formatRevisitPlan(planRevisit(wikiDir, TODAY))).toContain('Nothing is scheduled for revisit yet.')
    scheduled('sources/later', { next: '2026-12-20', interval: 14, count: 2 })
    expect(formatRevisitPlan(planRevisit(wikiDir, TODAY))).toContain('Nothing to revisit today.')
    scheduled('sources/due', { next: '2026-12-04', interval: 3, count: 0 })
    const text = formatRevisitPlan(planRevisit(wikiDir, TODAY))
    expect(text).toContain('1 due (1 overdue)')
    expect(text).toContain('sources/due')
    expect(text).toContain('2 days overdue')
  })

  describe('digest', () => {
    function fill(count: number) {
      for (let i = 0; i < count; i += 1) {
        scheduled(
          `sources/item-${String(i).padStart(2, '0')}`,
          { next: i % 2 === 0 ? '2026-12-01' : TODAY, interval: 1, count: i },
          {},
          `## My notes\n\n${'a long note '.repeat(60)}`,
        )
      }
    }

    it('renders an empty digest', () => {
      expect(renderRevisitDigest(planRevisit(wikiDir, TODAY))).toBe('# Revisit · 2026-12-06\n\nNothing to revisit today.\n')
      expect(JSON.parse(renderRevisitDigest(planRevisit(wikiDir, TODAY), { format: 'json' }))).toMatchObject({
        date: TODAY,
        dueCount: 0,
        items: [],
      })
    })

    it('groups markdown by overdue and due today', () => {
      scheduled('sources/old', { next: '2026-12-03', interval: 3, count: 2 }, {}, '## My notes\n\nremember this')
      scheduled('sources/now', { next: TODAY, interval: 1, count: 0 })
      const md = renderRevisitDigest(planRevisit(wikiDir, TODAY))
      expect(md).toContain('2 pages to revisit (1 overdue).')
      expect(md.indexOf('## Overdue')).toBeGreaterThan(-1)
      expect(md.indexOf('## Overdue')).toBeLessThan(md.indexOf('## Due today'))
      expect(md).toContain('**old** (sources/old) · 3 days overdue · reviewed 2×')
      expect(md).toContain('My notes: remember this')
      expect(md).toContain('**now** (sources/now) · due today · not reviewed yet')
    })

    it('caps items and says how many were left out', () => {
      fill(12)
      const plan = planRevisit(wikiDir, TODAY, { limit: 50 })
      const md = renderRevisitDigest(plan, { maxItems: 3, maxChars: 100_000 })
      expect(md.match(/^- \*\*/gm)).toHaveLength(3)
      expect(md).toContain('9 more waiting')
      const json = JSON.parse(renderRevisitDigest(plan, { format: 'json', maxItems: 3 }))
      expect(json).toMatchObject({ dueCount: 12, shown: 3, hidden: 9 })
      expect(json.items).toHaveLength(3)
    })

    it('caps size and always keeps the first item', () => {
      fill(12)
      const plan = planRevisit(wikiDir, TODAY, { limit: 50 })
      const md = renderRevisitDigest(plan, { maxItems: 50, maxChars: 1200 })
      expect(md.length).toBeLessThan(1700)
      expect(md.match(/^- \*\*/gm)!.length).toBeGreaterThan(0)
      expect(md.match(/^- \*\*/gm)!.length).toBeLessThan(12)
      const tiny = renderRevisitDigest(plan, { maxChars: 1 })
      expect(tiny.match(/^- \*\*/gm)).toHaveLength(1)
      const json = JSON.parse(renderRevisitDigest(plan, { format: 'json', maxItems: 50, maxChars: 1500 }))
      expect(json.items.length).toBeGreaterThan(0)
      expect(json.items.length).toBeLessThan(12)
      expect(json.hidden).toBe(12 - json.items.length)
      expect(json.items[0].notes.length).toBeLessThanOrEqual(240)
    })
  })
})

describe('running an operation', () => {
  let wikiDir: string
  let config: AxiomConfig

  beforeEach(() => {
    wikiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-revisit-run-'))
    fs.mkdirSync(path.join(wikiDir, 'wiki/pages'), { recursive: true })
    fs.writeFileSync(path.join(wikiDir, 'wiki/log.md'), '# Log\n')
    config = { wikiDir, rawDir: path.join(wikiDir, 'raw') } as unknown as AxiomConfig
    writePage(wikiDir, 'sources/talk', { title: 'Talk', summary: 's', tags: [], category: 'sources', sources: ['talk.md'] })
  })

  afterEach(() => {
    fs.rmSync(wikiDir, { recursive: true, force: true })
  })

  it('logs the change as a revisit line that is not mistaken for a source', async () => {
    const enrolled = await runRevisit(config, { type: 'enroll', id: 'sources/talk' }, { today: TODAY })
    expect(enrolled).toMatchObject({ status: 'ok', changed: true })
    await runRevisit(config, { type: 'rate', id: 'sources/talk', rating: 'good' }, { today: '2026-12-07' })

    const log = fs.readFileSync(path.join(wikiDir, 'wiki/log.md'), 'utf-8')
    expect(log).toMatch(/^## \[\d{4}-\d{2}-\d{2}\] revisit \| enroll sources\/talk$/m)
    expect(log).toMatch(/^## \[\d{4}-\d{2}-\d{2}\] revisit \| rate good sources\/talk$/m)
    expect(parseLogEntries(log)).toEqual([])
    expect(getIngestedFromLog(path.join(wikiDir, 'wiki/log.md')).size).toBe(0)
  })

  it('does not log or commit a no-op', async () => {
    await runRevisit(config, { type: 'enroll', id: 'sources/talk' }, { today: TODAY })
    const before = fs.readFileSync(path.join(wikiDir, 'wiki/log.md'), 'utf-8')
    const again = await runRevisit(config, { type: 'enroll', id: 'sources/talk' }, { today: TODAY })
    expect(again).toMatchObject({ status: 'ok', changed: false, committed: false })
    expect(fs.readFileSync(path.join(wikiDir, 'wiki/log.md'), 'utf-8')).toBe(before)
  })

  it('refuses while another operation holds the compilation lock, and writes nothing', async () => {
    const original = readPageRaw(wikiDir, 'sources/talk')
    expect(acquireLock(wikiDir)).toBe(true)
    try {
      const result = await runRevisit(config, { type: 'enroll', id: 'sources/talk' }, { today: TODAY })
      expect(result).toMatchObject({ status: 'busy', pid: process.pid })
    } finally {
      releaseLock(wikiDir)
    }
    expect(readPageRaw(wikiDir, 'sources/talk')).toBe(original)
    expect(fs.readFileSync(path.join(wikiDir, 'wiki/log.md'), 'utf-8')).toBe('# Log\n')
    // The lock is free again afterwards.
    expect(await runRevisit(config, { type: 'enroll', id: 'sources/talk' }, { today: TODAY })).toMatchObject({ status: 'ok' })
  })

  it('releases the lock when the operation throws', async () => {
    await expect(runRevisit(config, { type: 'rate', id: 'sources/talk', rating: 'good' }, { today: TODAY })).rejects.toThrow(/not scheduled/)
    expect(await runRevisit(config, { type: 'enroll', id: 'sources/talk' }, { today: TODAY })).toMatchObject({ status: 'ok' })
  })

  it('calls onWrite only after a real change', async () => {
    let calls = 0
    await runRevisit(config, { type: 'enroll', id: 'sources/talk' }, { today: TODAY, onWrite: () => (calls += 1) })
    await runRevisit(config, { type: 'enroll', id: 'sources/talk' }, { today: TODAY, onWrite: () => (calls += 1) })
    expect(calls).toBe(1)
  })

  it('commits just the page and the log in a git wiki', async () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: wikiDir, encoding: 'utf-8' })
    git('init', '-q')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'Test')
    git('config', 'commit.gpgsign', 'false')
    git('add', '-A')
    git('commit', '-q', '-m', 'init')
    writePage(wikiDir, 'concepts/unrelated', { title: 'Unrelated' })

    const result = await runRevisit(config, { type: 'enroll', id: 'sources/talk' }, { today: TODAY })
    expect(result).toMatchObject({ status: 'ok', committed: true })
    expect(git('log', '-1', '--pretty=%s').trim()).toBe('Revisit: enroll sources/talk')
    expect(git('show', '--name-only', '--pretty=', 'HEAD').trim().split('\n').sort()).toEqual([
      'wiki/log.md',
      'wiki/pages/sources/talk.md',
    ])
    expect(git('status', '--porcelain', '-uall')).toContain('wiki/pages/concepts/unrelated.md')
  })
})

describe('auto-enroll and ingest safety', () => {
  let wikiDir: string
  let config: AxiomConfig

  beforeEach(() => {
    wikiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-revisit-auto-'))
    fs.mkdirSync(path.join(wikiDir, 'wiki/pages'), { recursive: true })
    config = { wikiDir, rawDir: path.join(wikiDir, 'raw') } as unknown as AxiomConfig
  })

  afterEach(() => {
    fs.rmSync(wikiDir, { recursive: true, force: true })
  })

  it('enrolls the source pages compiled from a file, once', () => {
    writePage(wikiDir, 'sources/talk', { title: 'Talk', sources: ['talk.md'] })
    writePage(wikiDir, 'sources/other', { title: 'Other', sources: ['other.md'] })
    writePage(wikiDir, 'concepts/idea', { title: 'Idea', sources: ['talk.md'] })

    expect(autoEnrollSources(config, 'talk.md', { today: TODAY })).toEqual(['sources/talk'])
    expect(readRevisitState(readPageRaw(wikiDir, 'sources/talk'))).toEqual({ next: '2026-12-07', interval: 1, count: 0 })
    expect(readRevisitState(readPageRaw(wikiDir, 'sources/other'))).toBeNull()
    expect(readRevisitState(readPageRaw(wikiDir, 'concepts/idea'))).toBeNull()

    // A re-ingest never resets a schedule that has moved on.
    applyRevisitOp(wikiDir, { type: 'rate', id: 'sources/talk', rating: 'easy' }, '2026-12-07')
    const rated = readPageRaw(wikiDir, 'sources/talk')
    expect(autoEnrollSources(config, 'talk.md', { today: '2026-12-08' })).toEqual([])
    expect(readPageRaw(wikiDir, 'sources/talk')).toBe(rated)
  })

  it('does not re-enroll a page the reader paused or unreadable block', () => {
    writeRaw(wikiDir, 'sources/talk', '---\ntitle: T\nsources: [talk.md]\nrevisit: nonsense\n---\nB\n')
    expect(autoEnrollSources(config, 'talk.md', { today: TODAY })).toEqual([])
  })

  it('does nothing when autoEnroll is off', () => {
    writePage(wikiDir, 'sources/talk', { title: 'Talk', sources: ['talk.md'] })
    const off = { ...config, revisit: { autoEnroll: false } } as AxiomConfig
    expect(autoEnrollSources(off, 'talk.md', { today: TODAY })).toEqual([])
    expect(readRevisitState(readPageRaw(wikiDir, 'sources/talk'))).toBeNull()
  })

  it('falls back to the pages the agent reported', () => {
    writePage(wikiDir, 'sources/talk', { title: 'Talk' })
    expect(autoEnrollSources(config, 'talk.md', { today: TODAY, fallbackIds: ['concepts/x', 'sources/talk'] })).toEqual(['sources/talk'])
  })

  it('puts back schedules that a rewrite dropped', () => {
    writePage(wikiDir, 'sources/talk', { title: 'Talk', revisit: { next: '2026-12-10', interval: 7, count: 2 } })
    writePage(wikiDir, 'sources/keeps', { title: 'Keeps', revisit: { next: '2026-12-11', interval: 3, count: 1 } })
    const saved = captureRevisitStates(wikiDir)
    expect([...saved.keys()].sort()).toEqual(['sources/keeps', 'sources/talk'])

    // A model rewrites one page and forgets the key.
    writePage(wikiDir, 'sources/talk', { title: 'Talk (rewritten)', summary: 'new' }, 'New body.')
    expect(restoreRevisitStates(wikiDir, saved)).toEqual(['sources/talk'])
    const restored = matter(readPageRaw(wikiDir, 'sources/talk'))
    expect(restored.data['title']).toBe('Talk (rewritten)')
    expect(readRevisitState(readPageRaw(wikiDir, 'sources/talk'))).toEqual({ next: '2026-12-10', interval: 7, count: 2 })
    expect(restored.content.trim()).toBe('New body.')
  })

  it('resolves config with defaults and clamping', () => {
    expect(resolveRevisitConfig(null)).toEqual({ autoEnroll: true, dailyLimit: 10 })
    expect(resolveRevisitConfig({ revisit: { autoEnroll: false, dailyLimit: 0 } })).toEqual({ autoEnroll: false, dailyLimit: 1 })
    expect(resolveRevisitConfig({ revisit: { dailyLimit: 5000 } }).dailyLimit).toBe(100)
    expect(resolveRevisitConfig({ revisit: { dailyLimit: Number.NaN } }).dailyLimit).toBe(10)
    expect(resolveRevisitConfig({ revisit: { dailyLimit: 7.9 } }).dailyLimit).toBe(7)
  })
})

describe('snapshot integration', () => {
  it('collects valid schedules and skips malformed ones', () => {
    const wikiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-revisit-snap-'))
    try {
      writePage(wikiDir, 'sources/a', { title: 'A', revisit: { next: '2026-12-07', interval: 1, count: 0 } })
      writeRaw(wikiDir, 'sources/b', '---\ntitle: B\nrevisit: {next: nope}\n---\nx\n')
      const snapshot = buildWikiSnapshot(wikiDir)
      expect([...snapshot.revisits.keys()]).toEqual(['sources/a'])
    } finally {
      fs.rmSync(wikiDir, { recursive: true, force: true })
    }
  })
})
