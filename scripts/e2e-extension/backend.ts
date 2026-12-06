/**
 * The Axiom side of the check: a throwaway project, the real `serve` CLI as a
 * child process, and a real Scout listener (ingest off, so no model is needed)
 * running in this process. Nothing here touches a real wiki or config.
 */
import { spawn, type ChildProcess } from 'child_process'
import fs from 'fs'
import net from 'net'
import path from 'path'

import type { AxiomConfig } from '../../src/config/index.js'
import { ScoutRunner } from '../../src/core/scout-runner.js'
import { appendScoutEvent, loadScoutItems, scoutToken, type ScoutItem } from '../../src/core/scout.js'
import { seedProject } from '../e2e/seed.js'

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo
      server.close(() => resolve(port))
    })
  })
}

export async function waitUntil<T>(read: () => T | Promise<T>, done: (value: T) => boolean, timeoutMs: number, what: string): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let value: T
  for (;;) {
    try {
      value = await read()
      if (done(value)) return value
    } catch {
      /* keep waiting */
    }
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 60))
  }
}

export class Backend {
  readonly projectDir: string
  readonly wikiDir: string
  readonly rawDir: string
  serverPort = 0
  scoutPort = 0
  private server: ChildProcess | null = null
  private runner: ScoutRunner | null = null

  constructor(
    private readonly root: string,
    private readonly env: NodeJS.ProcessEnv,
    private readonly serverLog: string,
  ) {
    this.projectDir = path.join(root, 'project')
    this.wikiDir = path.join(this.projectDir, 'axiom')
    this.rawDir = path.join(this.wikiDir, 'raw')
  }

  get webUrl(): string {
    return `http://127.0.0.1:${this.serverPort}`
  }

  get token(): string {
    return scoutToken(this.wikiDir)
  }

  async seed(): Promise<void> {
    await seedProject(this.projectDir)
    this.serverPort = await freePort()
    this.scoutPort = await freePort()
  }

  private config(): AxiomConfig {
    return {
      provider: 'ollama',
      model: 'e2e-fixture-model',
      wikiDir: this.wikiDir,
      rawDir: this.rawDir,
      ollamaBaseUrl: 'http://127.0.0.1:9/v1',
      rerank: { provider: 'none' },
    } as unknown as AxiomConfig
  }

  /** `axiom-wiki serve --allow-write` (read the token over HTTP, as the extension does). */
  async startServer(root: string): Promise<void> {
    if (this.server && this.server.exitCode === null) return
    const out = fs.openSync(this.serverLog, 'a')
    this.server = spawn(
      process.execPath,
      [path.join(root, 'dist/bin/axiom-wiki.js'), 'serve', '--allow-write', '--port', String(this.serverPort), '--host', '127.0.0.1'],
      { cwd: this.projectDir, env: this.env, stdio: ['ignore', out, out] },
    )
    await waitUntil(
      () => fetch(`${this.webUrl}/healthz`).then((res) => res.ok),
      Boolean,
      20_000,
      'the web server to answer /healthz',
    )
  }

  async stopServer(): Promise<void> {
    const server = this.server
    this.server = null
    if (!server || server.exitCode !== null) return
    server.kill('SIGTERM')
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        server.kill('SIGKILL')
        resolve()
      }, 4000)
      server.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  /** A real Scout listener with ingest off: content-bearing shares are written to raw/ and finish without a model. */
  async startScout(): Promise<void> {
    if (this.runner?.running) return
    this.runner = new ScoutRunner(this.config(), {
      port: this.scoutPort,
      host: '127.0.0.1',
      ingest: false,
      drop: false,
      pollMs: 1000,
      webUrl: this.webUrl,
    })
    await this.runner.start()
  }

  async stopScout(): Promise<void> {
    await this.runner?.stop()
    this.runner = null
  }

  async stop(): Promise<void> {
    await this.stopScout()
    await this.stopServer()
  }

  items(): ScoutItem[] {
    return loadScoutItems(this.wikiDir)
  }

  /** Writes the same events the drain would, so a state that a fast drain skips past can be held on screen. */
  event(event: Parameters<typeof appendScoutEvent>[1]): void {
    appendScoutEvent(this.wikiDir, event)
  }

  async drain(): Promise<void> {
    await this.runner?.drainNow()
  }

  rawFiles(): string[] {
    if (!fs.existsSync(this.rawDir)) return []
    return fs.readdirSync(this.rawDir).filter((name) => !name.startsWith('.') && fs.statSync(path.join(this.rawDir, name)).isFile())
  }

  readRaw(name: string): string {
    return fs.readFileSync(path.join(this.rawDir, name), 'utf-8')
  }

  /** The compilation lock, held by this live process: the Scout drain then leaves items queued ("Waiting for another job"). */
  holdWikiLock(): void {
    fs.writeFileSync(path.join(this.wikiDir, 'lock'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }))
  }

  releaseWikiLock(): void {
    fs.rmSync(path.join(this.wikiDir, 'lock'), { force: true })
  }

  /** A cached transcript, so a link-only YouTube share finishes offline (what Axiom would otherwise download). */
  seedYouTubeCache(axiomHome: string, videoId: string, title: string): void {
    const dir = path.join(axiomHome, 'cache', 'youtube')
    fs.mkdirSync(dir, { recursive: true })
    const transcript = {
      videoId,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      title,
      channel: 'Server Cache Channel',
      durationSeconds: 120,
      language: 'en',
      automatic: false,
      segments: [
        { startMs: 0, text: 'Server side cached line one.' },
        { startMs: 8000, text: 'Server side cached line two.' },
      ],
      chapters: [],
    }
    fs.writeFileSync(path.join(dir, `${videoId}.en.json`), JSON.stringify(transcript))
  }

  /** Places a compiled-looking source page so a finished item can point at something real. */
  writeSourcePage(slug: string, title: string): string {
    const dir = path.join(this.wikiDir, 'wiki/pages/sources')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, `${slug}.md`),
      `---\ntitle: "${title}"\nsummary: "Fixture page for the extension check."\ntags: [fixture]\ncategory: sources\nsources: []\nupdatedAt: "2026-01-01"\n---\n\n# ${title}\n\nBody.\n`,
    )
    return `sources/${slug}`
  }
}
