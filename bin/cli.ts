import { Command } from 'commander'
import path from 'path'
import { hasConfig, getLocalConfigError, missingConfigMessage } from '../src/config/index.js'
import { renderApp } from '../src/cli/index.js'
import { startMcpServer } from '../src/mcp/server.js'
import { VERSION } from '../src/version.js'
import { createAxiomAgent } from '../src/agent/index.js'
import { getConfig } from '../src/config/index.js'
import type { RerankConfig } from '../src/config/index.js'
import { openUrlInBrowser, runAuthCommand } from '../src/auth/command.js'
import { startServer } from '../src/server/index.js'
import { buildServeOptions } from '../src/server/serve-options.js'

function requireConfig() {
  if (!hasConfig()) {
    console.error(missingConfigMessage())
    process.exit(1)
  }
}

/** Commander collector for repeatable options (`--url a --url b`). */
function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value]
}

const program = new Command()
  .name('axiom-wiki')
  .description('The wiki that maintains itself.')
  .version(VERSION)

program
  .command('auth [subcommand]')
  .description('Authenticate providers (OpenAI first: auth openai, auth status, auth logout openai)')
  .option('--api-key <key>', 'Set API key non-interactively')
  .option('--activate', 'Switch active provider/model to OpenAI after auth')
  .option('--oauth', 'Use OAuth flow instead of API key')
  .option('--no-open', 'Do not auto-open browser in OAuth mode')
  .option('--client-id <id>', 'OAuth client ID override (or AXIOM_OPENAI_OAUTH_CLIENT_ID)')
  .option('--auth-url <url>', 'OAuth authorization URL override (or AXIOM_OPENAI_OAUTH_AUTH_URL)')
  .option('--token-url <url>', 'OAuth token URL override (or AXIOM_OPENAI_OAUTH_TOKEN_URL)')
  .option('--issuer <url>', 'OAuth issuer URL for OIDC discovery (optional)')
  .option('--scope <scope>', 'OAuth scope override (or AXIOM_OPENAI_OAUTH_SCOPE)')
  .option('--redirect-port <port>', 'OAuth localhost callback port override (or AXIOM_OPENAI_OAUTH_PORT)')
  .action(async (subcommand?: string, opts?: {
    apiKey?: string
    activate?: boolean
    oauth?: boolean
    open?: boolean
    clientId?: string
    authUrl?: string
    tokenUrl?: string
    issuer?: string
    scope?: string
    redirectPort?: string
  }) => {
    await runAuthCommand(subcommand, {
      ...opts,
      noOpen: opts?.open === false,
    })
  })

program
  .command('init')
  .description('First-time setup wizard')
  .action(() => renderApp({ name: 'init' }))

program
  .command('ingest [file-or-url]')
  .description('Ingest a file or URL, or scan raw/ for new files')
  .option('--interactive', 'Enable interactive ingest mode')
  .option('--lang <code>', 'Preferred transcript language for YouTube URLs (default: en)')
  .action((file: string | undefined, opts: { interactive?: boolean; lang?: string }) => {
    requireConfig()
    renderApp({ name: 'ingest', file, interactive: opts.interactive, lang: opts.lang })
  })

