/**
 * End-to-end check of the Chrome extension in a real Chromium.
 *
 *   pnpm e2e:extension                run every check, headless (--headless=new)
 *   pnpm e2e:extension --headed       show the browser window
 *   pnpm e2e:extension --only <id>    run checks whose id contains <id> (repeatable)
 *   pnpm e2e:extension --keep         keep the temp directory and profile for inspection
 *   pnpm e2e:extension --list         list the checks
 *   pnpm e2e:extension --real-youtube optional extra step: one real YouTube watch page over the network
 *
 * Prerequisite (one time, not part of `pnpm install`): a Chromium that honours
 * --load-extension. Branded Google Chrome 137+ ignores it.
 *
 *   pnpm exec playwright-core install chromium
 *
 * Isolation: HOME, the XDG directories and AXIOM_HOME point into a temp
 * directory for this process and the backend; the browser gets its own
 * throwaway profile; all ports are chosen by the OS; page requests are served
 * from fixtures and anything not on 127.0.0.1 is aborted; the Scout listener's
 * own fetches are refused outside loopback. The real global Axiom config is
 * hashed before and after and the run fails if it changed.
 *
 * Environment: E2E_EXT_OUT (screenshots and traces, default
 * <tmp>/axiom-ext-e2e-out), E2E_KEEP=1.
 */
import { spawnSync } from 'child_process'
import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const EXTENSION_DIR = path.join(ROOT, 'apps/extension')
const REAL_HOME = os.homedir()

interface Args {
  headed: boolean
  keep: boolean
  list: boolean
  realYouTube: boolean
  only: string[]
}

function parseArgs(argv: string[]): Args {
  const args: Args = { headed: false, keep: process.env['E2E_KEEP'] === '1', list: false, realYouTube: false, only: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--headed') args.headed = true
    else if (arg === '--keep') args.keep = true
    else if (arg === '--list') args.list = true
    else if (arg === '--real-youtube') args.realYouTube = true
    else if (arg === '--only') args.only.push(argv[++i] ?? '')
    else if (arg === '--') continue
    else {
      process.stderr.write(`unknown argument: ${arg}\n`)
      process.exit(2)
    }
  }
  return args
}

const log = (message: string) => process.stdout.write(`[e2e-ext] ${message}\n`)

// Where Playwright keeps browsers, resolved before HOME is redirected.
function defaultBrowsersPath(): string {
  if (process.env['PLAYWRIGHT_BROWSERS_PATH']) return process.env['PLAYWRIGHT_BROWSERS_PATH']
  if (process.platform === 'darwin') return path.join(REAL_HOME, 'Library/Caches/ms-playwright')
  if (process.platform === 'win32') return path.join(process.env['LOCALAPPDATA'] ?? path.join(REAL_HOME, 'AppData/Local'), 'ms-playwright')
  return path.join(process.env['XDG_CACHE_HOME'] ?? path.join(REAL_HOME, '.cache'), 'ms-playwright')
}

// ── Real-config guard (same files as scripts/e2e/run.ts) ────────────────────

function realConfigPaths(): string[] {
  return [
    path.join(REAL_HOME, 'Library/Preferences/axiom-wiki-nodejs/config.json'),
    path.join(REAL_HOME, '.config/axiom-wiki-nodejs/config.json'),
    path.join(REAL_HOME, 'AppData/Roaming/axiom-wiki-nodejs/Config/config.json'),
  ]
}

function fingerprint(file: string): string {
  if (!fs.existsSync(file)) return 'absent'
  const stat = fs.statSync(file)
  return `${crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')}:${stat.mtimeMs}`
}

// ── Builds ──────────────────────────────────────────────────────────────────

function newest(target: string): number {
  if (!fs.existsSync(target)) return 0
  const stat = fs.statSync(target)
  if (!stat.isDirectory()) return stat.mtimeMs
  return fs.readdirSync(target).reduce((latest, entry) => (entry === 'node_modules' || entry === 'dist' ? latest : Math.max(latest, newest(path.join(target, entry)))), stat.mtimeMs)
}

