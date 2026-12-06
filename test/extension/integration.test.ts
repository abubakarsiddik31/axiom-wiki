import fs from 'fs'
import net from 'net'
import os from 'os'
import path from 'path'
import type { Server } from 'http'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// No network and no provider: clipping is a controllable stub and ingest is off
// for the Scout listener under test. Nothing here touches a real wiki or config.
const control = vi.hoisted(() => ({ failures: new Set<string>() }))

vi.mock('../../src/agent/index.js', () => ({ createAxiomAgent: vi.fn() }))
// Only the network fetch is stubbed. The raw-file helpers the client-content
// path uses (naming, transcript reuse) stay real.
vi.mock('../../src/core/clip.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/clip.js')>()),
  clipUrl: vi.fn(async (url: string) => {
    if (control.failures.has(url)) throw new Error(`could not fetch ${url}`)
    return { filename: 'clipped.md', title: `Clipped ${url}`, reused: false }
  }),
}))

import type { AxiomConfig } from '../../src/config/index.js'
import { ScoutRunner, type ScoutRunnerInfo } from '../../src/core/scout-runner.js'
import { loadScoutItems, queueShare, scoutToken } from '../../src/core/scout.js'
import { startServer } from '../../src/server/index.js'
import { ScoutClient, scoutBaseUrl } from '../../apps/extension/src/lib/client.js'
import { describeError } from '../../apps/extension/src/lib/errors.js'
import { describeItem } from '../../apps/extension/src/lib/labels.js'
import { checkConnection, discoverFromServer } from '../../apps/extension/src/lib/pairing.js'
import { buildShareBody } from '../../apps/extension/src/lib/share.js'
import { applyQueue, applyView, inFlight, trackShare, type TrackedItem } from '../../apps/extension/src/lib/status.js'

function makeRoot(prefix: string): { root: string; config: AxiomConfig } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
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
  return { root, config }
}

async function waitFor<T>(read: () => T | Promise<T>, done: (value: T) => boolean, timeoutMs = 5000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const value = await read()
    if (done(value)) return value
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for the condition')
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo
      server.close(() => resolve(port))
    })
  })
}