program
  .command('import [paths...]')
  .description('Bulk import files, folders, or URL lists into raw/ and compile them')
  .option('--url <url>', 'a URL to clip (repeatable)', collect, [] as string[])
  .option('--from <file>', 'read URLs from a .txt, .csv, .json, or bookmarks .html file (repeatable)', collect, [] as string[])
  .option('--include-media', 'include PDFs and images found inside folders')
  .option('--move', 'move files into raw/ instead of copying them')
  .option('--no-ingest', 'stage sources without compiling them')
  .option('--dry-run', 'print the plan and stop')
  .option('--context <text>', 'extra framing passed to the ingest prompt')
  .option('--limit <n>', 'maximum URLs per run', '200')
  .option('--file-limit <n>', 'maximum files per run', '2000')
  .option('--json', 'print the plan or run result as JSON')
  .action(async (paths: string[], opts: {
    url?: string[]
    from?: string[]
    includeMedia?: boolean
    move?: boolean
    ingest?: boolean
    dryRun?: boolean
    context?: string
    limit?: string
    fileLimit?: string
    json?: boolean
  }) => {
    requireConfig()
    const config = getConfig()
    if (!config) return

    const { formatImportPlan, planImport, runImport } = await import('../src/core/import.js')
    const urlLimit = Number.parseInt(opts.limit ?? '200', 10)
    const fileLimit = Number.parseInt(opts.fileLimit ?? '2000', 10)

    const request = {
      paths,
      urls: opts.url ?? [],
      from: opts.from ?? [],
      includeMedia: Boolean(opts.includeMedia),
      move: Boolean(opts.move),
      urlLimit: Number.isFinite(urlLimit) ? urlLimit : undefined,
      fileLimit: Number.isFinite(fileLimit) ? fileLimit : undefined,
    }

    if (paths.length === 0 && request.urls.length === 0 && request.from.length === 0) {
      console.error('Give me paths, --url, or --from. Run `axiom-wiki import --help` for shapes.')
      process.exit(1)
    }

    try {
      if (opts.dryRun) {
        const plan = planImport(config, request)
        if (opts.json) {
          console.log(JSON.stringify(plan, null, 2))
        } else {
          console.log(formatImportPlan(plan))
          console.log('')
          console.log(
            plan.ready === 0
              ? 'Nothing to import.'
              : `Run without --dry-run to import ${plan.ready} source${plan.ready === 1 ? '' : 's'}.`,
          )
        }
        return
      }

      const result = await runImport(
        config,
        { ...request, ingest: opts.ingest !== false, context: opts.context },
        { onStatus: opts.json ? undefined : (line) => console.log(line) },
      )

      if (opts.json) {
        console.log(JSON.stringify(result, null, 2))
      } else {
        console.log('')
        console.log(formatImportPlan(result.plan))
        console.log('')
        const ok = result.staged.filter((entry) => entry.ok)
        const failed = result.staged.filter((entry) => !entry.ok)
        console.log(
          `Imported ${ok.length} source${ok.length === 1 ? '' : 's'}${failed.length ? `, ${failed.length} failed` : ''}.`,
        )
        for (const entry of failed.slice(0, 10)) {
          console.log(`  ! ${entry.item.kind === 'file' ? entry.item.label : entry.item.source} — ${entry.error}`)
        }
        if (result.ingest) console.log(result.ingest.summary)
        else if (ok.length > 0) console.log('Staged only. Run `axiom-wiki ingest` when you are ready.')
      }

      if (result.staged.length > 0 && result.staged.every((entry) => !entry.ok)) process.exit(1)
    } catch (err: unknown) {
      console.error('Import failed:', err instanceof Error ? err.message : String(err))
      process.exit(1)
    }
  })

program
  .command('query [question]')
  .description('Interactive conversation against your wiki (saved as a thread)')
  .option('-f, --forensic', 'Enable strict forensic grounded mode (zero trained knowledge)')
  .option('-g, --grounded', 'Alias for --forensic')
  .option('-t, --thread <id>', 'Resume a saved conversation')
  .action(async (question?: string, opts?: { forensic?: boolean; grounded?: boolean; thread?: string }) => {
    requireConfig()
    const config = getConfig()
    if (!config) return
    const forensic = Boolean(opts?.forensic || opts?.grounded)

    if (opts?.thread) {
      const { loadThread } = await import('../src/core/threads.js')
      if (!loadThread(config.wikiDir, opts.thread)) {
        console.error(`No conversation “${opts.thread}”. Run: axiom-wiki threads`)
        process.exit(1)
      }
    }

    renderApp({ name: 'query', prefill: question, forensic, threadId: opts?.thread })
  })

program
  .command('threads')
  .description('List, read, or delete saved conversations')
  .option('--show <id>', 'print one conversation as Markdown')
  .option('--delete <id>', 'delete a conversation')
  .option('--new', 'start a new conversation and print its id')
  .option('--json', 'print JSON')
  .action(async (opts: { show?: string; delete?: string; new?: boolean; json?: boolean }) => {
    requireConfig()
    const config = getConfig()
    if (!config) return
    const { createThread, deleteThread, listThreads, loadThread, threadMarkdown } = await import(
      '../src/core/threads.js'
    )

    if (opts.new) {
      const thread = createThread(config.wikiDir)
      console.log(opts.json ? JSON.stringify(thread, null, 2) : thread.id)
      return
    }

    if (opts.delete) {
      if (!deleteThread(config.wikiDir, opts.delete)) {
        console.error(`No conversation “${opts.delete}”.`)
        process.exit(1)
      }
      console.log(`Deleted ${opts.delete}.`)
      return
    }

    if (opts.show) {
      const thread = loadThread(config.wikiDir, opts.show)
      if (!thread) {
        console.error(`No conversation “${opts.show}”.`)
        process.exit(1)
      }
      console.log(threadMarkdown(thread))
      return
    }

    const threads = listThreads(config.wikiDir)
    if (opts.json) {
      console.log(JSON.stringify({ threads }, null, 2))
      return
    }
    if (threads.length === 0) {
      console.log('No saved conversations. Start one with: axiom-wiki query')
      return
    }
    for (const thread of threads) {
      console.log(
        `${thread.id}  ${thread.title}  (${thread.messageCount} msgs, ${thread.updatedAt.slice(0, 10)})`,
      )
    }
    console.log('')
    console.log('Resume with: axiom-wiki query --thread <id>')
  })

