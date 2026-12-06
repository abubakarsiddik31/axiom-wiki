/**
 * End-to-end runner for the Axiom Wiki web UI, driven by Portolan QA.
 *
 *   pnpm e2e                 build if dist/ is stale, seed, serve, run every case
 *   pnpm e2e --suite read    run one suite (read | write)
 *   pnpm e2e --case wiki/overview
 *   pnpm e2e --serve         seed and serve only; Ctrl+C to stop (for authoring)
 *   pnpm e2e --no-build      never rebuild, fail if dist/ is missing
 *   pnpm e2e --keep          keep the temp directory for inspection
 *
 * Isolation: the server runs with HOME and the XDG dirs pointed into a temp
 * directory and a local `axiom/config.json`, so the `conf` global store is never
 * read or written. The real global config file is hashed before and after and
 * the run fails if it changed.
 *
 * Environment: E2E_PORT (default 17170, must match .portolan/config.json),
 * E2E_KEEP=1, CHROME_PATH.
 */
import { spawn, spawnSync, type ChildProcess } from 'child_process'
import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'

import { FIXTURE, resetRevisitFixture, seedProject } from './seed.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const PORT = Number(process.env['E2E_PORT'] ?? 17170)
const BASE_URL = `http://127.0.0.1:${PORT}`
const SUITES = ['read', 'write'] as const

interface Args {
  suites: string[]
  cases: string[]
  serveOnly: boolean
  build: boolean
  keep: boolean
  repeat: number
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    suites: [],
    cases: [],
    serveOnly: false,
    build: true,
    keep: process.env['E2E_KEEP'] === '1',
    repeat: 1,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--suite') args.suites.push(argv[++i] ?? '')
    else if (arg === '--case') args.cases.push(argv[++i] ?? '')
    else if (arg === '--serve') args.serveOnly = true
    else if (arg === '--no-build') args.build = false
    else if (arg === '--keep') args.keep = true
    else if (arg === '--repeat') args.repeat = Number(argv[++i] ?? 1)
    else if (arg === '--') continue
    else {
      process.stderr.write(`unknown argument: ${arg}\n`)
      process.exit(2)
    }
  }
  return args
}

const log = (message: string) => process.stdout.write(`[e2e] ${message}\n`)

// ── Build freshness ─────────────────────────────────────────────────────────

function newestMtime(target: string, skip: (name: string) => boolean): number {
  if (!fs.existsSync(target)) return 0
  const stat = fs.statSync(target)
  if (!stat.isDirectory()) return stat.mtimeMs
  let newest = stat.mtimeMs
  for (const entry of fs.readdirSync(target)) {
    if (skip(entry)) continue
    newest = Math.max(newest, newestMtime(path.join(target, entry), skip))
  }
  return newest
}

function distIsStale(): string | null {
  const cli = path.join(ROOT, 'dist/bin/axiom-wiki.js')
  const web = path.join(ROOT, 'dist/web/index.html')
  if (!fs.existsSync(cli)) return 'dist/bin/axiom-wiki.js is missing'
  if (!fs.existsSync(web)) return 'dist/web/index.html is missing'
  const skip = (name: string) => name === 'node_modules' || name === 'dist' || name.startsWith('.')
  const cliBuilt = fs.statSync(cli).mtimeMs
  const webBuilt = fs.statSync(web).mtimeMs
  const backend = Math.max(newestMtime(path.join(ROOT, 'src'), skip), newestMtime(path.join(ROOT, 'bin'), skip))
  const frontend = newestMtime(path.join(ROOT, 'apps/web/src'), skip)
  if (backend > cliBuilt) return 'backend sources are newer than dist/'
  if (frontend > webBuilt) return 'frontend sources are newer than dist/web'
  return null
}

function ensureBuilt(allowBuild: boolean): void {
  const stale = distIsStale()
  if (!stale) return
  if (!allowBuild) {
    throw new Error(`dist/ is out of date (${stale}). Run \`pnpm build:all\` first.`)
  }
  log(`${stale}; running pnpm build:all`)
  const result = spawnSync('pnpm', ['build:all'], { cwd: ROOT, stdio: 'inherit' })
  if (result.status !== 0) throw new Error('pnpm build:all failed')
}

// ── Real-config guard ───────────────────────────────────────────────────────

/** Where `conf` would store the real global config for this user. */
function realConfigPaths(): string[] {
  const home = os.homedir()
  return [
    path.join(home, 'Library/Preferences/axiom-wiki-nodejs/config.json'),
    path.join(home, '.config/axiom-wiki-nodejs/config.json'),
    path.join(home, 'AppData/Roaming/axiom-wiki-nodejs/Config/config.json'),
  ]
}

function fingerprint(file: string): string {
  if (!fs.existsSync(file)) return 'absent'
  const stat = fs.statSync(file)
  const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  return `${hash}:${stat.mtimeMs}`
}

