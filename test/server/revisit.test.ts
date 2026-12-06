import { describe, it, expect, afterAll, beforeAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { Server } from 'http'

import { startServer } from '../../src/server/index.js'
import { releaseLock } from '../../src/core/lock.js'
import { actionRequiresWrite } from '../../src/server/actions.js'
import { addDays, localDate } from '../../src/core/revisit.js'
import type { AxiomConfig } from '../../src/config/index.js'

const PAST = '2020-01-01'
const FUTURE = '2099-01-01'

function page(title: string, extra: string, body = 'Body.'): string {
  return `---\ntitle: "${title}"\nsummary: "About ${title}."\ntags: [video]\ncategory: sources\nsources: [talk.md]\nupdatedAt: "2026-01-01"\n${extra}---\n\n${body}\n`
}

function scaffold(): { wikiDir: string; config: AxiomConfig } {
  const wikiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-revisit-api-'))
  const pages = path.join(wikiDir, 'wiki', 'pages', 'sources')
  fs.mkdirSync(pages, { recursive: true })
  fs.mkdirSync(path.join(wikiDir, 'raw'), { recursive: true })
  fs.writeFileSync(path.join(wikiDir, 'wiki', 'log.md'), '# Wiki Log\n')
  fs.writeFileSync(
    path.join(wikiDir, 'raw', 'talk.md'),
    '---\nsource_url: https://www.youtube.com/watch?v=dQw4w9WgXcQ\n---\nTranscript',
  )

  fs.writeFileSync(
    path.join(pages, 'due.md'),
    page(
      'Due talk',
      `revisit:\n  next: "${PAST}"\n  interval: 3\n  count: 1\n`,
      '## My notes\n\n- [0:42](https://youtu.be/dQw4w9WgXcQ?t=42) the key idea\n\n<script>alert(1)</script> and <img src=x onerror=alert(2)>\n',
    ),
  )
  fs.writeFileSync(pages + '/later.md', page('Later talk', `revisit:\n  next: "${FUTURE}"\n  interval: 30\n  count: 4\n`))
  fs.writeFileSync(pages + '/plain.md', page('Plain page', ''))
  fs.writeFileSync(pages + '/broken.md', page('Broken schedule', 'revisit:\n  next: whenever\n'))

  return {
    wikiDir,
    config: {
      wikiDir,
      rawDir: path.join(wikiDir, 'raw'),
      provider: 'openai',
      apiKey: 'secret-key',
      model: 'gpt-4o-mini',
      rerank: { provider: 'none' },
    } as unknown as AxiomConfig,
  }
}

async function boot(config: AxiomConfig, allowWrite: boolean, saveConfig?: (cfg: Partial<AxiomConfig>) => void) {
  const server = await startServer({ config, port: 0, host: '127.0.0.1', quiet: true, staticDir: false, allowWrite, saveConfig })
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  return { server, base: `http://127.0.0.1:${port}` }
}

describe('revisit API in read-only mode', () => {
  const { wikiDir, config } = scaffold()
  let server: Server
  let base = ''

  beforeAll(async () => {
    ;({ server, base } = await boot(config, false))
  })

  afterAll(() => {
    server.close()
    fs.rmSync(wikiDir, { recursive: true, force: true })
  })

  it('serves the queue without write mode', async () => {
    const res = await fetch(`${base}/api/v1/revisit`)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.today).toBe(localDate())
    expect(body).toMatchObject({ dueCount: 1, overdueCount: 1, upcomingCount: 1, pausedCount: 0, scheduled: 2, autoEnroll: true, dailyLimit: 10 })
    expect(body.due).toHaveLength(1)
    expect(body.due[0]).toMatchObject({
      id: 'sources/due',
      title: 'Due talk',
      status: 'overdue',
      count: 1,
      source: { kind: 'youtube', jumpUrl: 'https://youtu.be/dQw4w9WgXcQ?t=42' },
    })
    expect(body.due[0].daysOverdue).toBeGreaterThan(1000)
    expect(body.upcoming.map((item: { id: string }) => item.id)).toEqual(['sources/later'])
  })

  it('renders the notes through the sanitiser', async () => {
    const body = await (await fetch(`${base}/api/v1/revisit`)).json()
    const html: string = body.due[0].notesHtml
    expect(html).toContain('the key idea')
    expect(html).toContain('href="https://youtu.be/dQw4w9WgXcQ?t=42"')
    expect(html).not.toMatch(/<script/i)
    expect(html).not.toMatch(/onerror/i)
  })

  it('honours a limit and ignores nonsense', async () => {
    expect((await (await fetch(`${base}/api/v1/revisit?limit=1`)).json()).dailyLimit).toBe(1)
    expect((await fetch(`${base}/api/v1/revisit?limit=abc`)).status).toBe(200)
  })

  it('puts the due count on the overview and the schedule on the page', async () => {
    const overview = await (await fetch(`${base}/api/v1/overview`)).json()
    expect(overview.revisitDue).toBe(1)
    const pageBody = await (await fetch(`${base}/api/v1/pages/sources/later`)).json()
    expect(pageBody.revisit).toMatchObject({ next: FUTURE, interval: 30, count: 4, status: 'upcoming' })
    const plain = await (await fetch(`${base}/api/v1/pages/sources/plain`)).json()
    expect(plain.revisit).toBeNull()
    const broken = await (await fetch(`${base}/api/v1/pages/sources/broken`)).json()
    expect(broken.revisit).toBeNull()
  })

  it('reports revisit settings in config', async () => {
    const body = await (await fetch(`${base}/api/v1/config`)).json()
    expect(body.revisit).toEqual({ autoEnroll: true, dailyLimit: 10 })
  })

  it('refuses every write action', async () => {
    for (const action of ['rate', 'snooze', 'pause', 'resume', 'enroll', 'unenroll']) {
      const res = await fetch(`${base}/api/v1/actions/revisit/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Axiom-Write': '1' },
        body: JSON.stringify({ id: 'sources/due', rating: 'good', days: 2 }),
      })
      expect(res.status).toBe(403)
    }
    expect(fs.readFileSync(path.join(wikiDir, 'wiki/pages/sources/due.md'), 'utf-8')).toContain(`next: "${PAST}"`)
  })
})

describe('revisit write actions', () => {
  const { wikiDir, config } = scaffold()
  const saved: Array<Partial<AxiomConfig>> = []
  let server: Server
  let base = ''

  beforeAll(async () => {
    ;({ server, base } = await boot(config, true, (cfg) => saved.push(cfg)))
  })

  afterAll(() => {
    releaseLock(wikiDir)
    server.close()
    fs.rmSync(wikiDir, { recursive: true, force: true })
  })

  function post(action: string, body: unknown, headers: Record<string, string> = {}) {
    return fetch(`${base}/api/v1/actions/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Axiom-Write': '1', ...headers },
      body: JSON.stringify(body),
    })
  }

  const queue = async () => (await fetch(`${base}/api/v1/revisit`)).json()

  it('treats every revisit action as a write action', () => {
    for (const action of ['rate', 'snooze', 'pause', 'resume', 'enroll', 'unenroll']) {
      expect(actionRequiresWrite(`revisit/${action}`)).toBe(true)
    }
  })

  it('requires the write header', async () => {
    const res = await fetch(`${base}/api/v1/actions/revisit/rate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'sources/due', rating: 'good' }),
    })
    expect(res.status).toBe(403)
  })

  it('requires a JSON body', async () => {
    const res = await fetch(`${base}/api/v1/actions/revisit/rate`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', 'X-Axiom-Write': '1' },
      body: 'id=sources/due',
    })
    expect(res.status).toBe(400)
  })

  it('rejects bad page ids before touching disk', async () => {
    for (const id of ['../../etc/passwd', 'sources', 'sources/../due', 'Sources/Due', 'sources/due.md', '', 'a/b/c']) {
      const res = await post('revisit/enroll', { id })
      expect(res.status, id).toBe(400)
    }
    expect((await post('revisit/enroll', {})).status).toBe(400)
    expect((await post('revisit/enroll', { id: 7 })).status).toBe(400)
  })

  it('validates ratings and day counts', async () => {
    expect((await post('revisit/rate', { id: 'sources/due', rating: 'great' })).status).toBe(400)
    expect((await post('revisit/rate', { id: 'sources/due' })).status).toBe(400)
    expect((await post('revisit/rate', { id: 'sources/due', rating: 5 })).status).toBe(400)
    for (const days of [0, -1, 1.5, 366, '3', null]) {
      const res = await post('revisit/snooze', { id: 'sources/due', days })
      expect(res.status, String(days)).toBe(400)
    }
    expect((await post('revisit/snooze', { id: 'sources/due' })).status).toBe(400)
    expect((await post('revisit/enroll', { id: 'sources/plain', days: 0 })).status).toBe(400)
    expect((await post('revisit/enroll', { id: 'sources/plain', days: 'x' })).status).toBe(400)
  })

  it('answers 404 for a missing page, 409 for an unscheduled one, and 404 for an unknown action', async () => {
    expect((await post('revisit/rate', { id: 'sources/ghost', rating: 'good' })).status).toBe(404)
    expect((await post('revisit/rate', { id: 'sources/plain', rating: 'good' })).status).toBe(409)
    expect((await post('revisit/snooze', { id: 'sources/plain', days: 2 })).status).toBe(409)
    expect((await post('revisit/bogus', { id: 'sources/plain' })).status).toBe(404)
  })

  it('rates a due page and the queue updates at once', async () => {
    const res = await post('revisit/rate', { id: 'sources/due', rating: 'good' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({ status: 'ok', id: 'sources/due', changed: true })
    expect(body.state).toMatchObject({ interval: 7, count: 2, last: localDate(), next: addDays(localDate(), 7) })

    const after = await queue()
    expect(after.dueCount).toBe(0)
    expect(after.upcoming.map((item: { id: string }) => item.id)).toContain('sources/due')

    const log = fs.readFileSync(path.join(wikiDir, 'wiki/log.md'), 'utf-8')
    expect(log).toMatch(/revisit \| rate good sources\/due/)
    expect(fs.readFileSync(path.join(wikiDir, 'wiki/pages/sources/due.md'), 'utf-8')).toContain('<script>alert(1)</script>')
  })

  it('enrolls, snoozes, pauses, resumes and unenrolls', async () => {
    const enrolled = await (await post('revisit/enroll', { id: 'sources/plain', days: 2 })).json()
    expect(enrolled.state).toMatchObject({ interval: 2, count: 0, next: addDays(localDate(), 2) })

    const again = await (await post('revisit/enroll', { id: 'sources/plain' })).json()
    expect(again.changed).toBe(false)

    const snoozed = await (await post('revisit/snooze', { id: 'sources/plain', days: 9 })).json()
    expect(snoozed.state.next).toBe(addDays(localDate(), 9))

    const paused = await (await post('revisit/pause', { id: 'sources/plain' })).json()
    expect(paused.state.paused).toBe(true)
    expect((await queue()).pausedCount).toBe(1)

    const resumed = await (await post('revisit/resume', { id: 'sources/plain' })).json()
    expect(resumed.state.paused).toBeUndefined()
    expect((await queue()).pausedCount).toBe(0)

    const removed = await (await post('revisit/unenroll', { id: 'sources/plain' })).json()
    expect(removed).toMatchObject({ changed: true, state: null })
    expect(fs.readFileSync(path.join(wikiDir, 'wiki/pages/sources/plain.md'), 'utf-8')).not.toContain('revisit')
  })

  it('returns 409 while the compilation lock is held and writes nothing', async () => {
    const before = fs.readFileSync(path.join(wikiDir, 'wiki/pages/sources/later.md'), 'utf-8')
    fs.writeFileSync(path.join(wikiDir, 'lock'), JSON.stringify({ pid: process.ppid, acquiredAt: new Date().toISOString() }))
    try {
      const res = await post('revisit/rate', { id: 'sources/later', rating: 'easy' })
      expect(res.status).toBe(409)
      expect((await res.json()).error).toMatch(/Another operation is running/)
    } finally {
      releaseLock(wikiDir)
      fs.rmSync(path.join(wikiDir, 'lock'), { force: true })
    }
    expect(fs.readFileSync(path.join(wikiDir, 'wiki/pages/sources/later.md'), 'utf-8')).toBe(before)
  })

  it('saves revisit settings with validation', async () => {
    expect((await post('settings/save', { revisit: { dailyLimit: 0 } })).status).toBe(400)
    expect((await post('settings/save', { revisit: { dailyLimit: 2.5 } })).status).toBe(400)
    expect((await post('settings/save', { revisit: { dailyLimit: 500 } })).status).toBe(400)
    expect((await post('settings/save', { revisit: { autoEnroll: 'yes' } })).status).toBe(400)
    expect((await post('settings/save', { revisit: [] })).status).toBe(400)
    expect(saved).toHaveLength(0)

    const res = await post('settings/save', { revisit: { autoEnroll: false, dailyLimit: 5 } })
    expect(res.status).toBe(200)
    expect((await res.json()).revisit).toEqual({ autoEnroll: false, dailyLimit: 5 })
    expect(saved).toEqual([{ revisit: { autoEnroll: false, dailyLimit: 5 } }])
    expect((await (await fetch(`${base}/api/v1/config`)).json()).revisit).toEqual({ autoEnroll: false, dailyLimit: 5 })
  })
})