program
  .command('model')
  .description('Switch LLM provider or model')
  .action(() => renderApp({ name: 'model' }))

program
  .command('status')
  .description('Show wiki statistics')
  .action(() => {
    requireConfig()
    renderApp({ name: 'status' })
  })

program
  .command('serve')
  .description('Serve the wiki as a local web UI with a read-only JSON API')
  .option('-p, --port <port>', 'port to listen on', '1717')
  .option('--host <host>', 'host to bind (use 0.0.0.0 to expose on the LAN)', '127.0.0.1')
  .option('--open', 'open the browser after starting')
  .option('--allow-write', 'enable ingest, source management, query, and reindex actions (loopback only)')
  .option('--maintain-interval <minutes>', 'run a maintenance pass every N minutes (requires --allow-write)')
  .option('--scout', 'also run the always-on Scout intake listener (@scout)')
  .option('--scout-port <port>', 'port for the Scout listener', '1719')
  .action(async (opts: {
    port: string
    host: string
    open?: boolean
    allowWrite?: boolean
    maintainInterval?: string
    scout?: boolean
    scoutPort?: string
  }) => {
    requireConfig()
    const config = getConfig()
    if (!config) return
    try {
      await startServer(
        buildServeOptions(config, {
          port: opts.port,
          host: opts.host,
          open: opts.open,
          allowWrite: opts.allowWrite,
          maintainInterval: opts.maintainInterval,
          scout: opts.scout,
          scoutPort: opts.scoutPort,
        }),
      )
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err))
      process.exit(1)
    }
  })

