import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import matter from 'gray-matter'

// The agent is the only thing that would call a model. Replace it with one that
// writes a source page the way a real run would, so the hook after it is real.
const agentBehaviour: { write: (config: { wikiDir: string }) => string } = {
  write: () => '',
}

vi.mock('../../src/agent/index.js', () => ({
  createAxiomAgent: vi.fn((config: { wikiDir: string }) => ({
    generate: vi.fn(async () => ({ text: agentBehaviour.write(config), usage: {} })),
  })),
}))

vi.mock('../../src/core/clip.js', () => ({
  clipUrl: vi.fn(async (url: string, rawDir: string) => {
    const filename = 'clipped-talk.md'
    const filepath = path.join(rawDir, filename)
    fs.mkdirSync(rawDir, { recursive: true })
    fs.writeFileSync(filepath, `---\nsource_url: ${url}\n---\n# Talk\n`)
    return { filename, filepath, title: 'Talk', reused: false, sizeBytes: 10 }
  }),
}))

import { ingest } from '../../src/core/ingest.js'
import { readRevisitState } from '../../src/core/revisit.js'
import type { AxiomConfig } from '../../src/config/index.js'

function sourcePage(wikiDir: string, id: string, data: Record<string, unknown>): string {
  const abs = path.join(wikiDir, 'wiki/pages', `${id}.md`)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, matter.stringify('# Page\n\nBody.\n', data), 'utf-8')
  return `wiki/pages/${id}.md`
}

function readRaw(wikiDir: string, id: string): string {
  return fs.readFileSync(path.join(wikiDir, 'wiki/pages', `${id}.md`), 'utf-8')
}

describe('revisit hooks in ingest', () => {
  let wikiDir: string
  let config: AxiomConfig

  beforeEach(() => {
    wikiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-revisit-ingest-'))
    fs.mkdirSync(path.join(wikiDir, 'wiki/pages'), { recursive: true })
    fs.mkdirSync(path.join(wikiDir, 'raw'), { recursive: true })
    fs.writeFileSync(path.join(wikiDir, 'wiki/log.md'), '# Log\n')
    fs.writeFileSync(path.join(wikiDir, 'raw/note.md'), '# A local note\n\nSome text.\n')
    config = {
      wikiDir,
      rawDir: path.join(wikiDir, 'raw'),
      provider: 'openai',
      apiKey: 'test',
      model: 'gpt-4o-mini',
    } as unknown as AxiomConfig
    agentBehaviour.write = ({ wikiDir: dir }) => {
      const rel = sourcePage(dir, 'sources/talk', {
        title: 'Talk',
        summary: 'A talk.',
        tags: [],
        category: 'sources',
        sources: ['clipped-talk.md'],
        updatedAt: '2026-12-01',
      })
      return `Wrote ${rel}`
    }
  })

  afterEach(() => {
    fs.rmSync(wikiDir, { recursive: true, force: true })
  })

  it('enrolls the source page of a URL capture', async () => {
    const lines: string[] = []
    const result = await ingest(config, { file: 'https://example.com/talk' }, { onStatus: (line) => lines.push(line) })
    expect(result.files[0]?.status).toBe('done')
    const state = readRevisitState(readRaw(wikiDir, 'sources/talk'))
    expect(state).toMatchObject({ interval: 1, count: 0 })
    expect(lines.some((line) => line.includes('Scheduled for revisit: sources/talk'))).toBe(true)
  })

  it('does not enroll the page when revisit.autoEnroll is off', async () => {
    await ingest({ ...config, revisit: { autoEnroll: false } } as AxiomConfig, { file: 'https://example.com/talk' })
    expect(readRevisitState(readRaw(wikiDir, 'sources/talk'))).toBeNull()
  })

  it('does not enroll the pages of a local file ingest', async () => {
    agentBehaviour.write = ({ wikiDir: dir }) =>
      sourcePage(dir, 'sources/note', { title: 'Note', category: 'sources', sources: ['note.md'] })
    await ingest(config, { file: 'note.md' })
    expect(readRevisitState(readRaw(wikiDir, 'sources/note'))).toBeNull()
  })

  it('enrolls a clipped file when the caller says it came from a capture', async () => {
    fs.writeFileSync(path.join(wikiDir, 'raw/clipped-talk.md'), '---\nsource_url: https://example.com/talk\n---\n# Talk\n')
    await ingest(config, { file: 'clipped-talk.md', autoEnroll: true })
    expect(readRevisitState(readRaw(wikiDir, 'sources/talk'))).not.toBeNull()
  })

  it('keeps a schedule when a re-ingest rewrites the page without it', async () => {
    sourcePage(wikiDir, 'sources/talk', {
      title: 'Talk',
      sources: ['clipped-talk.md'],
      revisit: { next: '2027-01-05', interval: 14, count: 3, last: '2026-12-22' },
    })
    await ingest(config, { file: 'https://example.com/talk' })
    expect(readRevisitState(readRaw(wikiDir, 'sources/talk'))).toEqual({
      next: '2027-01-05',
      interval: 14,
      count: 3,
      last: '2026-12-22',
    })
  })
})
