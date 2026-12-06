import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

import { createAxiomTools, createRevisitWriteTools } from '../../src/agent/tools.js'
import { acquireLock, releaseLock } from '../../src/core/lock.js'
import { addDays, localDate, readRevisitState } from '../../src/core/revisit.js'
import type { AxiomConfig } from '../../src/config/index.js'

function writePage(wikiDir: string, id: string, extra: string, body = 'Body.'): void {
  const abs = path.join(wikiDir, 'wiki/pages', `${id}.md`)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(
    abs,
    `---\ntitle: "${id}"\nsummary: "About ${id}."\ntags: []\ncategory: sources\nsources: [talk.md]\n${extra}---\n\n${body}\n`,
  )
}

// A Mastra tool's execute takes (input, context); the MCP server passes an empty context.
const run = <T>(tool: { execute?: (input: never, context: never) => Promise<unknown> }, input: unknown) =>
  tool.execute!(input as never, {} as never) as Promise<T>

describe('revisit tools', () => {
  let wikiDir: string
  let config: AxiomConfig

  beforeEach(() => {
    wikiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-revisit-tools-'))
    fs.mkdirSync(path.join(wikiDir, 'raw'), { recursive: true })
    fs.writeFileSync(path.join(wikiDir, 'raw/talk.md'), '---\nsource_url: https://example.com/talk\n---\nx')
    fs.mkdirSync(path.join(wikiDir, 'wiki'), { recursive: true })
    fs.writeFileSync(path.join(wikiDir, 'wiki/log.md'), '# Log\n')
    config = { wikiDir, rawDir: path.join(wikiDir, 'raw') } as unknown as AxiomConfig
    writePage(wikiDir, 'sources/old', 'revisit:\n  next: "2020-01-01"\n  interval: 3\n  count: 2\n', '## My notes\n\nmy own words')
    writePage(wikiDir, 'sources/new', 'revisit:\n  next: "2020-06-01"\n  interval: 1\n  count: 0\n')
    writePage(wikiDir, 'sources/later', 'revisit:\n  next: "2099-01-01"\n  interval: 30\n  count: 3\n')
  })

  afterEach(() => {
    fs.rmSync(wikiDir, { recursive: true, force: true })
  })

  it('get_revisit_queue lists what is due, most overdue first, with notes and source', async () => {
    const tools = createAxiomTools(config)
    const out = await run<any>(tools.get_revisit_queue, {})
    expect(out).toMatchObject({ date: localDate(), dueCount: 2, shown: 2, hidden: 0 })
    expect(out.items.map((item: { id: string }) => item.id)).toEqual(['sources/old', 'sources/new'])
    expect(out.items[0]).toMatchObject({
      status: 'overdue',
      count: 2,
      notes: 'my own words',
      source: { kind: 'web', url: 'https://example.com/talk' },
    })
    expect(out.upcoming).toEqual([{ id: 'sources/later', title: 'sources/later', next: '2099-01-01' }])
  })

  it('get_revisit_queue respects the limit and never writes', async () => {
    const before = fs.readFileSync(path.join(wikiDir, 'wiki/pages/sources/old.md'), 'utf-8')
    const out = await run<any>(createAxiomTools(config).get_revisit_queue, { limit: 1 })
    expect(out).toMatchObject({ dueCount: 2, shown: 1, hidden: 1 })
    expect(fs.readFileSync(path.join(wikiDir, 'wiki/pages/sources/old.md'), 'utf-8')).toBe(before)
    expect(fs.readFileSync(path.join(wikiDir, 'wiki/log.md'), 'utf-8')).toBe('# Log\n')
  })

  it('get_revisit_queue is empty when nothing is due', async () => {
    fs.rmSync(path.join(wikiDir, 'wiki/pages/sources/old.md'))
    fs.rmSync(path.join(wikiDir, 'wiki/pages/sources/new.md'))
    const out = await run<any>(createAxiomTools(config).get_revisit_queue, {})
    expect(out).toMatchObject({ dueCount: 0, shown: 0, items: [] })
  })

  it('the ingest and query agent never get the write tool', () => {
    expect(Object.keys(createAxiomTools(config))).toContain('get_revisit_queue')
    expect(Object.keys(createAxiomTools(config))).not.toContain('rate_revisit')
    expect(Object.keys(createRevisitWriteTools(config))).toEqual(['rate_revisit'])
  })

  it('rate_revisit schedules the next look', async () => {
    const { rate_revisit } = createRevisitWriteTools(config)
    const out = await run<any>(rate_revisit, { id: 'sources/old', rating: 'good' })
    expect(out).toEqual({ id: 'sources/old', next: addDays(localDate(), 7), interval: 7, reviews: 3 })
    expect(readRevisitState(fs.readFileSync(path.join(wikiDir, 'wiki/pages/sources/old.md'), 'utf-8'))).toMatchObject({ count: 3 })
    expect(fs.readFileSync(path.join(wikiDir, 'wiki/log.md'), 'utf-8')).toMatch(/revisit \| rate good sources\/old/)
  })

  it('rate_revisit accepts the wiki path form and rejects bad input', async () => {
    const { rate_revisit } = createRevisitWriteTools(config)
    await expect(run(rate_revisit, { id: 'wiki/pages/sources/new.md', rating: 'easy' })).resolves.toMatchObject({ id: 'sources/new', interval: 7 })
    await expect(run(rate_revisit, { id: '../../etc/passwd', rating: 'good' })).rejects.toThrow(/Page id/)
    await expect(run(rate_revisit, { id: 'sources/missing', rating: 'good' })).rejects.toThrow(/No wiki page/)
    expect(rate_revisit.inputSchema?.safeParse({ id: 'sources/new', rating: 'great' }).success).toBe(false)
  })

  it('rate_revisit reports a busy wiki instead of writing', async () => {
    const { rate_revisit } = createRevisitWriteTools(config)
    const before = fs.readFileSync(path.join(wikiDir, 'wiki/pages/sources/old.md'), 'utf-8')
    expect(acquireLock(wikiDir)).toBe(true)
    try {
      expect(await run<any>(rate_revisit, { id: 'sources/old', rating: 'good' })).toEqual({
        error: 'Wiki is locked by another operation. Try again later.',
      })
    } finally {
      releaseLock(wikiDir)
    }
    expect(fs.readFileSync(path.join(wikiDir, 'wiki/pages/sources/old.md'), 'utf-8')).toBe(before)
  })
})
