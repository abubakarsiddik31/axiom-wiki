# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
pnpm build      # Compile the CLI TypeScript → dist/
pnpm build:web  # Build the React app → dist/web (shipped with the npm package)
pnpm build:all  # Both of the above (what prepublishOnly runs)
pnpm dev        # Watch mode with live reload (tsx watch)
pnpm dev:web    # Vite dev server for apps/web on :1718, proxying /api → :1717
pnpm dev:desktop        # Build and launch the experimental Electron shell (apps/desktop)
pnpm build:desktop      # Compile the shell
pnpm typecheck:desktop  # Type-check the shell (no Electron binary needed)
pnpm build:extension    # Bundle the Chrome extension to apps/extension/dist (load unpacked)
pnpm dev:extension      # Rebuild the extension on change
pnpm typecheck:extension # Type-check the extension
pnpm start      # Run compiled binary (node dist/bin/axiom-wiki.js)
```

Tests: `pnpm test` (Vitest). Type-check with `pnpm build` (strict TypeScript compilation), `pnpm typecheck:web` for the frontend, `pnpm typecheck:desktop` for the desktop shell, and `pnpm typecheck:extension` for the Chrome extension.

**Run `pnpm build` after every backend change and `pnpm typecheck:web` after every frontend change** to catch type errors early. The compiled output in `dist/` is what gets executed; the frontend is served from `dist/web`.

**Update docs after every user-facing change.** The documentation site lives in `docs/src/content/docs/` (Astro + Starlight). When adding or changing commands, features, or wiki structure, update the relevant doc pages under `docs/src/content/docs/commands/`, `docs/src/content/docs/guides/`, or `docs/src/content/docs/reference/`.

Run a specific CLI command in dev mode:
```bash
npx tsx bin/axiom-wiki.ts <command>   # e.g., status, query, ingest
```

## Architecture

Axiom Wiki is an AI-powered CLI wiki tool. The repository is a pnpm workspace: the CLI package lives at the root, the web frontend in `apps/web`, the experimental desktop shell in `apps/desktop`, and the Chrome extension in `apps/extension` (see `pnpm-workspace.yaml`). The system has these main layers:

### Entry & Routing
- **`bin/axiom-wiki.ts`** — Launcher: runs the Node.js version preflight (`src/node-version.ts`, floor 22.13) and then dynamically imports `bin/cli.ts`, so an unsupported Node gets a plain message before heavy modules load. **`bin/cli.ts`** — Commander.js CLI entry point defining the commands (`init`, `ingest`, `import`, `query`, `threads`, `model`, `status`, `graph`, `serve`, `maintain`, `revisit`, `export`, `rerank`, `scout`, `lint`, `watch`, `clip`, `sources`, `review`, `autowiki`, `sync`, `start`, `mcp`, `setup-agent`, `embed`, `auth`). Defaults to the home screen if no command is given.
- **`src/cli/index.tsx`** — Maps command types to Ink screen components (exhaustive type-checked dispatch).

### Web UI Layer (`src/server/` + `apps/web/`)
- **`src/server/index.ts`** — Bare `node:http` server behind `axiom-wiki serve` (`--port`, `--host`, `--open`, `--allow-write`, `--maintain-interval`). Wires `/healthz`, the JSON API, static SPA serving, and the legacy SSR fallback (used only when `dist/web` is absent, e.g. a source checkout). Read-only by default; `--allow-write` is loopback-only and gates mutation routes. `--maintain-interval <minutes>` runs `runMaintenance` on a timer inside the server (requires write mode).
- **`src/server/api.ts`** — JSON API under `/api/v1`: read routes (`overview`, paginated `pages`, page payload, `search`, bounded `graph`, `sources`, `integrity`, `config`, `threads`, a single thread with rendered answer HTML), SSE (`events`, job streams), and `POST /actions/*` / `DELETE /jobs/:id`. Read actions stay available in read-only mode; write actions require `--allow-write` plus `X-Axiom-Write: 1`.
- **`src/server/actions.ts`** — Action router. Validates bodies, restricts web ingest paths to `raw/`, acquires the compilation lock for mutations, and delegates to the same core functions as the CLI (`ingest`, `clipUrl`, `reindexWiki`, `removeSource`, `markForReingest`, citation verification). Actions: `ingest`, `clip`, `query`, `lint`, `context`, `sources/delete`, `sources/reingest`, `embeddings/reindex`, `analysis/save`, `contradiction/resolve`, `watch/start`, `watch/stop`, `page/save`, `page/rename`, `page/merge`, `page/delete`, `page/restore`, `link/insert`, `capture`, `inbox/promote`, `maintain`, `maintain/apply`, `settings/save`, `rerank/setup`, `rerank/test`, `import/plan`, `import/run`, `thread/new`, `thread/ask`, `thread/rename`, `thread/delete`, `thread/save`, `scout/share`, `scout/drain`, `scout/retry`, `scout/remove`, `scout/clear`, `scout/scan`, `revisit/rate`, `revisit/snooze`, `revisit/pause`, `revisit/resume`, `revisit/enroll`, `revisit/unenroll`, `preview`. `GET /api/v1/revisit` is a read route (available in read-only mode) and `overview` carries `revisitDue`.
- **`src/server/watch.ts`** — `WatchController` wraps the CLI's chokidar watcher for `serve`: each dropped file becomes a job, and server shutdown stops the watcher.
- **`src/server/jobs.ts`** — Process-local job registry for long-running actions (`queued/running/succeeded/failed/cancelled`), bounded log lines, cancellation via `AbortController`, and per-job SSE subscribers. Jobs are intentionally non-durable.
- **`src/server/cache.ts`** — `WikiReadCache`: one snapshot per process, invalidated by a debounced chokidar watcher on `wiki/`. Reads are O(1) after the first request; watcher bursts rebuild once and notify `onChange` listeners (SSE).
- **`src/core/snapshot.ts`** — `buildWikiSnapshot`: single pass over `wiki/pages` that returns page metadata, the link graph, and the wiki size, so consumers no longer walk and parse the corpus once each.
- **`src/server/static.ts`** — Serves the built SPA from `dist/web` (or `apps/web/dist`), with hashed-asset caching and `index.html` fallback for client routes. `AXIOM_WEB_DIR` overrides the location.
- **`src/server/render.ts`** — HTML chrome for the legacy SSR fallback (dashboard, page list, page view, search, graph, error pages). The pure Markdown helpers now live in `src/core/markdown.ts` (wiki-link rewriting, citations, heading ids) and the SVG graph in `src/core/graph-svg.ts`; `render.ts` re-exports them so the API and tests keep one import surface.
- **`apps/web/`** — Vite + React + TypeScript + Tailwind SPA (`@axiom-wiki/web`). Routes: overview, pages, inbox, scout, revisit, page view, page editor (`/new`, `/edit/*`), page history (`/history/*`), search, graph, ask + ask threads (`/ask`, `/ask/:threadId`), sources, import, integrity, settings. Styling follows `DESIGN.md`. `vite build` outputs to the root `dist/web` so the npm package (`files: ["dist"]`) ships it. During development, Vite proxies `/api` to a running `axiom-wiki serve` on `:1717`. `WikiEventsProvider` feeds a version counter into `useAsync`, so SSE changes refresh mounted views.

### Desktop Shell (`apps/desktop/`)
- **`apps/desktop/`** (`@axiom-wiki/desktop`, experimental) — a thin Electron shell: window, tray, lifecycle, and nothing else. It runs the Axiom server **in-process** (`startServer` with `buildServeOptions`, `127.0.0.1`, random port, `loopbackOnly`, `allowWrite`, Scout on) and loads the existing SPA from it. There is no second UI, no preload script, and no IPC. `src/main.ts` is the only file that imports Electron; the testable logic is pure and lives in `url-policy.ts` (origin from the bound address, navigation allow-list, hide-on-close), `startup.ts` (argv, config → ready/needs-setup), `scout-status.ts` (tray line), `smoke.ts` (readiness polling), and `pages.ts` (static setup/error pages). Tests are under `test/desktop/`. Security: sandboxed renderer, same-origin navigation only (other http/https links go to `shell.openExternal`), permissions denied by default. `--smoke` boots against a throwaway wiki and exits 0/1 (`pnpm --filter @axiom-wiki/desktop smoke`). Electron 45 downloads its binary on first run, not at install, so CI needs no skip flag; run `pnpm typecheck:desktop` after desktop changes. User docs: `docs/src/content/docs/guides/desktop.md`.
- The shell consumes the root package through its `exports` map (`axiom-wiki/server`, `/config`, `/scout`, `/scout-runner`, `/lock`, `/wiki`, plus `/dist/*` and `/package.json`). `startServer` rejects on a listen error instead of exiting the process, `closeServer(server)` stops the server and everything it started, and `onScoutState` reports the Scout listener to an embedder. Keep the server free of `process.exit` so it stays embeddable.

### Chrome Extension (`apps/extension/`)
- **`apps/extension/`** (`@axiom-wiki/extension`, experimental) — a Manifest V3 extension that saves the current page to Scout. Bundled by `scripts/build.mjs` (esbuild, no minification because page functions are injected by source) into `dist/`; load that folder unpacked. **Only the service worker (`src/background.ts`) talks to the Scout listener** (`127.0.0.1`, token in `X-Scout-Token`); the popup and options page send it validated messages (`lib/messages.ts`: `parseRequest`, `isTrustedSender`, token-touching requests are options-page only). It never calls the main server's actions, only reads `GET /api/v1/scout` once to pair. Pure, tested logic lives in `src/lib/`: `url.ts` (classification, tracking params, private hosts), `share.ts` (the `POST /share` body, limits, anchor/clock), `transcript.ts` (json3/WebVTT, track choice), `capture.ts` (validating untrusted page results, content plan), `status.ts` (tracked items, badge, poll schedule/backoff), `pairing.ts`, `client.ts` (fetch-injected Scout client), `errors.ts`, `settings.ts`, `markdown.ts`. Page access is on demand through `activeTab` + `chrome.scripting.executeScript` (`src/page/inject.ts` functions must stay self-contained; `src/page/article.ts` wraps Readability and is injected only when "send page text" is on); there are no static content scripts and host permissions are `127.0.0.1`/`localhost` only. Everything read from a page is untrusted and re-validated; popup and options text is inserted with text nodes only (a test forbids `innerHTML`). Settings and recent saves live in `chrome.storage.local`, never sync. Tests are under `test/extension/` (including an integration test against a real `ScoutRunner` and `startServer`). User docs: `docs/src/content/docs/guides/chrome-extension.md`.

### CLI/UI Layer (`src/cli/`)
- Built with **Ink 5 + React 18** (React for the terminal).
- **`screens/home.tsx`** — Main interactive REPL shell. Handles slash command autocomplete, keyboard navigation (↑↓ Tab Esc Ctrl+C), and routes to other screens.
- Each other screen (`ingest`, `query`, `init`, `watch`, `clip`, `sources`, `review`, `status`, `model`, `embed`) is a self-contained Ink component.

### Agent Layer (`src/agent/`)
- **`index.ts`** — Creates a Mastra `Agent` with the resolved LLM model, system prompt, and tools.
- **`tools.ts`** — 16 Mastra tools (`read_page`, `write_page`, `list_pages`, `search_wiki`, `update_index`, `append_log`, `ingest_source`, `get_status`, `lint_wiki`, `list_sources`, `get_source`, `remove_source`, `get_contradictions`, `resolve_contradiction`, `verify_citations`, `get_backlinks`).
- **`prompts.ts`** — System prompt defining wiki conventions (page frontmatter schema, category taxonomy, naming rules, cross-reference rules).

### Core/Wiki Layer (`src/core/`)
- **`wiki.ts`** — Atomic wiki I/O: `readPage`, `writePage`, `listPages`, `updateIndex`, `updateMOC`, `appendLog`, `getStatus`. Pages are Markdown with YAML frontmatter parsed by `gray-matter`.
- **`ingest.ts`** — Non-interactive ingest pipeline shared by the web action API: clip URLs, resolve `raw/` changes, pre-flight size/context checks, run the agent, update index/MOC, index pages, append the log, record state, and append usage. Acquires/releases the compilation lock internally.
- **`page-ops.ts`** — Human page operations: `savePage`, `renamePage` (rewrites inbound links + state mappings), `mergePages`, `deletePage`. Filesystem-only; the caller owns the lock and derived-artifact refresh.
- **`links.ts`** — Link intelligence computed on demand from the corpus: `buildLinkIndex`, `findUnlinkedMentions` (mentions that never link), `findRelatedPages` (shared tags/links/co-citations), `rewriteLinksForRename`, and `linkFirstMentionInBody`.
- **`history.ts`** — Per-page git log, historical content, and unified diffs. Uses `execFileSync` with validated revs; follows renames so pre-rename commits still resolve.
- **`context.ts`** — Graph-aware retrieval for queries: hybrid search seeds, one-hop expansion through outbound links and backlinks, a character-budgeted citable evidence block, and the source list the Ask UI renders.
- **`import.ts`** — Bulk import. `planImport` walks files/folders (skipping vault internals and media unless asked), reads URLs from `--from` list files (txt/csv/json/bookmarks HTML), deduplicates by SHA-256 against `raw/` and by normalized URL against `raw/` frontmatter plus the `imports.json` ledger, and reports every skip with a reason. `runImport` stages ready items (copy, optional move, or clip), then hands off to `ingest({ all: true })` — it never compiles anything itself and never holds the lock. The web actions are `import/plan` and `import/run` (a job, copy-only); both are write-gated because planning reads paths outside `raw/`.
- **`threads.ts`** — Saved Ask conversations. One atomically written JSON file per thread under `chat/threads/` (`createThread`, `loadThread`, `listThreads`, `appendMessage`, `renameThread`, `deleteThread`, `historyFor`, `threadMarkdown`). Threads are state, not wiki content: they never appear in the corpus, graph, or search. `thread/save` renders a thread into `analyses/`, which is the only path that touches the wiki. IDs are validated before touching disk.
- **`condense.ts`** — Follow-up rewriting for multi-turn retrieval. `looksSelfContained` skips the model for questions that name their own subject; `rewriteFollowUp` asks the chat model for a standalone search query, strips labels, and falls back to `previous question + follow-up` on any failure. Only retrieval uses the rewrite; the answer prompt keeps the user's words. The rewrite gets a 512-token budget because reasoning models spend it before emitting text.
- **`maintenance.ts`** — Deterministic, LLM-free maintenance: `planMaintenance` finds missing summaries, adoptable orphans, duplicate candidates, dead links, and untagged pages; `applyMaintenance` writes the safe fixes (summary backfill, mention/Related links, opt-in stubs); `runMaintenance` adds the lock, derived-artifact refresh, semantic indexing, and scoped git commit. Shared by `axiom-wiki maintain`, `POST /actions/maintain[/apply]`, and the `serve --maintain-interval` timer.
- **`revisit.ts`** — Deterministic, LLM-free spaced resurfacing. A page opts in with a `revisit: { next, interval, count, last?, paused? }` frontmatter block (dates are local `YYYY-MM-DD`; `parseRevisit` ignores anything invalid and never throws). Pure scheduling (`nextInterval` over the 1/3/7/14/30/60/120/240 ladder, `rateState`, `snoozeState`, `pauseState`, `resumeState`, `enrollState`) takes `today` as an argument. `planRevisit` builds the queue from the snapshot (`snapshot.revisits`): most overdue first, then fewest reviews, then id; only the pages it shows are read, for the reader's `## My notes` text and the source link. `renderRevisitDigest` makes a capped Markdown/JSON digest. `applyRevisitOp` is filesystem-only and edits just the `revisit` lines as text (then verifies nothing else moved); `runRevisit` adds the lock (refuses when anything holds it), a `revisit` log line (never an `ingest` line), and a scoped commit. A `revisit` change needs no `index.md`/`moc.md`/semantic refresh and no `state.json` change. `autoEnrollSources` enrolls the source pages compiled from a raw file (`revisit.autoEnroll`, default on); `ingest()` calls it when `IngestRequest.autoEnroll` is set (Scout URL items, the web `clip` action) or the request file is a URL, and `captureRevisitStates`/`restoreRevisitStates` put back a schedule a model rewrite dropped. Shared by `axiom-wiki revisit`, the `revisit/*` actions, `GET /api/v1/revisit`, and the `get_revisit_queue`/`rate_revisit` MCP tools.
- **`rerank.ts`** — Candidate reranking between `searchWiki` and `assembleContext`. Providers: `local` (Transformers.js ONNX cross-encoder, default balanced `Xenova/bge-reranker-base`; presets fast/multilingual), `llm` (listwise over the configured chat model), `cohere` (`rerank-v3.5`), and `none`. `resolveRerankConfig` handles defaults/clamping; `rerankCandidates` falls back to the original order with a reason on any failure. Local models cache under `~/.axiom/models` (`AXIOM_MODELS_DIR`). Shared by the web Ask/`context` path, `axiom-wiki rerank`, and the Settings page.
- **`scout.ts`** — Always-on intake (`@scout`). Parses links/tags/mentions out of pasted text, canonicalizes URLs, and appends shares to an append-only event log (`scout/queue.jsonl`) that is replayed into the current queue. `drainScout` clips/ingests URL items, files text items as inbox notes, applies share tags to source pages, marks failures with a reason, and respects both the Scout drain lock (`scout/lock`) and the compilation lock. `scanScoutDrop` consumes `scout/drop/`. Items carry optional `meta` (`title`, `capturedAt`, `entries[]` of `{at, note?, anchor?}`, capped at 50, exact duplicates dropped), `phase` and `message`; the extra event types `progress`, `annotate` and `notes` are ignored by older readers, so keep unknown events harmless. A repeat share of the same key appends an entry (`annotate`) instead of being dropped. Notes reach ingest as `context` and are written to the source page as an escaped, marker-wrapped `## My notes` block (`renderScoutNotes`/`escapeNoteText`; YouTube timestamps deep-link to `youtu.be` only for verified 11-character ids). For an already-compiled item the block is rewritten by `syncPendingNotes` at the end of a drain under the compilation lock (logged as `maintain`, never as `ingest`, so it cannot register a fake source). `scout-runner.ts` is the share-sheet HTTP listener + heartbeat (`scout/worker.json`); every route needs `scout/token` except `/healthz` and `/status` (which returns only `{ok, version}` without it); it also serves `GET /items/:id`, `GET /queue?ids=`, `POST /items/:id/retry`, and adds `result.webUrl` when started by `serve --scout`. **Client-supplied content** (`scout-content.ts`): `POST /share` (only) accepts `content` `{kind: transcript|article, segments[]|markdown, title?, channel?, durationSeconds?, language?, automatic?}` from a browser extension that already read the text; `normalizeContent` validates it (20,000 cues, 2,000,000 characters, requires a `url`), `/share` alone may send up to 8 MB (`MAX_SHARE_BODY_BYTES`), and the payload is stored atomically at `scout/payloads/<itemId>.json` (never in `queue.jsonl`; items keep only `hasContent`/`contentKind`, ids validated as `scout_<hex>`) and deleted when the item is done, removed or cleared (orphans older than 7 days are swept at drain start). `drainScout` then calls `writeContentRawFile` instead of `clipUrl`: no yt-dlp, readability or network, `source_origin: extension` in frontmatter written by the YAML writer or `transcriptToMarkdown` over one-line fields, `video_id` reuse kept, and a missing payload falls back to the normal clip. The first payload wins on a repeat share; a failed item shared again with content replaces it. Shared by `axiom-wiki scout`, `serve --scout`, the `/api/v1/scout` routes, and the `scout_share` agent/MCP tool.
- **`export.ts`** — Static site exporter: `exportSite(wikiDir, options)` writes a self-contained HTML site (overview, filterable page list, per-page views with TOC/backlinks/pager, inline client-side search, SVG graph, copied media, optional sitemap). Relative links and an embedded index make it work from `file://`; inbox notes are excluded. Used by `axiom-wiki export`.
- **`markdown.ts`** — Pure Markdown helpers shared by the live server and the exporter: wiki-link/relative-`.md` rewriting (with a pluggable href builder for `/page/...` vs relative `.html`), citation pills, heading ids, and `renderMarkdown`.
- **`graph-svg.ts`** — Deterministic SVG rendering of `WikiGraph` (used by the legacy graph page and the static export).
- **`inbox.ts`** — Quick capture: `capture` writes a note into the `inbox` category with a derived title, and `promoteInbox` moves it into a real category while dropping the inbox tag. Triage reuses `renamePage`/`mergePages`, so links follow.
- **`git.ts`** — `isGitRepo`, `autoCommit`, and `commitPaths` (scoped commits so a browser edit does not sweep unrelated changes).
- **`state.ts`** — Compilation state management. Tracks per-source SHA-256 hashes in `{wikiDir}/state.json` for incremental compilation. Key functions: `loadState`, `saveState`, `computeHash`, `detectChanges`, `recordIngest`, `migrateFromLog`.
- **`lock.ts`** — PID-based compilation lock (`{wikiDir}/lock`). Prevents concurrent ingest/compile operations. Stale locks from dead processes are auto-reclaimed. Key functions: `acquireLock`, `releaseLock`, `getLockInfo`, `forceReleaseLock`.
- **`files.ts`** — Normalizes source files into `SourceFile` objects. Supported: `.md`, `.txt`, `.pdf`, `.docx`, `.html`, `.png/.jpg/.jpeg/.webp`, `.csv/.tsv`. PDF/images → base64; HTML → Markdown via `node-html-markdown`; DOCX → Markdown via `mammoth`; CSV/TSV → Markdown table via `delimitedToMarkdown`.
- **`search.ts`** — Hybrid search (Lexical + Semantic) using Orama. Orchestrates keyword matching and vector similarity.
- **`indexing.ts`** — Manages full and incremental indexing of wiki pages into the Orama store.
- **`embeddings.ts`** — Unified provider for vector embeddings (Google, OpenAI, Ollama).
- **`sources.ts`** — Tracks ingested sources by parsing `wiki/log.md`.
- **`watcher.ts`** — Chokidar file watcher with `.axiomignore` support and debouncing.

### Config Layer (`src/config/`)
- **`index.ts`** — `conf`-based persistent config. Interface: `AxiomConfig { provider, apiKey, model, wikiDir, rawDir, ollamaBaseUrl, embeddings, rerank, revisit }` (`revisit: { autoEnroll, dailyLimit }`, resolved by `resolveRevisitConfig`). Reranker and revisit changes are persisted by the web `settings/save` action (and `axiom-wiki rerank` for the reranker); local models live in `~/.axiom/models`.
- **`models.ts`** — Provider/model definitions for Google Gemini, OpenAI, Anthropic, and Ollama.

### MCP Layer (`src/mcp/server.ts`)
- Exposes all agent tools (including `scout_share`, `scout_queue` and the read-only `get_revisit_queue`) as MCP resources via stdio transport for Claude Code/Cursor integration. `rate_revisit` (a write tool) is registered here only, from `createRevisitWriteTools`, and is not given to the ingest or query agent.
- Sets a global `isMcpMode` flag to suppress terminal output.

## Key Conventions

**Module system:** ESM (`"module": "NodeNext"` in tsconfig). Use `.js` extensions in relative imports even for `.ts` source files.

**Wiki directory structure** (wikiDir = `axiom` for local, user-chosen for global):
```
<wikiDir>/
├── config.json             ← Local project config (local scope only)
├── state.json              ← Compilation state (SHA-256 hashes, concept mappings)
├── map-state.json          ← Autowiki/sync state
├── search.index            ← Orama binary/JSON search index
├── lock                    ← PID-based lock (transient, present during ingest)
├── raw/                    ← Source files to ingest
│   └── .axiomignore
└── wiki/
    ├── pages/
    │   ├── entities/       ← People, places, orgs
    │   ├── concepts/       ← Ideas, theories
    │   ├── sources/        ← One summary per source
    │   └── analyses/       ← Comparisons, answers
    ├── index.md
    ├── log.md              ← Append-only operation log
    └── schema.md
```

**Page frontmatter schema:**
```yaml
---
title: "..."
summary: "..."
tags: [tag1, tag2]
category: entities | concepts | sources | analyses
sources: [file.pdf]
updatedAt: "YYYY-MM-DD"
revisit: { next: "YYYY-MM-DD", interval: 3, count: 1 }   # optional, written by the revisit feature
---
```

**LLM providers:** Google Gemini (recommended, has free tier), OpenAI, Anthropic, Ollama (local/offline). Provider is resolved in `src/agent/index.ts` using the AI SDK (`@ai-sdk/google`, `@ai-sdk/openai`, `@ai-sdk/anthropic`).

## Security Conventions

`serve` and `scout` accept input from the network, and wiki content is untrusted (clipped pages, LLM output, inbox captures, Scout shares). Keep these invariants when changing them:

- **Never emit unsanitized HTML.** All Markdown → HTML goes through `renderMarkdown` in `src/core/markdown.ts`, which sanitizes with `sanitize-html`. Do not add another `marked.parse` or `dangerouslySetInnerHTML` path, and do not widen the allowlist to scripts, event handlers, iframes, SVG, or `javascript:`/`data:` links.
- **URLs that arrive over the network must pass `restrictNetwork: true`** to `clipUrl` (and `IngestRequest.restrictNetwork` for ingest). It blocks loopback/private/link-local targets (re-checked per redirect) and the CLI deliberately does not set it. Clip reads are capped at `MAX_CLIP_BYTES`.
- **Every state-changing API action belongs in `WRITE_ACTIONS`** (`src/server/actions.ts`). Action bodies must be `application/json` (`readJsonBody` enforces it), page and thread ids go through `assertPageId`/`isValidPageId`, and any value that becomes part of a file name (for example `lang`) is validated with a strict pattern.
- **Request handlers must never throw out of the handler.** Parse URLs inside the `try`, never feed the client's `Host` header to `new URL`, and keep the `.catch` on the handler invocation in `createServer`. A loopback `serve` is created with `loopbackOnly` so non-loopback `Host` headers get 403 (DNS rebinding); keep that check in front of every route.
- **Revisit notes are untrusted text.** The `## My notes` text on a queue item is rendered with `renderMarkdown` on the server (`notesHtml`); the browser never renders the raw `notes`. Original links are accepted only when they are `http(s)` URLs, and a video jump link only when it targets the same verified YouTube id as the source.
- **No shell strings.** Use `execFile`/`execFileSync` with argv arrays for `git`, `yt-dlp`, and anything else that touches user-controlled text.
- **`@huggingface/transformers` is an optional dependency**; import it only through `importTransformers()` in `rerank.ts` so a lean install degrades to a clear message instead of crashing.

## State Tracking Checklist

Any code change that creates, modifies, or removes wiki content must keep these systems in sync. Forgetting one causes subtle bugs (stale state, missing log entries, broken incremental compilation).

**After every source ingest** (ingest, watch, clip):
1. `acquireLock(wikiDir)` — acquire compilation lock before any writes
2. `updateIndex(wikiDir)` — rebuild `wiki/index.md` from all pages
3. `updateMOC(wikiDir)` — rebuild `wiki/moc.md` (tag-grouped Map of Content)
4. `appendLog(wikiDir, filename, 'ingest')` — append to `wiki/log.md`
5. `recordIngest(state, filename, filepath, pages)` + `saveState(wikiDir, state)` — update `state.json` with SHA-256 hash and concept mappings
6. `recordIngest(state, filename, filepath, pages)` + `saveState(wikiDir, state)` — update `state.json` with SHA-256 hash and concept mappings
7. `indexWikiPage(config, pagePath)` — update semantic index for new/modified pages
8. `releaseLock(wikiDir)` — release lock on **every** exit path (success, error, user cancel, escape)

1. `removeSource(wikiDir, filename)` — delete summary page
2. `delete state.sources[filename]` + `saveState()` — remove from compilation state

**After marking for re-ingest** (sources screen → reingest):
1. `markForReingest(wikiDir, filename)` — append to log
2. `state.sources[filename].sha256 = ''` + `saveState()` — clear hash so next ingest detects it as "changed"

**Compilation lock rules:**
- Lock is at `{wikiDir}/lock` (PID + timestamp JSON). Stale locks from dead processes auto-reclaim.
- **Every code path that acquires the lock must release it** — including early returns, error catches, user cancellation ("n"), and Escape key. This is the most common source of bugs.
- The `watch` screen uses `try/finally` to guarantee release.
- The `ingest` screen has multiple async pause points (reingest-confirm, interactive-reply, interactive-confirm) where the lock stays held until the user responds — release on both "y" and "n" paths.
- The `sources` screen acquires the lock before any `saveState` or log append (delete and reingest) and releases it in `finally`. If another process holds it, the action is refused with the holder's PID rather than racing.

**Commands that must track state:**
| Command | lock | log.md | index.md | moc.md | state.json | usage.log |
|---------|------|--------|----------|--------|------------|-----------|
| `ingest` | yes | yes | yes | yes | yes | yes |
| `import` (staged + compiled) | yes | yes | yes | yes | yes | yes |
| `import --no-ingest` | no | no | no | no | no | no |
| `watch` | yes | yes | yes | yes | yes | yes |
| `clip` (with ingest) | yes | yes | yes | yes | yes | yes |
| `sources` → delete | yes | no | no | no | yes (remove) | no |
| `sources` → reingest | yes | yes | no | no | yes (clear hash) | no |
| `maintain` (apply) | yes | yes | yes | yes | no | no |
| `scout` → text share | yes | yes | yes | yes | no | no |
| `scout` → URL/file share | yes | yes | yes | yes | yes | yes |
| `revisit` (rate/snooze/pause/resume/enroll/unenroll) | yes | yes (`revisit`) | no | no | no | no |
| `revisit` (list/digest) | no | no | no | no | no | no |
| `query` | no | yes | no | no | no | yes |
| `thread/ask` | no | yes | no | no | no | no |
| `thread/save` | yes | no | yes | yes | no | no |
| `autowiki` / `sync` | no | yes | yes | yes | no (own state) | yes |

**Threads follow different rules.** A conversation under `{wikiDir}/chat/threads/` is process state, not corpus content: no compilation lock, no `index.md`/`moc.md` rebuild, no `state.json` entry. `thread/ask` appends a `query` line to `log.md` when an answer settles; `thread/save` is the only thread route that takes the compilation lock and rebuilds derived artifacts, because it writes an `analyses/` page.

**Both config scopes work identically** — state files live directly in `{wikiDir}/` (`state.json`, `lock`, `map-state.json`, `chat/`, `scout/`). For local wikis `wikiDir = axiom`, for global wikis it's the user-chosen directory.
