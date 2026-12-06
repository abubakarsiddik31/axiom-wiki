import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.mock('../../src/agent/index.js', () => ({ createAxiomAgent: vi.fn() }))

vi.mock('../../src/core/ingest.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/core/ingest.js')>('../../src/core/ingest.js')
  return { ...actual, ingest: vi.fn() }
})

vi.mock('../../src/core/clip.js', () => ({
  clipUrl: vi.fn(async () => ({ filename: 'clipped.md', title: 'Clipped', reused: false })),
}))

import { ingest } from '../../src/core/ingest.js'
import { drainScout, queueShare } from '../../src/core/scout.js'
import type { AxiomConfig } from '../../src/config/index.js'

describe('Scout drain and revisit enrollment', () => {
  let wikiDir: string
  let config: AxiomConfig

  beforeEach(() => {
    wikiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-revisit-scout-'))
    fs.mkdirSync(path.join(wikiDir, 'wiki/pages/sources'), { recursive: true })
    fs.mkdirSync(path.join(wikiDir, 'raw'), { recursive: true })
    fs.writeFileSync(path.join(wikiDir, 'wiki/log.md'), '# Log\n')
    config = { wikiDir, rawDir: path.join(wikiDir, 'raw'), provider: 'openai', apiKey: 'x', model: 'm' } as unknown as AxiomConfig
    vi.mocked(ingest).mockReset()
    vi.mocked(ingest).mockResolvedValue({
      files: [{ filename: 'clipped.md', status: 'done', pages: [], changes: [], usage: null }],
      pages: [],
      summary: 'ok',
    })
  })

  afterEach(() => {
    fs.rmSync(wikiDir, { recursive: true, force: true })
  })

  it('asks ingest to enroll the page of a shared link', async () => {
    queueShare(wikiDir, { url: 'https://example.com/post' })
    await drainScout(config, {})
    expect(vi.mocked(ingest)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(ingest).mock.calls[0]?.[1]).toMatchObject({ file: 'clipped.md', autoEnroll: true })
  })

  it('does not ask for enrollment for a dropped local file', async () => {
    const file = path.join(wikiDir, 'raw', 'dropped.md')
    fs.writeFileSync(file, '# Dropped\n')
    queueShare(wikiDir, { file })
    await drainScout(config, {})
    expect(vi.mocked(ingest)).toHaveBeenCalledTimes(1)
    const request = vi.mocked(ingest).mock.calls[0]?.[1]
    expect(request?.file).toBe(file)
    expect(request?.autoEnroll).toBeUndefined()
  })
})
