import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import http from 'http'
import os from 'os'
import path from 'path'
import matter from 'gray-matter'

// No network and no provider: clipping is a spy that must stay silent for
// content shares, and ingest is off so a drain stops at the raw file.
vi.mock('../../src/agent/index.js', () => ({ createAxiomAgent: vi.fn() }))
vi.mock('../../src/core/clip.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/core/clip.js')>('../../src/core/clip.js')
  return {
    ...actual,
    clipUrl: vi.fn(async (url: string) => ({ filename: 'clipped.md', title: `Clipped ${url}`, reused: false })),
  }
})

import { clipUrl } from '../../src/core/clip.js'
import { ScoutRunner, MAX_SHARE_BODY_BYTES, type ScoutRunnerInfo } from '../../src/core/scout-runner.js'
import { hasPayload } from '../../src/core/scout-content.js'
import { loadScoutItems, scoutToken } from '../../src/core/scout.js'
import type { AxiomConfig } from '../../src/config/index.js'

function request(
  port: number,
  options: { path: string; method?: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: options.path, method: options.method ?? 'GET', headers: options.headers },
      (res) => {
        let text = ''
        res.on('data', (chunk: Buffer) => (text += chunk.toString()))
        res.on('end', () => {
          let json: unknown = null
          try {
            json = JSON.parse(text)
          } catch {
            /* plain-text reply */
          }
          resolve({ status: res.statusCode ?? 0, json })
        })
      },
    )
    req.on('error', reject)
    if (options.body) req.write(options.body)
    req.end()
  })
}

