import { describe, it, expect, afterAll } from 'vitest'
import fs from 'fs'
import net from 'net'
import os from 'os'
import path from 'path'

import { startServer, closeServer, buildServeOptions } from '../../src/server/index.js'
import type { AxiomConfig } from '../../src/config/index.js'

function makeConfig(root: string): AxiomConfig {
  fs.mkdirSync(path.join(root, 'wiki', 'pages', 'concepts'), { recursive: true })
  fs.mkdirSync(path.join(root, 'raw'), { recursive: true })
  fs.writeFileSync(path.join(root, 'wiki', 'log.md'), '# Wiki Log\n')
  return {
    wikiDir: root,
    rawDir: path.join(root, 'raw'),
    provider: 'ollama',
    apiKey: '',
    model: 'test',
    rerank: { provider: 'none' },
  } as unknown as AxiomConfig
}

describe('buildServeOptions', () => {
  const config = { wikiDir: 'w' } as unknown as AxiomConfig

  it('maps CLI strings to numbers', () => {
    const o = buildServeOptions(config, {
      port: '1717',
      host: '127.0.0.1',
      allowWrite: true,
      maintainInterval: '15',
      scout: true,
      scoutPort: '1719',
    })
    expect(o.port).toBe(1717)
    expect(o.maintainIntervalMinutes).toBe(15)
    expect(o.scoutPort).toBe(1719)
    expect(o.allowWrite).toBe(true)
    expect(o.scout).toBe(true)
  })

  it('accepts port 0 (OS-assigned) and leaves unset values undefined', () => {
    const o = buildServeOptions(config, { port: 0 })
    expect(o.port).toBe(0)
    expect(o.maintainIntervalMinutes).toBeUndefined()
    expect(o.scoutPort).toBeUndefined()
  })

  it('rejects out-of-range or non-integer ports', () => {
    expect(() => buildServeOptions(config, { port: '70000' })).toThrow(/--port/)
    expect(() => buildServeOptions(config, { port: 'abc' })).toThrow(/--port/)
    expect(() => buildServeOptions(config, { port: 1.5 })).toThrow(/--port/)
    expect(() => buildServeOptions(config, { scoutPort: -1 })).toThrow(/--scout-port/)
  })

  it('rejects a negative maintenance interval and merges extras last', () => {
    expect(() => buildServeOptions(config, { maintainInterval: '-5' })).toThrow(/--maintain-interval/)
    const o = buildServeOptions(config, { port: 1 }, { quiet: true, staticDir: false })
    expect(o.quiet).toBe(true)
    expect(o.staticDir).toBe(false)
  })
})

describe('startServer embedding', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-embed-'))
  const config = makeConfig(root)

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('rejects instead of exiting the process when the port is taken', async () => {
    const blocker = net.createServer()
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve))
    const port = (blocker.address() as net.AddressInfo).port
    try {
      await expect(
        startServer({ config, port, host: '127.0.0.1', quiet: true, staticDir: false }),
      ).rejects.toThrow(/Failed to start server/)
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()))
    }
  })

  it('reports Scout state and closeServer tears everything down', async () => {
    const states: string[] = []
    const server = await startServer({
      config,
      port: 0,
      host: '127.0.0.1',
      quiet: true,
      staticDir: false,
      scout: true,
      scoutPort: 0,
      onScoutState: (s) => states.push(s.state),
    })
    // Scout starts asynchronously; wait for its heartbeat to settle.
    for (let i = 0; i < 50 && !states.includes('listening'); i += 1) {
      await new Promise((r) => setTimeout(r, 20))
    }
    expect(states).toEqual(['starting', 'listening'])
    const heartbeat = path.join(root, 'scout', 'worker.json')
    expect(fs.existsSync(heartbeat)).toBe(true)

    await closeServer(server)
    expect(server.listening).toBe(false)
    // Scout stopped and removed its heartbeat before closeServer resolved.
    expect(fs.existsSync(heartbeat)).toBe(false)
  })
})