program
  .command('scout')
  .description('Always-on intake: hand the wiki a link or note, tag it @scout')
  .option('--status', 'show the queue, the worker, and recent items')
  .option('--share <value>', 'queue a URL or a note and exit')
  .option('--text <text>', 'extra text for --share, or a note on its own')
  .option('--file <path>', 'queue a file to ingest')
  .option('--tags <tags>', 'comma-separated tags to apply')
  .option('--once', 'drain the queue once and exit')
  .option('--no-ingest', 'clip links into raw/ but do not compile them')
  .option('--port <port>', 'listener port', '1719')
  .option('--host <host>', 'listener host (0.0.0.0 to accept LAN shares)', '127.0.0.1')
  .option('--limit <n>', 'maximum items per drain', '5')
  .option('--json', 'print JSON')
  .action(async (opts: {
    status?: boolean
    share?: string
    text?: string
    file?: string
    tags?: string
    once?: boolean
    ingest?: boolean
    port: string
    host: string
    limit: string
    json?: boolean
  }) => {
    requireConfig()
    const config = getConfig()
    if (!config) return
    const {
      DEFAULT_SCOUT_PORT,
      SCOUT_DROP_DIR,
      SCOUT_MENTION,
      drainScout,
      liveScoutWorker,
      loadScoutItems,
      publicScoutItem,
      queueShare,
      scanScoutDrop,
      scoutSummary,
      scoutToken,
    } = await import('../src/core/scout.js')

    const tags = opts.tags
      ? opts.tags.split(',').map((tag) => tag.trim()).filter(Boolean)
      : undefined
    const wantsShare = Boolean(opts.share || opts.text || opts.file)

    if (wantsShare) {
      const value = opts.share?.trim() ?? ''
      const isUrl = /^(https?:\/\/|www\.)/i.test(value)
      const outcome = queueShare(config.wikiDir, {
        ...(isUrl ? { url: value } : value ? { text: value } : {}),
        ...(opts.text ? { text: opts.text } : {}),
        ...(opts.file ? { file: opts.file } : {}),
        tags,
        source: 'cli',
      })

      if (opts.json) {
        console.log(JSON.stringify(outcome, null, 2))
      } else {
        for (const item of outcome.added) {
          console.log(`Queued ${item.kind}: ${item.url ?? item.file ?? (item.text ?? '').slice(0, 80)}`)
        }
        for (const item of outcome.duplicates) {
          console.log(`Already queued or ingested: ${item.url ?? item.id}`)
        }
        if (outcome.added.length > 0) {
          console.log(
            opts.once
              ? 'Draining now…'
              : 'Run `axiom-wiki scout --once` to process it, or keep the listener running.',
          )
        }
        if (outcome.parsed.tags.length > 0) console.log(`Tags: ${outcome.parsed.tags.join(', ')}`)
      }
      if (!opts.once) return
    }

    if (opts.status) {
      const summary = scoutSummary(config.wikiDir)
      const worker = liveScoutWorker(config.wikiDir)
      const items = loadScoutItems(config.wikiDir).slice(-25).reverse()
      if (opts.json) {
        console.log(JSON.stringify({ summary, worker, items: items.map(publicScoutItem) }, null, 2))
        return
      }
      console.log(`${summary.name} (${summary.mention})`)
      console.log(
        `  queued ${summary.pending} · running ${summary.running} · done ${summary.done} · failed ${summary.failed}`,
      )
      console.log(
        worker
          ? `  listening: http://${worker.host}:${worker.port} (pid ${worker.pid}, heartbeat ${worker.heartbeatAt})`
          : '  listener: not running',
      )
      if (items.length === 0) console.log('  queue is empty')
      for (const item of items) {
        const label = item.url ?? item.file ?? (item.text ?? '').replace(/\s+/g, ' ').slice(0, 70)
        const itemTags = item.tags.length > 0 ? ` #${item.tags.join(' #')}` : ''
        const step = item.phase ? `:${item.phase}` : ''
        const reason = item.lastError ?? (item.phase ? item.message : undefined)
        console.log(`  [${item.status}${step}] ${label}${itemTags}${reason ? ` — ${reason}` : ''}`)
      }
      return
    }

    if (opts.once) {
      const dropped = scanScoutDrop(config.wikiDir)
      const result = await drainScout(config, {
        ingest: opts.ingest !== false,
        limit: Number(opts.limit) || 5,
        onStatus: opts.json ? undefined : (line) => console.log(line),
      })
      if (opts.json) {
        console.log(JSON.stringify({ dropped: dropped.length, ...result }, null, 2))
      } else {
        if (result.busy) console.log(result.reason ?? 'Another drain is running.')
        console.log(
          `Processed ${result.processed.length}, failed ${result.failed}, ${result.remaining} left.`,
        )
      }
      return
    }

    const { ScoutRunner } = await import('../src/core/scout-runner.js')
    const runner = new ScoutRunner(config, {
      port: Number(opts.port) || DEFAULT_SCOUT_PORT,
      host: opts.host,
      ingest: opts.ingest !== false,
      onStatus: (line) => {
        if (!opts.json) console.log(`[scout] ${line}`)
      },
    })

    try {
      const info = await runner.start()
      const token = scoutToken(config.wikiDir)
      if (opts.json) {
        console.log(JSON.stringify({ ...info, token, dropDir: SCOUT_DROP_DIR }, null, 2))
      } else {
        console.log(`Scout is listening on ${info.url}`)
        if (info.lanUrl) console.log(`  lan:    ${info.lanUrl}  (share from your phone)`)
        console.log(`  share:  POST ${info.url}/share   {"url":"https://…","tags":["read-later"]}`)
        console.log(`  text:   POST ${info.url}/text    {"text":"a thread #tag ${SCOUT_MENTION}"}`)
        console.log(`  queue:  GET  ${info.url}/queue?token=…`)
        console.log(`  token:  ${token}`)
        console.log(`  drop:   ${config.wikiDir}/${SCOUT_DROP_DIR}/`)
        console.log('')
        console.log(`curl -X POST ${info.url}/share \\`)
        console.log(`  -H "X-Scout-Token: ${token}" -H 'Content-Type: application/json' \\`)
        console.log(`  -d '{"url":"https://youtu.be/dQw4w9WgXcQ","tags":["read-later"]}'`)
        console.log('')
        console.log('Ctrl+C to stop. The queue survives restarts; `axiom-wiki scout --once` drains it.')
      }

      const shutdown = () => {
        void runner.stop().then(() => process.exit(0))
      }
      process.once('SIGINT', shutdown)
      process.once('SIGTERM', shutdown)
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err))
      process.exit(1)
    }
  })

program
  .command('graph')
  .description('Visualize the wiki page graph')
  .action(() => {
    requireConfig()
    renderApp({ name: 'graph' })
  })

program
  .command('lint')
  .description('Check wiki health and forensic citation proofs')
  .option('--forensic', 'Run deterministic forensic citation audit (zero hallucinated citations)')
  .option('--strict', 'Strict mode: fail on uncited paragraphs or unlisted frontmatter')
  .action(async (opts: { forensic?: boolean; strict?: boolean }) => {
    requireConfig()
    const config = getConfig()!
    if (opts.forensic || opts.strict || config.forensicCitations) {
      const { verifyCitations, formatCitationAuditReport } = await import('../src/core/citations.js')
      console.log('Running forensic citation audit...\n')
      const report = await verifyCitations(config.wikiDir, {
        strict: Boolean(opts.strict),
        requireLocators: Boolean(opts.strict),
      })
      console.log(formatCitationAuditReport(report))
      if (!report.passed) {
        process.exit(1)
      }
      return
    }
    const agent = createAxiomAgent(config)
    console.log('Running wiki lint...\n')
    try {
      const result = await agent.generate([{
        role: 'user',
        content: 'Run a full lint check on the wiki. Report all issues found including citation verification.',
      }])
      console.log(result.text)
    } catch (err: unknown) {
      console.error('Lint failed:', err instanceof Error ? err.message : String(err))
      process.exit(1)
    }
  })