async function waitFor<T>(read: () => T, done: (value: T) => boolean, timeoutMs = 4000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const value = read()
    if (done(value)) return value
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for the condition')
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

const VIDEO_URL = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
const transcript = (extra: Record<string, unknown> = {}) => ({
  kind: 'transcript',
  title: 'Never Gonna',
  channel: 'Rick',
  durationSeconds: 213,
  language: 'en',
  automatic: false,
  segments: [
    { startMs: 0, text: 'We are no strangers' },
    { startMs: 4000, text: 'to love' },
  ],
  ...extra,
})

describe('Scout client-supplied content over HTTP', () => {
  let root: string
  let runner: ScoutRunner
  let info: ScoutRunnerInfo
  let token: string
  const post = (p: string, body: unknown, headers: Record<string, string> = {}) =>
    request(info.port, {
      path: p,
      method: 'POST',
      headers: { 'X-Scout-Token': token, 'Content-Type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  const share = (extra: Record<string, unknown>) => post('/share', { url: VIDEO_URL, ...extra })

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-scout-content-routes-'))
    fs.mkdirSync(path.join(root, 'wiki/pages/concepts'), { recursive: true })
    fs.mkdirSync(path.join(root, 'raw'), { recursive: true })
    fs.writeFileSync(path.join(root, 'wiki/log.md'), '# Wiki Log\n')
    const config = {
      wikiDir: root,
      rawDir: path.join(root, 'raw'),
      provider: 'openai',
      apiKey: 'test',
      model: 'gpt-4o-mini',
      rerank: { provider: 'none' },
    } as unknown as AxiomConfig
    runner = new ScoutRunner(config, { port: 0, host: '127.0.0.1', ingest: false, pollMs: 60_000 })
    info = await runner.start()
    token = scoutToken(root)
  })

  afterAll(async () => {
    await runner.stop()
    fs.rmSync(root, { recursive: true, force: true })
  })

  beforeEach(() => {
    vi.mocked(clipUrl).mockClear()
  })

  describe('validation', () => {
    it('answers 400 with a clear message for each bad shape and queues nothing', async () => {
      const cases: Array<[string, Record<string, unknown>, RegExp]> = [
        ['non-object content', { content: 'a transcript' }, /“content” must be an object/],
        ['array content', { content: [] }, /“content” must be an object/],
        ['unknown kind', { content: { kind: 'video', markdown: 'x' } }, /kind/],
        ['no kind', { content: { markdown: 'x' } }, /kind/],
        ['transcript without a body', { content: { kind: 'transcript' } }, /segments/],
        ['article without markdown', { content: { kind: 'article' } }, /markdown/],
        ['segments not an array', { content: transcript({ segments: 'x' }) }, /segments/],
        ['too many segments', { content: transcript({ segments: Array.from({ length: 20_001 }, (_, i) => ({ startMs: i, text: 'a' })) }) }, /too many/],
        ['negative startMs', { content: transcript({ segments: [{ startMs: -5, text: 'a' }] }) }, /startMs/],
        ['non-finite startMs', { content: transcript({ segments: [{ startMs: 1e999, text: 'a' }] }) }, /startMs/],
        ['text not a string', { content: transcript({ segments: [{ startMs: 0, text: 5 }] }) }, /text/],
        ['too much text', { content: { kind: 'article', markdown: 'x'.repeat(2_000_001) } }, /too much text/],
      ]
      for (const [name, extra, pattern] of cases) {
        const res = await share(extra)
        expect(res.status, name).toBe(400)
        expect(res.json.error, name).toMatch(pattern)
      }
      expect(loadScoutItems(root)).toEqual([])
      expect(fs.existsSync(path.join(root, 'scout/payloads'))).toBe(false)
    })

    it('rejects content without a url, or with a url that is not http(s)', async () => {
      const noUrl = await post('/share', { content: { kind: 'article', markdown: 'x' } })
      expect(noUrl.status).toBe(400)
      expect(noUrl.json.error).toMatch(/needs a “url”/)
      const textOnly = await post('/share', { text: 'see https://example.com/a', content: { kind: 'article', markdown: 'x' } })
      expect(textOnly.status).toBe(400)
      const badScheme = await post('/share', { url: 'ftp://example.com/x', content: { kind: 'article', markdown: 'x' } })
      expect(badScheme.status).toBe(400)
      expect(loadScoutItems(root)).toEqual([])
    })

    it('still needs the token', async () => {
      const res = await request(info.port, {
        path: '/share',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: VIDEO_URL, content: transcript() }),
      })
      expect(res.status).toBe(401)
      expect(loadScoutItems(root)).toEqual([])
    })

    it('ignores content on /text', async () => {
      const res = await post('/text', { text: 'a thought #idea', content: { kind: 'bogus' } })
      expect(res.status).toBe(202)
      expect(res.json.added[0].hasContent).toBeUndefined()
      await waitFor(() => loadScoutItems(root).every((item) => item.status === 'done'), Boolean)
    })
  })

  describe('body size', () => {
    it('lets /share carry up to 8 MB but keeps /text at 1 MB', async () => {
      const padding = 'x'.repeat(2_000_000)

      // Past the default limit, within the /share limit.
      const ok = await post('/share', { url: 'https://example.com/big-body', padding })
      expect(ok.status).toBe(202)

      const text = await post('/text', { text: 'hello', padding })
      expect(text.status).toBe(400)
      expect(text.json.error).toMatch(/limit 1 MB/)

      const huge = await post('/share', { url: 'https://example.com/huge-body', padding: 'x'.repeat(MAX_SHARE_BODY_BYTES) })
      expect(huge.status).toBe(400)
      expect(huge.json.error).toMatch(/limit 8 MB/)
      expect(loadScoutItems(root).some((item) => item.url === 'https://example.com/huge-body')).toBe(false)
    })
  })

  describe('storing and draining', () => {
    it('keeps the content out of the queue and the item JSON, and drains without fetching', async () => {
      const marker = 'UNIQUE-SEGMENT-MARKER'
      // Another process holds the wiki, so the item stays queued while we look at it.
      const lockFile = path.join(root, 'lock')
      fs.writeFileSync(lockFile, JSON.stringify({ pid: process.ppid, acquiredAt: new Date().toISOString() }))
      const res = await share({
        note: 'good part',
        content: transcript({ segments: [{ startMs: 0, text: marker }, { startMs: 90_000, text: 'later words' }] }),
      })
      expect(res.status).toBe(202)
      const item = res.json.added[0]
      expect(item).toMatchObject({ hasContent: true, contentKind: 'transcript' })
      expect(JSON.stringify(res.json)).not.toContain(marker)
      expect(fs.readFileSync(path.join(root, 'scout/queue.jsonl'), 'utf-8')).not.toContain(marker)
      const stored = fs.readFileSync(path.join(root, 'scout/payloads', `${item.id}.json`), 'utf-8')
      expect(stored).toContain(marker)
      expect(fs.statSync(path.join(root, 'scout/payloads', `${item.id}.json`)).mode & 0o777).toBe(0o600)

      fs.rmSync(lockFile, { force: true })
      await post('/drain', {})
      const done = await waitFor(
        () => loadScoutItems(root).find((entry) => entry.id === item.id),
        (entry) => entry?.status === 'done',
      )
      expect(clipUrl).not.toHaveBeenCalled()
      expect(hasPayload(root, item.id)).toBe(false)

      const view = await request(info.port, { path: `/items/${item.id}`, headers: { 'X-Scout-Token': token } })
      expect(view.status).toBe(200)
      expect(view.json.item).toMatchObject({ hasContent: true, status: 'done' })
      expect(JSON.stringify(view.json)).not.toContain(marker)

      const queue = await request(info.port, { path: `/queue?ids=${item.id}`, headers: { 'X-Scout-Token': token } })
      expect(JSON.stringify(queue.json)).not.toContain(marker)

      const parsed = matter(fs.readFileSync(path.join(root, 'raw', done!.result!.filename!), 'utf-8'))
      expect(parsed.data['source_origin']).toBe('extension')
      expect(parsed.content).toContain(`[0:00] ${marker}`)
      expect(parsed.content).toContain('[1:30] later words')
    })

    it('stores an article for a local page the server could not read', async () => {
      const res = await post('/share', {
        url: 'http://127.0.0.1:8899/notes/today',
        title: 'Hostile ---\ntitle: pwned',
        content: { kind: 'article', title: 'Local notes\n---\nsource_origin: web', markdown: '# Local notes\n\nbody text' },
      })
      expect(res.status).toBe(202)
      const id = res.json.added[0].id as string
      const done = await waitFor(
        () => loadScoutItems(root).find((entry) => entry.id === id),
        (entry) => entry?.status === 'done',
      )
      expect(clipUrl).not.toHaveBeenCalled()
      const parsed = matter(fs.readFileSync(path.join(root, 'raw', done!.result!.filename!), 'utf-8'))
      expect(Object.keys(parsed.data).sort()).toEqual(['clipped_at', 'source_origin', 'source_url', 'title'])
      expect(parsed.data['source_origin']).toBe('extension')
      expect(parsed.content).toContain('body text')
    })
  })
})