describe('extension client against a real Scout listener', () => {
  let root: string
  let runner: ScoutRunner
  let info: ScoutRunnerInfo
  let token: string
  let client: ScoutClient
  const ctx = (url: string, title: string) => ({ url, title, now: new Date() })

  beforeAll(async () => {
    const made = makeRoot('axiom-ext-scout-')
    root = made.root
    runner = new ScoutRunner(made.config, { port: 0, host: '127.0.0.1', ingest: false, pollMs: 60_000, webUrl: 'http://localhost:1717/' })
    info = await runner.start()
    token = scoutToken(root)
    client = new ScoutClient({ baseUrl: scoutBaseUrl(info.port), token, fetch: (url, init) => fetch(url, init) })
  })

  afterAll(async () => {
    await runner.stop()
    fs.rmSync(root, { recursive: true, force: true })
  })

  /** Polls the way the service worker does, folding each reply into the tracked list. */
  async function settle(items: TrackedItem[]): Promise<{ items: TrackedItem[]; seen: string[] }> {
    const seen: string[] = []
    let current = items
    while (inFlight(current).length > 0) {
      const queue = await client.queue(inFlight(current).map((item) => item.id))
      current = applyQueue(current, queue)
      seen.push(...current.map((item) => item.status))
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    return { items: current, seen }
  }

  it('sees the listener and tells a good token from a bad one', async () => {
    expect((await client.health()).version).toMatch(/\d/)
    expect(await client.verifyToken()).toBe('ok')
    const wrong = new ScoutClient({ baseUrl: scoutBaseUrl(info.port), token: 'wrong-token-wrong-token', fetch: (url, init) => fetch(url, init) })
    expect(await wrong.verifyToken()).toBe('rejected')
    expect(await new ScoutClient({ baseUrl: scoutBaseUrl(info.port), fetch: (url, init) => fetch(url, init) }).verifyToken()).toBe('rejected')

    const fetchImpl = (url: string, init?: RequestInit) => fetch(url, init)
    expect(await checkConnection({ scoutPort: info.port, token, fetch: fetchImpl })).toMatchObject({ kind: 'paired' })
    expect(await checkConnection({ scoutPort: info.port, token: 'wrong-token-wrong-token', fetch: fetchImpl })).toMatchObject({ kind: 'bad-token' })
    expect(await checkConnection({ scoutPort: info.port, token: '', fetch: fetchImpl })).toMatchObject({ kind: 'not-paired' })
  })

  it('reports Axiom is not running when nothing listens', async () => {
    const port = await freePort()
    expect(await checkConnection({ scoutPort: port, token, fetch: (url, init) => fetch(url, init), timeoutMs: 1000 })).toEqual({ kind: 'offline' })
    const dead = new ScoutClient({ baseUrl: scoutBaseUrl(port), token, fetch: (url, init) => fetch(url, init), timeoutMs: 1000 })
    await expect(dead.share({ url: 'https://example.com' })).rejects.toSatisfy((error: Error) => describeError(error).startsWith("Axiom isn't running"))
  })

  it('shares a YouTube page with note, tags, title, time and content, then follows it to done', async () => {
    const built = buildShareBody({
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLx&si=abc',
      title: 'A video about incentives',
      note: 'the argument starts here',
      tags: '#Read-Later, econ',
      capturedAt: new Date('2026-02-01T10:00:00Z'),
      anchorSeconds: 754,
      content: { kind: 'transcript', language: 'en', automatic: true, segments: [{ startMs: 0, text: 'hello' }] },
    })
    if (!built.ok) throw new Error(built.error)

    const shared = await client.shareWithFallback(built.body)
    expect(shared).toMatchObject({ added: 1, duplicates: 0, droppedContent: false })
    const view = shared.items[0]!
    expect(view.status === 'queued' || view.status === 'running' || view.status === 'done').toBe(true)

    // The server stored exactly what the wire body said.
    const stored = loadScoutItems(root).find((item) => item.id === view.id)!
    expect(stored.url).toBe('https://youtube.com/watch?v=dQw4w9WgXcQ')
    expect(stored.tags).toEqual(['read-later', 'econ'])
    expect(stored.meta?.title).toBe('A video about incentives')
    expect(stored.meta?.capturedAt).toBe('2026-02-01T10:00:00.000Z')
    expect(stored.meta?.entries?.[0]).toMatchObject({ note: 'the argument starts here', anchor: { kind: 'time', seconds: 754 } })

    let tracked = trackShare([], shared.items, ctx(built.body.url, 'A video about incentives'))
    expect(tracked[0]).toMatchObject({ seen: false, title: 'A video about incentives' })
    const settled = await settle(tracked)
    tracked = settled.items
    expect(tracked[0]?.status).toBe('done')
    expect(describeItem(tracked[0]!)).toMatchObject({ label: 'Ready', canRetry: false })
  })

  it('treats a second share of the same video as a success and merges the note', async () => {
    const built = buildShareBody({ url: 'https://youtu.be/dQw4w9WgXcQ?t=99', note: 'second look', anchorSeconds: 99 })
    if (!built.ok) throw new Error(built.error)
    const shared = await client.shareWithFallback(built.body)
    expect(shared).toMatchObject({ added: 0, duplicates: 1 })
    expect(shared.items).toHaveLength(1)

    const stored = loadScoutItems(root).find((item) => item.id === shared.items[0]!.id)!
    expect(stored.meta?.entries?.map((entry) => entry.anchor?.seconds)).toEqual([754, 99])
  })

  it('shares an ordinary page with the article content field and the server accepts it', async () => {
    const built = buildShareBody({
      url: 'https://example.com/post?utm_source=newsletter&id=7#comments',
      title: 'A post',
      content: { kind: 'article', title: 'A post', markdown: '# A post\n\nBody text.' },
    })
    if (!built.ok) throw new Error(built.error)
    expect(built.body.url).toBe('https://example.com/post?id=7')
    const shared = await client.shareWithFallback(built.body)
    expect(shared).toMatchObject({ added: 1, droppedContent: false })
    expect((await settle(trackShare([], shared.items, ctx(built.body.url, 'A post')))).items[0]?.status).toBe('done')
  })

  it('turns a rejection from the listener into a readable message', async () => {
    await expect(client.share({ url: 'https://example.com/x', anchor: { kind: 'time', seconds: -3 } })).rejects.toSatisfy((error: Error) => /anchor/.test(describeError(error)))
  })

  it('follows a failure, then Retry, to done', async () => {
    const url = 'https://example.com/flaky-extension'
    control.failures.add(url)
    const built = buildShareBody({ url, title: 'Flaky' })
    if (!built.ok) throw new Error(built.error)
    const shared = await client.shareWithFallback(built.body)
    let tracked = trackShare([], shared.items, ctx(url, 'Flaky'))

    tracked = (await settle(tracked)).items
    expect(tracked[0]).toMatchObject({ status: 'failed' })
    expect(tracked[0]?.message).toContain('could not fetch')
    expect(describeItem(tracked[0]!)).toMatchObject({ label: 'Failed', canRetry: true })

    control.failures.delete(url)
    const retried = await client.retry(tracked[0]!.id)
    expect(retried?.status).toBe('queued')
    tracked = applyView(tracked, retried!)
    expect(tracked[0]).toMatchObject({ status: 'queued', seen: false })
    expect(tracked[0]?.message).toBeUndefined()

    tracked = (await settle(tracked)).items
    expect(tracked[0]?.status).toBe('done')
  })

  it('refuses to retry a finished item with the server’s explanation', async () => {
    const done = loadScoutItems(root).find((item) => item.status === 'done')!
    await expect(client.retry(done.id)).rejects.toMatchObject({ status: 409 })
  })

  it('reports ids the listener does not know as missing', async () => {
    const queue = await client.queue(['scout_doesnotexist'])
    expect(queue).toEqual({ items: [], missing: ['scout_doesnotexist'] })
    const tracked = applyQueue(trackShare([], [{ id: 'scout_doesnotexist', status: 'queued' }], ctx('https://example.com', 'x')), queue)
    expect(tracked[0]).toMatchObject({ status: 'missing' })
  })

  it('reads the page link the listener adds for a done item', async () => {
    const id = queueShare(root, { text: 'a thought worth filing', title: 'Filed' }).added[0]!.id
    await runner.drainNow()
    const [item] = (await client.queue([id])).items
    expect(item?.status).toBe('done')
    expect(item?.webUrl).toMatch(/^http:\/\/localhost:1717\/page\//)
    expect(describeItem(trackShare([], [item!], ctx('', ''))[0]!).openUrl).toBe(item?.webUrl)
  })
})

describe('pairing against the real Axiom web server', () => {
  const roots: string[] = []
  const servers: Server[] = []

  afterAll(async () => {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))))
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true })
  })

  async function boot(options: { allowWrite: boolean; scout: boolean }) {
    const made = makeRoot('axiom-ext-serve-')
    roots.push(made.root)
    const server = await startServer({ config: made.config, port: 0, host: '127.0.0.1', quiet: true, staticDir: false, scoutPort: 0, ...options })
    servers.push(server)
    return { ...made, port: (server.address() as net.AddressInfo).port }
  }

  const fetchImpl = (url: string, init?: RequestInit) => fetch(url, init)

  it('finds the token and the listener port when serve runs with --allow-write --scout', async () => {
    const { port, root } = await boot({ allowWrite: true, scout: true })
    const found = await waitFor(
      () => discoverFromServer(port, fetchImpl),
      (result) => result.ok && result.listening,
    )
    expect(found).toMatchObject({ ok: true, token: scoutToken(root), listening: true })
    if (!found.ok) return

    expect(await checkConnection({ scoutPort: found.scoutPort, token: found.token, fetch: fetchImpl })).toMatchObject({ kind: 'paired' })
  })

  it('answers a request that carries a browser-extension Origin', async () => {
    const { port } = await boot({ allowWrite: true, scout: false })
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/scout`, { headers: { Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' } })
    expect(response.status).toBe(200)
  })

  it('explains that a read-only server cannot hand out the token', async () => {
    const { port } = await boot({ allowWrite: false, scout: false })
    expect(await discoverFromServer(port, fetchImpl)).toMatchObject({ ok: false, reason: 'read-only' })
  })

  it('reports an unreachable server', async () => {
    expect(await discoverFromServer(await freePort(), fetchImpl, 1000)).toMatchObject({ ok: false, reason: 'unreachable' })
  })
})
