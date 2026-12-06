import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import http from 'http'
import path from 'path'

import { ScoutRunner, type ScoutRunnerInfo } from '../../src/core/scout-runner.js'
import { liveScoutWorker, loadScoutItems, scoutToken } from '../../src/core/scout.js'
import type { AxiomConfig } from '../../src/config/index.js'

function request(
  port: number,
  options: { path?: string; method?: string; host?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: options.path ?? '/',
        method: options.method ?? 'GET',
        headers: { ...(options.host ? { Host: options.host } : {}), ...options.headers },
      },
      (res) => {
        let body = ''
        res.on('data', (chunk: Buffer) => (body += chunk.toString()))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
      },
    )
    req.on('error', reject)
    req.end()
  })
}

function scaffoldConfig(): { root: string; config: AxiomConfig } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-scout-host-'))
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

describe('Scout listener Host check (DNS rebinding)', () => {
  let root: string
  let runner: ScoutRunner
  let info: ScoutRunnerInfo

  beforeAll(async () => {
    const scaffolded = scaffoldConfig()
    root = scaffolded.root
    runner = new ScoutRunner(scaffolded.config, { port: 0, host: '127.0.0.1', ingest: false, pollMs: 60_000 })
    info = await runner.start()
  })

  afterAll(async () => {
    await runner.stop()
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('rejects a rebinding host on every route, token or not', async () => {
    const token = scoutToken(root)
    for (const host of ['evil.example', `evil.example:${info.port}`, 'localhost.evil.example', '10.0.0.5', 'exa mple']) {
      const health = await request(info.port, { path: '/healthz', host })
      expect(health.status, host).toBe(403)
      const queue = await request(info.port, {
        path: '/queue',
        host,
        headers: { 'X-Scout-Token': token },
      })
      expect(queue.status, host).toBe(403)
      const preflight = await request(info.port, { path: '/share', method: 'OPTIONS', host })
      expect(preflight.status, host).toBe(403)
    }
    expect(loadScoutItems(root)).toHaveLength(0)
  })

  it('accepts 127.0.0.1, localhost and [::1], with and without a port', async () => {
    for (const host of [
      '127.0.0.1',
      `127.0.0.1:${info.port}`,
      'localhost',
      `localhost:${info.port}`,
      `LOCALHOST:${info.port}`,
      '[::1]',
      `[::1]:${info.port}`,
    ]) {
      const res = await request(info.port, { path: '/healthz', host })
      expect(res.status, host).toBe(200)
    }
  })

  it('still answers the CORS preflight for an allowed host', async () => {
    const res = await request(info.port, {
      path: '/share',
      method: 'OPTIONS',
      host: `localhost:${info.port}`,
      headers: {
        Origin: 'https://example.com',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type,x-scout-token',
      },
    })
    expect(res.status).toBe(204)
    expect(res.headers['access-control-allow-origin']).toBe('*')
    expect(res.headers['access-control-allow-headers']).toContain('X-Scout-Token')
    expect(res.headers['access-control-allow-methods']).toContain('POST')
  })

  it('keeps /healthz to non-sensitive fields', async () => {
    const res = await request(info.port, { path: '/healthz' })
    const body = JSON.parse(res.body) as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(['mention', 'name', 'ok', 'pending', 'version'])
    expect(body['ok']).toBe(true)
    expect(typeof body['version']).toBe('string')
    expect(res.body).not.toContain(root)
    expect(res.body).not.toContain(scoutToken(root))
  })
})

describe('Scout listener bound to all interfaces', () => {
  it('does not apply the Host check (LAN clients use the LAN address)', async () => {
    const { root, config } = scaffoldConfig()
    const runner = new ScoutRunner(config, { port: 0, host: '0.0.0.0', ingest: false, pollMs: 60_000 })
    const info = await runner.start()
    try {
      const lan = await request(info.port, { path: '/healthz', host: `192.168.1.20:${info.port}` })
      expect(lan.status).toBe(200)
      const named = await request(info.port, { path: '/healthz', host: 'laptop.local' })
      expect(named.status).toBe(200)
    } finally {
      await runner.stop()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('Scout listener', () => {
  let root: string
  let config: AxiomConfig
  let runner: ScoutRunner
  let info: ScoutRunnerInfo

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-scout-runner-'))
    fs.mkdirSync(path.join(root, 'wiki/pages/concepts'), { recursive: true })
    fs.mkdirSync(path.join(root, 'raw'), { recursive: true })
    fs.writeFileSync(path.join(root, 'wiki/log.md'), '# Wiki Log\n')
    fs.writeFileSync(
      path.join(root, 'wiki/pages/concepts/logic.md'),
      '---\ntitle: "Logic"\nsummary: "Valid inference"\ntags: [logic]\ncategory: concepts\nupdatedAt: "2026-01-01"\n---\n\nLogic.\n',
    )
    config = {
      wikiDir: root,
      rawDir: path.join(root, 'raw'),
      provider: 'openai',
      apiKey: 'test',
      model: 'gpt-4o-mini',
      rerank: { provider: 'none' },
    } as unknown as AxiomConfig

    runner = new ScoutRunner(config, { port: 0, host: '127.0.0.1', ingest: false, pollMs: 60_000 })
    info = await runner.start()
  })

  afterAll(async () => {
    await runner.stop()
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('reports health without a token', async () => {
    const res = await fetch(`${info.url}/healthz`)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({ ok: true, name: 'Scout', mention: '@scout' })
  })

  it('rejects a share without the token', async () => {
    const res = await fetch(`${info.url}/share`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/no-token' }),
    })
    expect(res.status).toBe(401)
    expect(loadScoutItems(root)).toHaveLength(0)
  })

  it('queues a share with the token and drains it', async () => {
    const token = scoutToken(root)
    const res = await fetch(`${info.url}/text`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Scout-Token': token },
      body: JSON.stringify({ text: 'A shared thought #read-later' }),
    })
    expect(res.status).toBe(202)
    const body = await res.json()
    expect(body.added).toHaveLength(1)
    expect(body.parsed.tags).toEqual(['read-later'])

    const queue = await fetch(`${info.url}/queue?token=${encodeURIComponent(token)}`)
    expect(queue.status).toBe(200)
    const queued = await queue.json()
    expect(queued.items).toHaveLength(1)

    // The listener schedules a drain after the response.
    let item = loadScoutItems(root)[0]
    for (let attempt = 0; attempt < 60 && item?.status !== 'done'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      item = loadScoutItems(root)[0]
    }
    expect(item?.status).toBe('done')
    expect(item?.result?.inbox).toMatch(/^inbox\//)
  })

  it('accepts a note as a plain-text body', async () => {
    const token = scoutToken(root)
    const res = await fetch(`${info.url}/share`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', 'X-Scout-Token': token },
      body: 'A plain body note #plain',
    })
    expect(res.status).toBe(202)
    const body = await res.json()
    expect(body.added[0]?.kind).toBe('text')
    expect(body.parsed.tags).toEqual(['plain'])
  })

  it('writes a live heartbeat and clears it on stop', async () => {
    expect(liveScoutWorker(root)).toMatchObject({ pid: process.pid, port: info.port })
    const token = scoutToken(root)
    await runner.stop()
    expect(liveScoutWorker(root)).toBeNull()

    // Restart so afterAll has something to close.
    runner = new ScoutRunner(config, { port: 0, host: '127.0.0.1', ingest: false, pollMs: 60_000 })
    info = await runner.start()
    expect(token).toBe(scoutToken(root))
  })
})