program
  .command('maintain')
  .description('Plan or apply deterministic maintenance (summaries, orphan links, duplicates)')
  .option('--apply', 'write the safe fixes instead of printing the plan')
  .option('--json', 'print the plan or run result as JSON')
  .option('--limit <n>', 'maximum fixes per category', '25')
  .option('--no-summaries', 'skip summary backfill')
  .option('--no-links', 'skip orphan adoption')
  .option('--no-duplicates', 'skip duplicate proposals')
  .option('--no-dead-links', 'skip dead-link reporting')
  .option('--no-tags', 'skip untagged-page reporting')
  .option('--stubs', 'create stub pages for safe dead links (apply only)')
  .option('--refresh-stale', 'rewrite summaries with no overlap with the body (apply only)')
  .action(async (opts: {
    apply?: boolean
    json?: boolean
    limit?: string
    summaries?: boolean
    links?: boolean
    duplicates?: boolean
    deadLinks?: boolean
    tags?: boolean
    stubs?: boolean
    refreshStale?: boolean
  }) => {
    requireConfig()
    const config = getConfig()!
    const { runMaintenance, formatMaintenancePlan } = await import('../src/core/maintenance.js')
    const limit = Number.parseInt(opts.limit ?? '25', 10)
    try {
      const result = await runMaintenance(config, {
        apply: Boolean(opts.apply),
        limit: Number.isFinite(limit) ? limit : 25,
        summaries: opts.summaries,
        links: opts.links,
        duplicates: opts.duplicates,
        deadLinks: opts.deadLinks,
        tags: opts.tags,
        createStubs: Boolean(opts.stubs),
        refreshStale: Boolean(opts.refreshStale),
        obsidianCompat: Boolean(config.obsidianCompat),
      })

      if (result.status === 'busy') {
        console.error(
          `Another operation is running${result.pid ? ` (pid ${result.pid})` : ''}. Try again when it finishes.`,
        )
        process.exit(1)
      }

      if (opts.json) {
        console.log(JSON.stringify(result, null, 2))
        return
      }

      console.log(formatMaintenancePlan(result.plan))
      if (!opts.apply) {
        console.log('')
        console.log('Run with --apply to write the safe fixes.')
        return
      }

      const applied = result.applied
      const changed = applied
        ? applied.summaries + applied.staleSummaries + applied.links + applied.stubs
        : 0
      console.log('')
      if (changed === 0) {
        console.log('Nothing to do — the wiki is already tidy.')
        return
      }
      console.log(
        `Applied: ${applied?.summaries ?? 0} summaries, ` +
          `${applied?.staleSummaries ?? 0} stale refreshes, ` +
          `${applied?.links ?? 0} links, ${applied?.stubs ?? 0} stubs.`,
      )
      console.log(result.committed ? 'Changes committed.' : 'Changes written (not committed).')
    } catch (err: unknown) {
      console.error('Maintenance failed:', err instanceof Error ? err.message : String(err))
      process.exit(1)
    }
  })

