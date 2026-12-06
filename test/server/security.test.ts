import { describe, it, expect, afterAll, beforeAll } from 'vitest'
import fs from 'fs'
import http from 'http'
import os from 'os'
import path from 'path'
import type { Server } from 'http'

import { startServer, isLoopbackHostHeader } from '../../src/server/index.js'
import { ScoutRunner, type ScoutRunnerInfo } from '../../src/core/scout-runner.js'
import { clipUrl, isPrivateAddress } from '../../src/core/clip.js'
import type { AxiomConfig } from '../../src/config/index.js'

/** node:http, because fetch() will not send a hand-built Host header or a bare "//" path. */
function rawRequest(
  port: number,
  options: { path?: string; method?: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: options.path ?? '/',
        method: options.method ?? 'GET',
        headers: options.headers,
      },
      (res) => {
        let body = ''
        res.on('data', (chunk: Buffer) => (body += chunk.toString()))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
      },
    )
    req.on('error', reject)
    req.end(options.body)
  })
}

function makeConfig(root: string): AxiomConfig {
  fs.mkdirSync(path.join(root, 'wiki/pages/concepts'), { recursive: true })
  fs.mkdirSync(path.join(root, 'raw'), { recursive: true })
  fs.writeFileSync(path.join(root, 'wiki/log.md'), '# Wiki Log\n')
  return {
    wikiDir: root,
    rawDir: path.join(root, 'raw'),
    provider: 'openai',
    apiKey: 'test',
    model: 'gpt-4o-mini',
    rerank: { provider: 'none' },
  } as unknown as AxiomConfig
}

describe('serve hardening', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-sec-'))
  const config = makeConfig(root)
  let server: Server
  let port = 0

  beforeAll(async () => {
    server = await startServer({
      config,
      port: 0,
      host: '127.0.0.1',
      quiet: true,
      staticDir: false,
      allowWrite: true,
    })
    const addr = server.address()
    port = typeof addr === 'object' && addr ? addr.port : 0
  })

  afterAll(() => {
    server.close()
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('answers a malformed request target with 400 and stays up', async () => {
    const bad = await rawRequest(port, { path: '//' })
    expect(bad.status).toBe(400)
    const health = await rawRequest(port, { path: '/healthz' })
    expect(health.status).toBe(200)
  })

  it('refuses a non-loopback Host header (DNS rebinding)', async () => {
    const rebound = await rawRequest(port, {
      path: '/api/v1/config',
      headers: { Host: `evil.example:${port}` },
    })
    expect(rebound.status).toBe(403)
    const ok = await rawRequest(port, {
      path: '/api/v1/config',
      headers: { Host: `localhost:${port}` },
    })
    expect(ok.status).toBe(200)
  })

  it('refuses a rebound Host on write actions even with matching Origin', async () => {
    const res = await rawRequest(port, {
      path: '/api/v1/actions/import/plan',
      method: 'POST',
      headers: {
        Host: `evil.example:${port}`,
        Origin: `http://evil.example:${port}`,
        'X-Axiom-Write': '1',
        'Content-Type': 'application/json',
      },
      body: '{"paths":["/etc"]}',
    })
    expect(res.status).toBe(403)
  })

  it('requires a JSON content type on action bodies', async () => {
    const res = await rawRequest(port, {
      path: '/api/v1/actions/lint',
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: '{"mode":"integrity"}',
    })
    expect(res.status).toBe(400)
  })

  it('rejects path-like subtitle languages', async () => {
    const res = await rawRequest(port, {
      path: '/api/v1/actions/clip',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Axiom-Write': '1' },
      body: JSON.stringify({ url: 'https://example.com/', lang: '../../../../tmp/x' }),
    })
    expect(res.status).toBe(400)
  })

  it('sends hardening headers', async () => {
    const res = await rawRequest(port, { path: '/healthz' })
    expect(res.headers['content-security-policy']).toContain("script-src 'self'")
    expect(res.headers['x-content-type-options']).toBe('nosniff')
    expect(res.headers['x-frame-options']).toBe('DENY')
  })
})

describe('isLoopbackHostHeader', () => {
  it('accepts only loopback names, with or without a port', () => {
    for (const host of ['localhost', 'LOCALHOST:1717', '127.0.0.1:1717', '[::1]:1717']) {
      expect(isLoopbackHostHeader(host)).toBe(true)
    }
    for (const host of [undefined, '', 'evil.example', 'localhost.evil.example', '10.0.0.5:1717']) {
      expect(isLoopbackHostHeader(host)).toBe(false)
    }
  })
})

describe('Scout listener hardening', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-sec-scout-'))
  let runner: ScoutRunner
  let info: ScoutRunnerInfo

  beforeAll(async () => {
    runner = new ScoutRunner(makeConfig(root), { port: 0, host: '127.0.0.1', ingest: false, pollMs: 60_000 })
    info = await runner.start()
  })

  afterAll(async () => {
    await runner.stop()
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('survives a malformed Host header and a malformed target', async () => {
    // A loopback listener only answers loopback Host names, so this is refused, not crashed on.
    const badHost = await rawRequest(info.port, { path: '/healthz', headers: { Host: 'exa mple' } })
    expect(badHost.status).toBe(403)
    const badTarget = await rawRequest(info.port, { path: '//' })
    expect([200, 400, 404]).toContain(badTarget.status)
    const health = await rawRequest(info.port, { path: '/healthz' })
    expect(health.status).toBe(200)
  })
})

describe('clip network restrictions', () => {
  it('classifies private, loopback, link-local, and mapped addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) {
      expect(isPrivateAddress(ip), ip).toBe(true)
    }
    for (const ip of ['8.8.8.8', '93.184.216.34', '172.32.0.1', '2606:4700:4700::1111']) {
      expect(isPrivateAddress(ip), ip).toBe(false)
    }
  })

  it('refuses private targets when restrictNetwork is set', async () => {
    const raw = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-sec-clip-'))
    try {
      await expect(
        clipUrl('http://127.0.0.1:9/secret', raw, { restrictNetwork: true }),
      ).rejects.toThrow(/private-network|local address/)
      await expect(
        clipUrl('http://localhost:9/secret', raw, { restrictNetwork: true }),
      ).rejects.toThrow(/local address/)
      expect(fs.readdirSync(raw)).toHaveLength(0)
    } finally {
      fs.rmSync(raw, { recursive: true, force: true })
    }
  })
})