function ensureBuilt(): void {
  const cli = path.join(ROOT, 'dist/bin/axiom-wiki.js')
  const backendStale = !fs.existsSync(cli) || Math.max(newest(path.join(ROOT, 'src')), newest(path.join(ROOT, 'bin'))) > fs.statSync(cli).mtimeMs
  if (backendStale) {
    log('dist/ is missing or stale; running pnpm build')
    if (spawnSync('pnpm', ['build'], { cwd: ROOT, stdio: 'inherit' }).status !== 0) throw new Error('pnpm build failed')
  }
  // The extension bundle is cheap to build, so it is always rebuilt: the check must test the current source.
  if (spawnSync('pnpm', ['build:extension'], { cwd: ROOT, stdio: 'inherit' }).status !== 0) throw new Error('pnpm build:extension failed')
}

// ── Main ────────────────────────────────────────────────────────────────────

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2))
  const realBefore = new Map(realConfigPaths().map((file) => [file, fingerprint(file)]))

  const browsersPath = defaultBrowsersPath()
  process.env['PLAYWRIGHT_BROWSERS_PATH'] = browsersPath

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-ext-e2e-'))
  const homeDir = path.join(tempRoot, 'home')
  fs.mkdirSync(homeDir, { recursive: true })
  const axiomHome = path.join(homeDir, '.axiom')
  const outDir = process.env['E2E_EXT_OUT'] ?? path.join(os.tmpdir(), 'axiom-ext-e2e-out')
  fs.mkdirSync(outDir, { recursive: true })
  // Evidence from an earlier run must not be mistaken for this one's.
  for (const name of fs.readdirSync(outDir)) {
    if (/^(failure-.*\.png|trace-.*\.zip)$/.test(name)) fs.rmSync(path.join(outDir, name), { force: true })
  }
  log(`temp root ${tempRoot}; output ${outDir}`)

  // Isolation for this process (the Scout listener runs in it) and for every child.
  const isolated: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    XDG_DATA_HOME: path.join(homeDir, '.local/share'),
    XDG_CACHE_HOME: path.join(homeDir, '.cache'),
    APPDATA: path.join(homeDir, 'AppData/Roaming'),
    AXIOM_HOME: axiomHome,
    AXIOM_MODELS_DIR: path.join(homeDir, 'models'),
    PLAYWRIGHT_BROWSERS_PATH: browsersPath,
    NO_COLOR: '1',
  }
  for (const key of ['GOOGLE_GENERATIVE_AI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'COHERE_API_KEY', 'HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) delete isolated[key]
  Object.assign(process.env, isolated)

  // Anything the Scout listener tries to fetch beyond loopback fails the same way a missing network would.
  const realFetch = globalThis.fetch
  globalThis.fetch = ((input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const host = new URL(url).hostname
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') return Promise.reject(new TypeError(`network disabled in the extension check: ${url}`))
    return realFetch(input, init)
  }) as typeof fetch

  // Name resolution beyond loopback is refused too (the clip guard resolves a host before it fetches).
  const dns = (await import('dns/promises')).default
  const realLookup = dns.lookup.bind(dns)
  ;(dns as any).lookup = (hostname: string, ...rest: any[]) => {
    if (hostname === 'localhost' || /^[\d.:[\]]+$/.test(hostname)) return (realLookup as any)(hostname, ...rest)
    return Promise.reject(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname} (name resolution is disabled in the extension check)`), { code: 'ENOTFOUND' }))
  }

  if (args.list) {
    const { allChecks } = await import('./checks.js')
    for (const check of allChecks) process.stdout.write(`${String(check.area)}  ${check.id}  ${check.title}\n`)
    fs.rmSync(tempRoot, { recursive: true, force: true })
    return 0
  }

  let exitCode = 1
  let backend: import('./backend.js').Backend | undefined
  let launched: import('./browser.js').Launched | undefined
  const cleanup = async () => {
    await launched?.close().catch(() => undefined)
    await backend?.stop().catch(() => undefined)
    if (args.keep) log(`kept ${tempRoot}`)
    else fs.rmSync(tempRoot, { recursive: true, force: true })
  }
  const onSignal = () => void cleanup().finally(() => process.exit(130))
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  try {
    ensureBuilt()
    const { Backend } = await import('./backend.js')
    const { launch, makeShimCopy } = await import('./browser.js')
    const { allChecks } = await import('./checks.js')
    const { recordShares } = await import('./context.js')
    const { WorkerLog } = await import('./cdp.js')

    backend = new Backend(tempRoot, isolated, path.join(tempRoot, 'serve.log'))
    await backend.seed()
    log(`project seeded; web server port ${backend.serverPort}, Scout port ${backend.scoutPort}`)

    const extensionDir = path.join(EXTENSION_DIR, 'dist')
    const shimDir = path.join(tempRoot, 'extension-shim')
    makeShimCopy(extensionDir, shimDir)
    launched = await launch({ extensionDir, shimDir, headed: args.headed, env: isolated })
    log(`Chromium started; extension ${launched.primary.id} (and the e2e shim ${launched.shim.id})`)

    const ctx: import('./context.js').Context = {
      backend,
      br: launched,
      root: ROOT,
      outDir,
      axiomHome,
      primaryLog: new WorkerLog(launched.debugPort, launched.primary.id),
      shares: [],
      workerRequests: [],
    }
    launched.ctx.on('request', (request) => recordShares(ctx, request))

    if (args.realYouTube) {
      const { runRealYouTube } = await import('./real-youtube.js')
      for (const line of await runRealYouTube(ctx)) process.stdout.write(`[real-youtube] ${line}\n`)
      exitCode = 0
    } else {
      await launched.ctx.tracing.start({ screenshots: true, snapshots: true })
      const selected = allChecks.filter((check) => args.only.length === 0 || args.only.some((id) => check.id.includes(id)))
      const results: Array<{ check: import('./context.js').Check; ok: boolean; note: string; ms: number }> = []

      for (const check of selected) {
        const started = Date.now()
        await launched.ctx.tracing.startChunk({ title: check.id })
        process.stdout.write(`[e2e-ext] ${check.id} ...\n`)
        backend.releaseWikiLock()
        try {
          // A check that hangs must fail, not stall the run.
          let timer: NodeJS.Timeout | undefined
          const limit = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error(`the check did not finish within ${check.timeoutMs ?? 90_000}ms`)), check.timeoutMs ?? 90_000)
          })
          const note = (await Promise.race([check.run(ctx), limit]).finally(() => clearTimeout(timer))) ?? ''
          await launched.ctx.tracing.stopChunk()
          results.push({ check, ok: true, note, ms: Date.now() - started })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const trace = path.join(outDir, `trace-${check.id}.zip`)
          await launched.ctx.tracing.stopChunk({ path: trace }).catch(() => undefined)
          for (const [index, page] of launched.ctx.pages().entries()) {
            await page.screenshot({ path: path.join(outDir, `failure-${check.id}-${index}.png`) }).catch(() => undefined)
          }
          results.push({ check, ok: false, note: `${message}\n          trace: ${trace}`, ms: Date.now() - started })
        }
      }
      await launched.ctx.tracing.stop().catch(() => undefined)
      backend.releaseWikiLock()

      // Whatever the worker logged during the whole run.
      await ctx.primaryLog.follow().catch(() => undefined)
      const problems = ctx.primaryLog.problems
      results.push({
        check: { id: 'worker-quiet', area: 1, title: 'the service worker logged no errors during the whole run', run: async () => undefined },
        ok: problems.length === 0,
        note: problems.join('\n          '),
        ms: 0,
      })

      process.stdout.write('\narea  check                      status  ms\n')
      for (const result of results) {
        process.stdout.write(`${String(result.check.area).padEnd(5)} ${result.check.id.padEnd(26)} ${(result.ok ? 'pass' : 'FAIL').padEnd(6)} ${String(result.ms).padStart(6)}  ${result.note.split('\n')[0] ?? ''}\n`)
        if (!result.ok) process.stdout.write(`          ${result.note}\n`)
      }
      const failed = results.filter((result) => !result.ok).length
      process.stdout.write(`\n${results.length - failed}/${results.length} passed\n`)
      exitCode = failed === 0 ? 0 : 1
      if (failed > 0) {
        const serveLog = path.join(tempRoot, 'serve.log')
        if (fs.existsSync(serveLog)) log(`server log tail:\n${fs.readFileSync(serveLog, 'utf-8').split('\n').slice(-10).join('\n')}`)
      }
    }
  } catch (error) {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error)
    process.stderr.write(`[e2e-ext] ${message}\n`)
    if (/Executable doesn't exist|browserType\.launch/.test(message)) {
      process.stderr.write('[e2e-ext] Chromium is not installed. Run once: pnpm exec playwright-core install chromium\n')
    }
    exitCode = 1
  } finally {
    await cleanup()
  }

  for (const [file, was] of realBefore) {
    if (fingerprint(file) !== was) {
      process.stderr.write(`[e2e-ext] the real Axiom config changed during the run: ${file}\n`)
      exitCode = 1
    }
  }
  if (exitCode === 0) log('real Axiom global config untouched')
  return exitCode
}

process.exit(await main())