program
  .command('revisit [action] [page] [arg]')
  .description('Pages due for another look: list, digest, rate, snooze, enroll, pause, resume')
  .option('--digest', 'print a short Markdown digest of what is due')
  .option('--json', 'print JSON instead of text')
  .option('--limit <n>', 'most pages to list (default: the daily limit)')
  .option('--days <n>', 'days until the first revisit when enrolling (default 1)')
  .addHelpText(
    'after',
    `
Actions:
  (none)                         list what is due
  rate <page> <again|good|easy>  record a review and schedule the next one
  snooze <page> <days>           push the due date out
  enroll <page> [--days <n>]     start reminding yourself about a page
  unenroll <page>                stop
  pause <page> | resume <page>   hide a page from the queue, or bring it back`,
  )
  .action(async (
    action: string | undefined,
    pageArg: string | undefined,
    arg: string | undefined,
    opts: { digest?: boolean; json?: boolean; limit?: string; days?: string },
  ) => {
    requireConfig()
    const config = getConfig()!
    const revisit = await import('../src/core/revisit.js')
    const fail = (message: string): never => {
      console.error(message)
      process.exit(1)
    }
    const parseCount = (value: string | undefined, label: string): number | undefined => {
      if (value === undefined) return undefined
      const parsed = Number(value)
      if (!Number.isInteger(parsed) || parsed < 1) return fail(`${label} must be a whole number, 1 or more.`)
      return parsed
    }

    try {
      const today = revisit.localDate()

      if (!action || action === 'list' || action === 'digest') {
        const limit = parseCount(opts.limit, '--limit')
        const plan = revisit.planRevisit(config.wikiDir, today, {
          limit: limit ?? revisit.resolveRevisitConfig(config).dailyLimit,
          rawDir: config.rawDir,
        })
        if (opts.digest || action === 'digest') {
          console.log(revisit.renderRevisitDigest(plan, { format: opts.json ? 'json' : 'markdown' }).trimEnd())
        } else if (opts.json) {
          console.log(JSON.stringify(plan, null, 2))
        } else {
          console.log(revisit.formatRevisitPlan(plan))
        }
        return
      }

      const ops = ['rate', 'snooze', 'enroll', 'unenroll', 'pause', 'resume']
      if (!ops.includes(action)) {
        return fail(`Unknown action “${action}”. Use one of: ${ops.join(', ')}.`)
      }
      if (!pageArg) {
        const extra = action === 'rate' ? ' <again|good|easy>' : action === 'snooze' ? ' <days>' : ''
        return fail(`Usage: axiom-wiki revisit ${action} <page>${extra}`)
      }

      const resolved = revisit.resolveRevisitPageId(config.wikiDir, pageArg)
      if ('error' in resolved) return fail(resolved.error)
      const { id } = resolved

      let op: import('../src/core/revisit.js').RevisitOp
      if (action === 'rate') {
        if (!arg || !(revisit.REVISIT_RATINGS as readonly string[]).includes(arg)) {
          return fail('Rate with one of: again, good, easy.')
        }
        op = { type: 'rate', id, rating: arg as import('../src/core/revisit.js').RevisitRating }
      } else if (action === 'snooze') {
        const days = parseCount(arg, 'Snooze days')
        if (days === undefined) return fail('Usage: axiom-wiki revisit snooze <page> <days>')
        op = { type: 'snooze', id, days }
      } else if (action === 'enroll') {
        op = { type: 'enroll', id, days: parseCount(opts.days, '--days') }
      } else {
        op = { type: action as 'unenroll' | 'pause' | 'resume', id }
      }

      const result = await revisit.runRevisit(config, op, { today })
      if (result.status === 'busy') {
        return fail(`Another operation is running${result.pid ? ` (pid ${result.pid})` : ''}. Try again when it finishes.`)
      }
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2))
        return
      }
      const state = result.state
      if (!result.changed) {
        console.log(`No change: ${id} ${state ? 'already matches' : 'was not scheduled'}.`)
      } else if (!state) {
        console.log(`${id} will no longer be scheduled for revisit.`)
      } else if (state.paused) {
        console.log(`Paused ${id}.`)
      } else {
        console.log(`${id}: next revisit ${state.next} (every ${state.interval} day${state.interval === 1 ? '' : 's'}, reviewed ${state.count}×).`)
      }
    } catch (err: unknown) {
      return fail(`Revisit failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  })

program
  .command('export')
  .description('Export the wiki as a static HTML site')
  .option('-o, --out <dir>', 'output directory', 'axiom-site')
  .option('--title <title>', 'site title shown in the header and page titles')
  .option('--base-url <url>', 'canonical base URL (enables sitemap and social tags)')
  .option('--no-graph', 'omit the graph page')
  .option('--no-search', 'omit the search page and index')
  .option('--force', 'overwrite a non-empty output directory')
  .option('--open', 'open the exported site in a browser')
  .action(async (opts: {
    out?: string
    title?: string
    baseUrl?: string
    graph?: boolean
    search?: boolean
    force?: boolean
    open?: boolean
  }) => {
    requireConfig()
    const config = getConfig()!
    const { exportSite } = await import('../src/core/export.js')
    try {
      const result = exportSite(config.wikiDir, {
        outDir: path.resolve(opts.out ?? 'axiom-site'),
        title: opts.title,
        baseUrl: opts.baseUrl,
        graph: opts.graph,
        search: opts.search,
        force: opts.force,
      })
      const size = result.bytes >= 1024 * 1024
        ? `${(result.bytes / (1024 * 1024)).toFixed(1)} MB`
        : `${Math.max(1, Math.round(result.bytes / 1024))} KB`
      console.log(`Exported ${result.pages} pages to ${result.outDir}`)
      console.log(
        `  ${Object.keys(result.categories).length} categories · ${result.media} media · ` +
          `${result.deadLinks} dead links · ${size}`,
      )
      if (result.excludedInbox > 0) {
        console.log(`  ${result.excludedInbox} inbox note(s) left out of the public site`)
      }
      const indexPath = path.join(result.outDir, 'index.html')
      console.log(`  Open: ${indexPath}`)
      if (opts.open) openUrlInBrowser(indexPath)
    } catch (err: unknown) {
      console.error('Export failed:', err instanceof Error ? err.message : String(err))
      process.exit(1)
    }
  })

program
  .command('rerank')
  .description('Configure, download, or test the candidate reranker')
  .option('--status', 'show the effective reranker settings')
  .option('--setup', 'download and cache the configured local model')
  .option('--test <query>', 'rerank a few pages for a query')
  .option('--provider <provider>', 'none | local | llm | cohere')
  .option('--model <model>', 'local model id or preset key (fast, balanced, multilingual); Cohere model id')
  .option('--top-n <n>', 'seeds kept after reranking')
  .option('--candidates <n>', 'candidates fetched before reranking')
  .option('--api-key <key>', 'Cohere API key')
  .option('--clear-api-key', 'remove the stored Cohere key')
  .option('--json', 'print JSON')
  .action(async (opts: {
    status?: boolean
    setup?: boolean
    test?: string
    provider?: string
    model?: string
    topN?: string
    candidates?: string
    apiKey?: string
    clearApiKey?: boolean
    json?: boolean
  }) => {
    requireConfig()
    const config = getConfig()!
    const {
      DEFAULT_RERANK_MODEL,
      RERANK_PRESETS,
      describeRerankConfig,
      localModelStatus,
      presetForKey,
      rerankCandidates,
      resolveRerankConfig,
      setupLocalReranker,
    } = await import('../src/core/rerank.js')
    const { setConfig } = await import('../src/config/index.js')

    const hasSave = Boolean(
      opts.provider || opts.model || opts.topN || opts.candidates || opts.apiKey || opts.clearApiKey,
    )

    if (hasSave) {
      const provider = (opts.provider ?? config.rerank?.provider ?? 'local') as RerankConfig['provider']
      if (!['none', 'local', 'llm', 'cohere'].includes(provider)) {
        console.error('Provider must be one of: none, local, llm, cohere.')
        process.exit(1)
      }
      const topN = opts.topN ? Number.parseInt(opts.topN, 10) : undefined
      const candidates = opts.candidates ? Number.parseInt(opts.candidates, 10) : undefined
      const rerank: RerankConfig = {
        provider,
        ...(opts.model ? { model: opts.model } : {}),
        ...(topN !== undefined && Number.isFinite(topN) ? { topN } : {}),
        ...(candidates !== undefined && Number.isFinite(candidates) ? { candidates } : {}),
        ...(opts.clearApiKey
          ? {}
          : opts.apiKey
            ? { apiKey: opts.apiKey }
            : config.rerank?.apiKey
              ? { apiKey: config.rerank.apiKey }
              : {}),
      }
      const resolved = resolveRerankConfig({ ...config, rerank })
      rerank.topN = resolved.topN
      rerank.candidates = resolved.candidates
      setConfig({ rerank })
      config.rerank = rerank
      if (!opts.json) {
        console.log(
          `Reranker: ${resolved.provider}${resolved.model ? ` · ${resolved.model}` : ''} · ` +
            `top ${resolved.topN} of ${resolved.candidates}`,
        )
      }
    }

    if (opts.setup) {
      const resolved = resolveRerankConfig(config)
      const requested =
        opts.model || (resolved.provider === 'local' ? resolved.model : DEFAULT_RERANK_MODEL)
      const model = presetForKey(requested)?.id ?? requested
      console.log(`Preparing ${model}…`)
      let result: Awaited<ReturnType<typeof setupLocalReranker>>
      try {
        result = await setupLocalReranker(model, (message) => console.log(message))
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err))
        process.exit(1)
      }
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2))
      } else {
        console.log(`Ready: ${result.ready ? 'yes' : 'no'} (${result.path})`)
      }
    }

    if (opts.test) {
      const { searchWiki } = await import('../src/core/search.js')
      const results = await searchWiki(config.wikiDir, opts.test, { limit: 6, config })
      const candidates = results.map((result) => ({
        id: result.path.replace(/^wiki\/pages\//, '').replace(/\.md$/, ''),
        title: result.title,
        summary: result.summary,
        text: result.excerpt,
        sectionTitle: result.sectionTitle,
      }))
      if (candidates.length === 0) {
        candidates.push(
          {
            id: 'sample/logic',
            title: 'Logic',
            summary: 'The study of valid inference.',
            text: 'Logic is the study of valid inference and the rules of reasoning.',
            sectionTitle: undefined,
          },
          {
            id: 'sample/bananas',
            title: 'Bananas',
            summary: 'A fruit.',
            text: 'Bananas are yellow and grow in bunches.',
            sectionTitle: undefined,
          },
        )
      }
      const outcome = await rerankCandidates(config, opts.test, candidates, { allowDownload: false })
      if (opts.json) {
        console.log(JSON.stringify(outcome, null, 2))
      } else {
        console.log(
          `Reranker: ${outcome.provider}${outcome.model ? ` · ${outcome.model}` : ''} ` +
            `(${outcome.used ? 'used' : 'fallback'}, ${outcome.latencyMs}ms)`,
        )
        if (!outcome.used && outcome.reason) console.log(`  reason: ${outcome.reason}`)
        outcome.candidates.forEach((candidate, index) => {
          console.log(`  ${index + 1}. ${candidate.title} (${(candidate.score ?? 0).toFixed(3)})`)
        })
      }
    }

    if (opts.status || (!hasSave && !opts.setup && !opts.test)) {
      const described = describeRerankConfig(config)
      if (opts.json) {
        console.log(JSON.stringify(described, null, 2))
      } else {
        console.log(`Reranker: ${described.provider}`)
        if (described.model) console.log(`  model: ${described.model}`)
        console.log(`  keep: ${described.topN} seeds from ${described.candidates} candidates`)
        if (described.provider === 'cohere') {
          console.log(`  Cohere key: ${described.hasApiKey ? 'configured' : 'missing'}`)
        }
        console.log('  local models:')
        for (const preset of RERANK_PRESETS) {
          const status = localModelStatus(preset.id)
          console.log(
            `    ${preset.key.padEnd(12)} ${preset.label} · ${preset.sizeMb} MB · ` +
              `${status.ready ? 'cached' : 'not downloaded'}`,
          )
        }
      }
    }
  })

program
  .command('watch')
  .description('Watch raw/ for new files and auto-ingest them')
  .action(() => {
    requireConfig()
    renderApp({ name: 'watch' })
  })

program
  .command('clip [url]')
  .description('Clip a URL and save it to raw/ for ingest')
  .option('--lang <code>', 'Preferred transcript language for YouTube URLs (default: en)')
  .action((url?: string, opts?: { lang?: string }) => {
    requireConfig()
    renderApp({ name: 'clip', url, lang: opts?.lang })
  })

program
  .command('sources')
  .description('List and manage ingested sources')
  .action(() => {
    requireConfig()
    renderApp({ name: 'sources' })
  })

program
  .command('review')
  .description('Review and resolve wiki contradictions')
  .action(() => {
    requireConfig()
    renderApp({ name: 'review' })
  })

program
  .command('autowiki')
  .alias('map')
  .description('Auto-generate wiki from a project folder')
  .action(() => {
    requireConfig()
    renderApp({ name: 'map' })
  })

program
  .command('sync')
  .description('Update wiki pages for recent codebase changes')
  .action(() => {
    requireConfig()
    renderApp({ name: 'sync' })
  })

program
  .command('start')
  .description('Start MCP server and open home menu')
  .action(() => {
    requireConfig()
    // MCP server uses stdio transport — render home screen alongside it
    renderApp({ name: 'home' })
  })

program
  .command('mcp')
  .description('Start MCP server only (for Claude Code / Cursor)')
  .action(async () => {
    requireConfig()
    await startMcpServer()
    // No Ink — process stays alive serving MCP requests via stdio
  })

program
  .command('setup-agent')
  .description('Add axiom-wiki instructions to agent config files (CLAUDE.md, AGENTS.md, etc.)')
  .action(() => {
    renderApp({ name: 'setup-agent' })
  })

program
  .command('embed')
  .description('Manage semantic search embeddings')
  .option('--setup', 'Setup embedding provider')
  .option('--reindex', 'Re-index all wiki pages')
  .option('--status', 'Show embedding status')
  .action((opts: { setup?: boolean; reindex?: boolean; status?: boolean }) => {
    requireConfig()
    renderApp({ name: 'embed', ...opts })
  })

// No command given → home menu
program.action(() => {
  if (hasConfig()) {
    renderApp({ name: 'home' })
  } else if (getLocalConfigError()) {
    console.error(missingConfigMessage())
    process.exit(1)
  } else {
    console.log('Welcome to Axiom Wiki.')
    console.log('Run axiom-wiki init to get started.')
  }
})

program.parse()