function snapshotRealConfig(): Map<string, string> {
  return new Map(realConfigPaths().map((file) => [file, fingerprint(file)]))
}

function assertRealConfigUntouched(before: Map<string, string>): void {
  for (const [file, was] of before) {
    const now = fingerprint(file)
    if (now !== was) throw new Error(`the real Axiom config changed during the run: ${file}`)
  }
  log('real Axiom global config untouched')
}

// ── Server ──────────────────────────────────────────────────────────────────

async function waitForHealth(url: string, server: ChildProcess, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (server.exitCode !== null) throw new Error(`serve exited early with code ${server.exitCode}`)
    try {
      const res = await fetch(`${url}/healthz`)
      if (res.ok) return
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  throw new Error(`${url}/healthz did not answer within ${timeoutMs}ms`)
}

async function assertPortFree(): Promise<void> {
  try {
    await fetch(`${BASE_URL}/healthz`)
  } catch {
    return
  }
  throw new Error(`port ${PORT} is already serving something; stop it or set E2E_PORT`)
}

function startServer(projectDir: string, homeDir: string, serverLog: string): ChildProcess {
  const out = fs.openSync(serverLog, 'a')
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    XDG_DATA_HOME: path.join(homeDir, '.local/share'),
    XDG_CACHE_HOME: path.join(homeDir, '.cache'),
    APPDATA: path.join(homeDir, 'AppData/Roaming'),
    AXIOM_MODELS_DIR: path.join(homeDir, 'models'),
    NO_COLOR: '1',
  }
  for (const key of ['GOOGLE_GENERATIVE_AI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'COHERE_API_KEY']) {
    delete env[key]
  }
  return spawn(
    process.execPath,
    [path.join(ROOT, 'dist/bin/axiom-wiki.js'), 'serve', '--allow-write', '--port', String(PORT), '--host', '127.0.0.1'],
    { cwd: projectDir, env, stdio: ['ignore', out, out] },
  )
}

async function stopServer(server: ChildProcess | undefined): Promise<void> {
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

// ── Portolan ────────────────────────────────────────────────────────────────

interface CaseResult {
  case_id: string
  status: string
  duration_ms?: number
  fail_code?: string
  fail_reason?: string
  fail_step?: number
  evidence_dir?: string
}

function portolan(args: string[], capture = false): { status: number; stdout: string } {
  const result = spawnSync('portolan', args, {
    cwd: ROOT,
    encoding: 'utf-8',
    stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.error) throw new Error(`could not run portolan: ${result.error.message}. Install it with npm i -g @abubakarsiddiik/portolan`)
  return { status: result.status ?? 1, stdout: result.stdout ?? '' }
}

function runPortolanSelection(selection: string[], repeat: number): { results: CaseResult[]; ok: boolean; runId: string } {
  const args = ['qa', 'run', ...selection, '--allow-unverified', '--base-url', BASE_URL, '--json']
  if (repeat > 1) args.push('--repeat', String(repeat))
  const { status, stdout } = portolan(args, true)
  let parsed: any
  try {
    parsed = JSON.parse(stdout)
  } catch {
    throw new Error(`portolan qa run did not return JSON (exit ${status}):\n${stdout.slice(0, 2000)}`)
  }
  const body = parsed.result ?? parsed
  const results: CaseResult[] = body.cases ?? body.results ?? []
  return { results, ok: status === 0, runId: String(body.run_id ?? body.id ?? '') }
}

function printTable(results: CaseResult[]): void {
  const width = Math.max(8, ...results.map((r) => r.case_id.length))
  process.stdout.write(`\n${'case'.padEnd(width)}  status  ms\n`)
  for (const r of results) {
    const extra = r.status === 'pass' ? '' : `  ${r.fail_code ?? ''} step ${r.fail_step ?? '?'}: ${r.fail_reason ?? ''}`
    process.stdout.write(`${r.case_id.padEnd(width)}  ${r.status.padEnd(6)}  ${String(r.duration_ms ?? '').padStart(5)}${extra}\n`)
  }
  const failed = results.filter((r) => r.status !== 'pass').length
  process.stdout.write(`\n${results.length - failed}/${results.length} passed\n`)
}

// ── Revisit fixture reset ───────────────────────────────────────────────────

/**
 * The Revisit cases rate, snooze and pause pages in a queue every case shares,
 * so each write case starts from the seeded schedule again. The schedule lives
 * in page frontmatter; this rewrites it and waits until the server's cache has
 * picked the change up.
 */
async function resetRevisit(wikiDir: string): Promise<void> {
  resetRevisitFixture(wikiDir)
  const want = FIXTURE.revisit
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE_URL}/api/v1/revisit`)
      const plan = (await res.json()) as { dueCount: number; scheduled: number; pausedCount: number }
      if (plan.dueCount === want.due && plan.scheduled === want.scheduled && plan.pausedCount === want.paused) return
    } catch {
      /* keep polling */
    }
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  throw new Error('the server did not pick up the reset revisit schedule within 15s')
}

/** Case ids under one suite directory, from the spec files. */
function caseIdsOf(suite: string): string[] {
  const dir = path.join(ROOT, '.portolan/qa/cases', suite)
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => `${suite}/${name.slice(0, -'.json'.length)}`)
}

// ── Main ────────────────────────────────────────────────────────────────────

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2))
  ensureBuilt(args.build)
  await assertPortFree()

  const realBefore = snapshotRealConfig()
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-e2e-'))
  const homeDir = path.join(tempRoot, 'home')
  const projectDir = path.join(tempRoot, 'project')
  const serverLog = path.join(tempRoot, 'serve.log')
  fs.mkdirSync(homeDir, { recursive: true })
  log(`temp root ${tempRoot}`)

  let server: ChildProcess | undefined
  let exitCode = 1
  const cleanup = async () => {
    await stopServer(server)
    if (args.keep) log(`kept ${tempRoot}`)
    else fs.rmSync(tempRoot, { recursive: true, force: true })
  }
  const onSignal = () => {
    void cleanup().finally(() => process.exit(130))
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  try {
    const seeded = await seedProject(projectDir)
    log(`seeded ${seeded.pages} pages`)

    server = startServer(projectDir, homeDir, serverLog)
    await waitForHealth(BASE_URL, server, 20_000)
    log(`serving ${BASE_URL} (write mode)`)

    if (args.serveOnly) {
      log('serve-only: press Ctrl+C to stop')
      await new Promise<void>(() => {})
    }

    // Reconcile the case files with the local database first; a fresh clone has
    // no database, so every case is a draft until it is synced (hence
    // --allow-unverified below). `portolan qa doctor` is not run here: its
    // integrity check warns after a clean sync in portolan 0.5.0.
    portolan(['qa', 'sync'], true)

    // Read cases run as one selection. Write cases mutate the shared wiki, so
    // each one runs alone after the revisit schedule is put back.
    const suites = args.suites.length > 0 ? args.suites : [...SUITES]
    const plan: Array<{ selection: string[]; reset: boolean }> = []
    if (args.cases.length > 0) {
      for (const id of args.cases) plan.push({ selection: ['--case', id], reset: id.startsWith('write/') })
    } else {
      for (const suite of suites) {
        if (suite === 'write') {
          for (const id of caseIdsOf('write')) plan.push({ selection: ['--case', id], reset: true })
        } else {
          plan.push({ selection: ['--suite', suite], reset: false })
        }
      }
    }

    const all: CaseResult[] = []
    let ok = true
    for (const step of plan) {
      if (step.reset) await resetRevisit(path.join(projectDir, 'axiom'))
      const run = runPortolanSelection(step.selection, args.repeat)
      all.push(...run.results)
      ok = ok && run.ok
      if (!run.ok) log(`selection ${step.selection.join(' ')} failed (run ${run.runId})`)
    }
    printTable(all)
    if (all.length === 0) {
      log('no cases ran')
      ok = false
    }
    // A case file that did not run must fail the run, not shrink it. Portolan
    // marks a case orphaned when its file was missing during an earlier sync
    // (for example after switching branches) and keeps it orphaned when the
    // file comes back, so those cases are skipped without any error. Deleting
    // .portolan/state/qa.db resets that.
    const expected = args.cases.length > 0 ? args.cases : suites.flatMap((suite) => caseIdsOf(suite))
    const ran = new Set(all.map((r) => r.case_id))
    const notRun = expected.filter((id) => !ran.has(id))
    if (notRun.length > 0) {
      log(`${notRun.length} case file(s) did not run: ${notRun.join(', ')}`)
      log('Portolan may have marked them orphaned in an earlier sync; delete .portolan/state/qa.db and rerun')
      ok = false
    }
    exitCode = ok && all.every((r) => r.status === 'pass') ? 0 : 1
    if (exitCode !== 0) {
      const tail = fs.existsSync(serverLog) ? fs.readFileSync(serverLog, 'utf-8').split('\n').slice(-15).join('\n') : ''
      log(`server log tail:\n${tail}`)
    }
  } catch (error) {
    process.stderr.write(`[e2e] ${error instanceof Error ? error.message : String(error)}\n`)
    exitCode = 1
  } finally {
    await cleanup()
  }

  try {
    assertRealConfigUntouched(realBefore)
  } catch (error) {
    process.stderr.write(`[e2e] ${error instanceof Error ? error.message : String(error)}\n`)
    exitCode = 1
  }
  return exitCode
}

process.exit(await main())
