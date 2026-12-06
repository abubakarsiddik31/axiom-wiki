import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { vi } from 'vitest'
import fs from 'fs'
import http from 'http'
import os from 'os'
import path from 'path'

// No network and no provider: clipping is a controllable stub and ingest is off.
const control = vi.hoisted(() => ({
  failures: new Set<string>(),
  gate: null as Promise<void> | null,
}))

vi.mock('../../src/agent/index.js', () => ({ createAxiomAgent: vi.fn() }))
vi.mock('../../src/core/clip.js', () => ({
  clipUrl: vi.fn(async (url: string) => {
    if (control.gate) await control.gate
    if (control.failures.has(url)) throw new Error(`could not fetch ${url}`)
    return { filename: 'clipped.md', title: `Clipped ${url}`, reused: false }
  }),
}))

import { ScoutRunner, MAX_QUEUE_IDS, type ScoutRunnerInfo } from '../../src/core/scout-runner.js'
import { loadScoutItems, queueShare, scoutToken } from '../../src/core/scout.js'
import type { AxiomConfig } from '../../src/config/index.js'

function raw(
  port: number,
  options: { path: string; method?: string; host?: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: options.path,
        method: options.method ?? 'GET',
        headers: { ...(options.host ? { Host: options.host } : {}), ...options.headers },
      },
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

async function waitFor<T>(read: () => T | Promise<T>, done: (value: T) => boolean, timeoutMs = 4000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const value = await read()
    if (done(value)) return value
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for the condition')
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

describe('Scout capture API', () => {
  let root: string
  let runner: ScoutRunner
  let info: ScoutRunnerInfo
  let token: string
  const auth = () => ({ 'X-Scout-Token': token })
  const get = (p: string, extra: Record<string, string> = {}, host?: string) =>
    raw(info.port, { path: p, headers: extra, host })
  const post = (p: string, body?: unknown) =>
    raw(info.port, {
      path: p,
      method: 'POST',
      headers: { ...auth(), 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-scout-routes-'))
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
    runner = new ScoutRunner(config, {
      port: 0,
      host: '127.0.0.1',
      ingest: false,
      pollMs: 60_000,
      webUrl: 'http://localhost:1717/',
    })
    info = await runner.start()
    token = scoutToken(root)
  })

  afterAll(async () => {
    await runner.stop()
    fs.rmSync(root, { recursive: true, force: true })
  })

  describe('POST /share with notes and anchors', () => {
    it('stores title, capturedAt, note and anchor and returns them as meta', async () => {
      const res = await post('/share', {
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        note: 'worth a rewatch',
        title: 'A video',
        capturedAt: '2026-02-01T10:00:00Z',
        anchor: { kind: 'time', seconds: 754, label: 'chorus' },
      })
      expect(res.status).toBe(202)
      const item = res.json.added[0]
      expect(item.meta.title).toBe('A video')
      expect(item.meta.capturedAt).toBe('2026-02-01T10:00:00.000Z')
      expect(item.meta.entries[0]).toMatchObject({ note: 'worth a rewatch', anchor: { kind: 'time', seconds: 754 } })
      await waitFor(() => loadScoutItems(root)[0]?.status, (status) => status === 'done')
    })

    it('appends to the same item on a second share and reports it under duplicates', async () => {
      const res = await post('/share', {
        url: 'https://youtu.be/dQw4w9WgXcQ?t=99',
        note: 'second look',
      })
      expect(res.status).toBe(202)
      expect(res.json.added).toEqual([])
      expect(res.json.duplicates).toHaveLength(1)
      expect(res.json.duplicates[0].meta.entries.map((e: any) => e.anchor?.seconds)).toEqual([754, 99])
    })

    it.each([
      [{ anchor: { kind: 'time', seconds: -3 } }, /seconds/],
      [{ anchor: { kind: 'time', seconds: 'soon' } }, /seconds/],
      [{ anchor: 'nope' }, /anchor/],
      [{ capturedAt: 'tomorrow-ish' }, /capturedAt/],
      [{ title: 12 }, /title/],
    ])('rejects invalid %j with 400', async (extra, message) => {
      const before = loadScoutItems(root).length
      const res = await post('/share', { url: 'https://example.com/bad-meta', ...extra })
      expect(res.status).toBe(400)
      expect(res.json.error).toMatch(message)
      expect(loadScoutItems(root)).toHaveLength(before)
    })
  })

  describe('GET /status', () => {
    it('returns only {ok, version} without a token or with a wrong one', async () => {
      for (const headers of [{}, { 'X-Scout-Token': 'wrong-token-wrong-token' }]) {
        const res = await get('/status', headers)
        expect(res.status).toBe(200)
        expect(Object.keys(res.json).sort()).toEqual(['ok', 'version'])
      }
    })

    it('returns worker, draining, current and summary with the token', async () => {
      const res = await get('/status', auth())
      expect(res.status).toBe(200)
      expect(res.json).toMatchObject({ ok: true, draining: false, current: null })
      expect(res.json.worker.pid).toBe(process.pid)
      expect(typeof res.json.worker.heartbeatAt).toBe('string')
      expect(res.json.worker.ingest).toBe(false)
      expect(typeof res.json.summary.total).toBe('number')
      expect(JSON.stringify(res.json)).not.toContain(token)
    })

    it('also accepts the token as a query parameter or bearer header', async () => {
      expect((await get(`/status?token=${token}`)).json.worker).toBeTruthy()
      expect((await get('/status', { Authorization: `Bearer ${token}` })).json.worker).toBeTruthy()
    })

    it('shows the running item and its phase while a drain is in flight', async () => {
      let release: () => void = () => {}
      control.gate = new Promise<void>((resolve) => (release = resolve))
      try {
        const id = (await post('/share', { url: 'https://example.com/slow' })).json.added[0].id as string
        const status = await waitFor(
          async () => (await get('/status', auth())).json,
          (body) => body.draining === true && body.current?.id === id && body.current.phase === 'fetching',
        )
        expect(status.current.message).toContain('https://example.com/slow')
        expect(status.summary.running).toBe(1)
      } finally {
        control.gate = null
        release()
      }
      await waitFor(() => loadScoutItems(root).every((item) => item.status === 'done'), Boolean)
      const idle = await waitFor(async () => (await get('/status', auth())).json, (body) => body.draining === false)
      expect(idle.current).toBeNull()
    })

    it('still applies the Host check', async () => {
      expect((await get('/status', auth(), 'evil.example')).status).toBe(403)
      expect((await get('/status', {}, 'evil.example')).status).toBe(403)
    })
  })

  describe('GET /items/:id and GET /queue?ids=', () => {
    it('needs the token', async () => {
      const id = loadScoutItems(root)[0]?.id as string
      expect((await get(`/items/${id}`)).status).toBe(401)
      expect((await get(`/queue?ids=${id}`)).status).toBe(401)
    })

    it('returns one item with phase/message/meta fields available', async () => {
      const [first] = loadScoutItems(root)
      const res = await get(`/items/${first?.id}`, auth())
      expect(res.status).toBe(200)
      expect(res.json.item.id).toBe(first?.id)
      expect(res.json.item.meta.entries.length).toBeGreaterThan(0)
      expect(res.json.item.preview).toBeTruthy()
    })

    it('404s for unknown or malformed ids', async () => {
      for (const id of ['scout_nope', 'x'.repeat(100), '..%2F..%2Fetc', '%E0%A4%A']) {
        const res = await get(`/items/${id}`, auth())
        expect(res.status, id).toBe(404)
      }
    })

    it('answers for just the requested ids and names the missing ones', async () => {
      const [first] = loadScoutItems(root)
      const res = await get(`/queue?ids=${first?.id},scout_missing`, auth())
      expect(res.status).toBe(200)
      expect(res.json.items.map((item: any) => item.id)).toEqual([first?.id])
      expect(res.json.missing).toEqual(['scout_missing'])
      expect(res.json.capped).toBeUndefined()
    })

    it('caps the id list', async () => {
      const ids = Array.from({ length: MAX_QUEUE_IDS + 25 }, (_, i) => `scout_${String(i).padStart(12, '0')}`)
      const res = await get(`/queue?ids=${ids.join(',')}`, auth())
      expect(res.status).toBe(200)
      expect(res.json.missing).toHaveLength(MAX_QUEUE_IDS)
      expect(res.json.capped).toBe(MAX_QUEUE_IDS)
    })

    it('keeps the plain /queue listing working', async () => {
      const res = await get('/queue?limit=2', auth())
      expect(res.status).toBe(200)
      expect(res.json.items.length).toBeLessThanOrEqual(2)
      expect(res.json.summary.name).toBe('Scout')
    })

    it('adds a page link to a done item because the web address is known', async () => {
      const id = (await post('/text', { text: 'a thought worth filing', title: 'Filed' })).json.added[0].id as string
      const item = await waitFor(
        async () => (await get(`/items/${id}`, auth())).json.item,
        (value) => value.status === 'done',
      )
      expect(item.result.pages).toHaveLength(1)
      expect(item.result.webUrl).toBe(`http://localhost:1717/page/${item.result.pages[0]}`)
    })
  })

  describe('POST /items/:id/retry', () => {
    it('needs the token', async () => {
      const res = await raw(info.port, { path: '/items/scout_x/retry', method: 'POST' })
      expect(res.status).toBe(401)
    })

    it('404s for an unknown id', async () => {
      expect((await post('/items/scout_unknown/retry')).status).toBe(404)
    })

    it('requeues a failed item and the next drain finishes it', async () => {
      const url = 'https://example.com/flaky'
      control.failures.add(url)
      const id = (await post('/share', { url })).json.added[0].id as string
      const failed = await waitFor(
        async () => (await get(`/items/${id}`, auth())).json.item,
        (item) => item.status === 'failed',
      )
      expect(failed.message).toContain('could not fetch')

      control.failures.delete(url)
      const res = await post(`/items/${id}/retry`)
      expect(res.status).toBe(202)
      expect(res.json.item.status).toBe('queued')
      expect(res.json.item.message).toBeUndefined()
      await waitFor(async () => (await get(`/items/${id}`, auth())).json.item.status, (status) => status === 'done')
    })

    it('refuses to retry a finished item', async () => {
      const done = loadScoutItems(root).find((item) => item.status === 'done')
      const res = await post(`/items/${done?.id}/retry`)
      expect(res.status).toBe(409)
    })
  })
})

describe('Scout capture API without a known web address', () => {
  it('returns page ids but no webUrl', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-scout-routes-noweb-'))
    fs.mkdirSync(path.join(root, 'wiki/pages/concepts'), { recursive: true })
    fs.mkdirSync(path.join(root, 'raw'), { recursive: true })
    fs.writeFileSync(path.join(root, 'wiki/log.md'), '# Wiki Log\n')
    const config = { wikiDir: root, rawDir: path.join(root, 'raw'), provider: 'openai', apiKey: 'x', model: 'm', rerank: { provider: 'none' } } as unknown as AxiomConfig
    const runner = new ScoutRunner(config, { port: 0, host: '127.0.0.1', ingest: false, pollMs: 60_000 })
    const info = await runner.start()
    try {
      const token = scoutToken(root)
      const id = queueShare(root, { text: 'plain note' }).added[0]?.id as string
      await runner.drainNow()
      const res = await raw(info.port, { path: `/items/${id}`, headers: { 'X-Scout-Token': token } })
      expect(res.json.item.status).toBe('done')
      expect(res.json.item.result.pages).toHaveLength(1)
      expect(res.json.item.result.webUrl).toBeUndefined()
    } finally {
      await runner.stop()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
