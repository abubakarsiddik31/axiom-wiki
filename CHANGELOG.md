# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.10.0] - 2026-12-06

### Added
- **Revisit: spaced resurfacing of captured pages**: a page with a `revisit` frontmatter block (`next`, `interval`, `count`, optional `last` and `paused`) comes back after 1, then 3, 7, 14, 30, 60, 120 and 240 days. **Again** resets the gap to a day, **Good** moves up a rung, **Easy** skips one, and **Snooze**, **Pause** and **Resume** adjust a single page. It is deterministic, local and makes no model calls. Source pages created from a link (Scout, `clip`, URL ingest) are enrolled automatically with a first look the next day; turn that off with `revisit.autoEnroll: false` (and cap the daily queue with `revisit.dailyLimit`, default 10) in `axiom/config.json` or **Settings → Revisit**. Pages you write by hand, local files, and bulk imports are not enrolled automatically.
  - `axiom-wiki revisit` lists what is due (exit `0` when nothing is), `--digest` prints a capped Markdown digest (`--json` for tools), and `rate`, `snooze`, `enroll`, `unenroll`, `pause`, `resume` change one page.
  - The web app gets a **Revisit** page (one card at a time, keys `1`/`2`/`3` and `S`, your own notes, a link to the original at the noted timestamp for videos), a due-count badge in the sidebar, a **Due for revisit** card on the overview, a per-page **Revisit** control, and a **Settings → Revisit** panel.
  - API: `GET /api/v1/revisit` (read-only mode included), `revisitDue` on `overview`, the schedule on the page payload, and the write actions `revisit/rate`, `revisit/snooze`, `revisit/pause`, `revisit/resume`, `revisit/enroll`, `revisit/unenroll`; `settings/save` accepts `{ revisit }`. The due count is there for the desktop shell to notify on later.
  - MCP: `get_revisit_queue` (read-only) answers "what should I revisit today?"; `rate_revisit` records a review and is offered over MCP only.
  - Each change edits only the `revisit` lines of one page, takes the compilation lock, appends a `revisit` line to `wiki/log.md` (never read as an ingested source), and commits just that page and the log. Ingest restores a schedule that a rewrite of the page dropped. See [the guide](docs/src/content/docs/guides/revisit.md).
- **Scout capture API for browser extensions**: `POST /share` and `/text` (plus the `scout/share` action and the `scout_share` agent/MCP tool) accept an optional `title`, `capturedAt` (ISO 8601), and `anchor` (`{ kind: "time", seconds, label? }`); invalid values are rejected with `400`. A YouTube `?t=`, `&start=` or `#t=` is turned into an anchor before the link is canonicalized. Sharing the same video again no longer drops the new note or timestamp: it is appended to the existing item (up to 50 entries, no exact duplicates), and for an item that is already compiled the next drain updates the page under the compilation lock.
- **Scout notes land in the wiki**: the note is now passed to ingest as context (the docs already claimed this) and written to the source page as a deterministic, escaped `## My notes` block. YouTube timestamps link to `https://youtu.be/<id>?t=<seconds>`; other sources list the time without a link, and a hostile note cannot inject HTML, wiki-links, headings, or frontmatter. Inbox notes use the shared `title` and get the same block.
- **Scout progress and status routes**: items gain `phase` (`fetching`, `transcribing`, `compiling`, `indexing`, `waiting`), `message` (the step, `waiting for another job`, or the failure reason), and `meta`. New listener routes: `GET /status` (worker, draining, current item, summary with the token; only `{ok, version}` without it), `GET /items/:id`, `GET /queue?ids=a,b,c` (capped at 50), and `POST /items/:id/retry`. Done items carry `result.webUrl` when the listener runs inside `serve --scout`. The Scout page shows phases, titles, notes and timestamps and refreshes while something is running. The queue log gains `progress`, `annotate` and `notes` events, which older readers ignore.
- **Scout accepts content the browser already read**: `POST /share` takes an optional `content` object (`kind` `transcript` or `article`, with `segments` of `{startMs, text}` or a `markdown` body, plus `title`, `channel`, `durationSeconds`, `language`, `automatic`) so a browser extension can hand over a YouTube transcript or a login-walled or local page that the server cannot fetch. The drain then writes the `raw/` file itself with no `yt-dlp`, readability or network call (a transcript keeps the clip layout with timestamped paragraphs and reuses a transcript already in `raw/`; an article gets the clipped-article shape; both add `source_origin: extension`), and the item goes straight to `compiling`. Invalid content is `400` (bad kind, no body, more than 20,000 cues, bad `startMs`, over 2,000,000 characters, no `url`). The payload is stored at `scout/payloads/<itemId>.json` (mode `0600`) instead of the queue log, items expose only `hasContent` and `contentKind`, and the payload is deleted when the item is done, removed or cleared; orphaned payloads older than 7 days are swept at drain start. A missing payload falls back to the normal clip and says so. `/share` accepts bodies up to 8 MB; every other route keeps 1 MB, and an oversized body now gets a `400` instead of a dropped connection.
- **Chrome extension (`apps/extension`, experimental)**: save the page you are on to your wiki through Scout with one click, **Alt+Shift+S**, or the right-click menu (**Save page** / **Save selection**), with your own note, tags, and on YouTube the current playback time (an editable chip). The popup shows the connection (**Paired**, **Not paired yet**, **Axiom isn't running**) and live status of recent saves (Saved, Processing with the current step, Ready with an Open link, Failed with Retry); the toolbar badge counts saves in flight and shows a check or `!` for results nobody has seen. It pairs automatically through `GET /api/v1/scout` when `serve` runs with `--allow-write`, or from a pasted token and port. On YouTube it reads the transcript from the page in your own session (json3 or WebVTT, your language first, automatic captions marked) and sends it as the optional `content` field, falling back to the link alone; readable page text is opt-in and never sent from localhost or private networks without a second opt-in. A `400` or `413` on a share with `content` is retried once without it. Manifest V3, TypeScript, bundled with esbuild into `apps/extension/dist`; permissions are `activeTab`, `scripting`, `storage`, `contextMenus`, `alarms`, plus `127.0.0.1` and `localhost` only; the token stays in `chrome.storage.local`. New scripts: `build:extension`, `dev:extension`, `typecheck:extension` (also run in CI). Guide: [Chrome extension](https://abubakarsiddik31.github.io/axiom-wiki/guides/chrome-extension/).
- **Desktop shell (`apps/desktop`, experimental)**: a thin Electron window and tray that runs the Axiom server in-process on a random loopback port with writes and Scout on, and loads the existing web app. It is built from the repository and is not part of the npm package. See the desktop guide.

### Security
- **Chat API key could be sent to a different vendor's embeddings endpoint**: semantic search used `embeddings.apiKey || <chat key>` for every provider, and `axiom-wiki init` defaulted semantic search to Google embeddings for any chat provider it had no embeddings for (Anthropic, OpenRouter, DeepSeek, Groq, Mistral, xAI) without saving an embeddings key. So that chat provider's key was sent to Google's embeddings API on every index and search. The reverse also happened (Google chat with OpenAI embeddings sent the Google key to OpenAI). Now the chat key is reused only when the embeddings provider is the same provider; otherwise nothing is sent, a clear error names the missing key, and Axiom falls back to keyword search with one warning per run. OpenAI-compatible chat providers count as separate vendors from OpenAI. **If you ran `init` with Anthropic, OpenRouter, DeepSeek, Groq, Mistral or xAI and left semantic search on (or have embeddings set to a provider other than your chat provider), rotate that chat key** with its provider; a Google or OpenAI key sent to its own vendor was not exposed. `init` now leaves semantic search off for those providers; run `axiom-wiki embed --setup` to add an embeddings key. Configs that already have the mismatch stop sending the key on upgrade. See [embed](docs/src/content/docs/commands/embed.md).
- **Scout listener Host check**: when bound to a loopback address, the listener now answers only `127.0.0.1`, `localhost`, and `[::1]` Host names (any port) and returns `403` otherwise, matching `serve`, so DNS rebinding cannot reach it. It is not applied with `--host 0.0.0.0`. CORS stays open on purpose for bookmarklet-style clients (documented in the Scout page), and `GET /healthz` now returns only `ok`, `name`, `mention`, `version`, and `pending`.

### Fixed
- **Semantic indexing failures are no longer silent**: ingest used to swallow every indexing error, and `init` swallowed a failed vector-size probe. An ingest run now ends with one `semantic indexing skipped: <reason>` warning (on the run result, in the CLI output, and in the web job log), `embed` and `init` show reindex warnings and say when the vector size fell back to the model's known size, and the web `embeddings/reindex` job logs its warning. The ingest state-tracking rules are unchanged.
- **Config errors say what is wrong**: when `axiom/config.json` exists but is invalid (bad JSON, missing fields, missing API key), commands no longer claim "not configured". They name the file and the problem. The explanation never includes values from the file, and JSON parse errors are reduced to "not valid JSON" because Node quotes part of the source in them.
- **Scout no longer fails an item because the wiki was busy**: if another process took the compilation lock between Scout's check and the ingest, the item was marked `failed` for good. It now goes back to `queued` (without costing an attempt), the drain stops for this pass, and a status line says so. A busy wiki is reported as `busy` with a reason.
- **Scout recovers items left `running` by a crashed drain**: a drain that was killed after starting an item left it `running` forever. Each drain, while it holds the drain lock, now requeues `running` items older than 15 minutes (`SCOUT_STALE_RUNNING_MS`) and reports it.

### Changed
- **Node.js 22.13 or newer is now required**: `engines.node` was `>=18`, but the shipped dependencies (`@mastra/core`, `jsdom`, `chokidar`, `sanitize-html`) need 22.13 or newer. The README, installation page, and contributing guide now say so. The `axiom-wiki`/`axwiki` binary checks the version before loading anything else and, on an older Node, prints which version it found and where to get a newer one instead of crashing inside a dependency.

## [0.9.3] - 2026-12-06

### Added
- **Bulk import (`axiom-wiki import` + Import page)**: get a whole library in at once. Point it at files, folders (an Obsidian vault, a Notion export, a downloads folder), explicit URLs, or URL lists — a plain `.txt`, a Readwise/Pocket `.csv`, a Chrome bookmarks `.json`, or a Netscape bookmarks `.html`. `planImport` resolves everything first and reports what will happen: duplicates are detected by SHA-256 against `raw/` (identical files in one batch collapse to one), URLs are deduplicated by canonical form against clipped-once links and an `imports.json` ledger, hidden/vault folders (`.git`, `.obsidian`, `node_modules`, …) are never walked, PDFs and images are skipped in folder walks unless `--include-media`, and filename collisions become `note-2.md` instead of overwriting. `runImport` then copies (or `--move`s) the ready files, clips the ready URLs sequentially, and hands off to the normal `ingest({ all: true })` pipeline under the compilation lock. `--dry-run` prints the plan; `--no-ingest` stages only; URL and file limits keep a huge bookmarks export from running away. The new **Import** page previews the plan, runs the import as a streaming job, and shows staged/failed sources. New actions: `import/plan` (read-only) and `import/run` (write, copy-only so a mis-click cannot empty a vault).
- **Conversations (multi-turn Ask)**: Ask is now a chat, not a one-shot query box. Every conversation is a saved thread under `chat/threads/` — the user turn is written before the model runs and the assistant turn when it settles, so a crash leaves a visible unanswered question rather than losing it. Follow-ups are rewritten into a standalone retrieval query using the recent turns (`core/condense.ts`), with a deterministic fallback when the rewrite is unavailable, and the normalized query is shown under the answer. The web **Ask** page is a conventional chat: thread sidebar, message bubbles, streaming answer with a typing indicator, Markdown and `[[wiki-links]]` rendered through the same pipeline as pages, per-answer sources, copy, `file as analysis`, and **save** to file the whole thread into `analyses/`. Conversations have URLs (`/ask/<id>`). New API: `GET /api/v1/threads[/:id]` and `thread/new`, `thread/ask`, `thread/rename`, `thread/delete`, `thread/save`. The terminal chat persists too (`axiom-wiki query --thread <id>`), and `axiom-wiki threads` lists, shows, or deletes saved conversations.
- **Scout — always-on intake (`@scout`)**: hand the wiki a link or a note from a phone share sheet, `curl`, a drop folder (`scout/drop/`), a pasted thread, or the `scout_share` agent/MCP tool. Scout queues the hand-off in a crash-safe event log (`scout/queue.jsonl`), clips it, compiles it, and applies `#tags` to the source page; text without a link becomes an inbox note. Share the same link twice and it is deduplicated. Failures are marked with a reason and can be retried. Run `axiom-wiki scout` for the listener (token-gated, loopback by default, `--host 0.0.0.0` for the LAN), `axiom-wiki scout --once` to drain, or `axiom-wiki serve --allow-write --scout` to run it alongside the web UI. The new **Scout** page shows the queue, the listener, the share URL/token, and a paste box.
- **Reranker settings**: retrieval now over-fetches candidates and rescores them before the evidence block is built. Four backends: **local** (default; ONNX cross-encoder — balanced `Xenova/bge-reranker-base`, fast MiniLM, multilingual BGE M3), **llm** (listwise over the configured chat model), **cohere** (`rerank-v3.5`), and **none**. The web **Settings → Reranker** panel and `axiom-wiki rerank` configure provider/model/top-N/candidates, download local models, and test the ranking. If a model or key is unavailable, Ask falls back to the hybrid order and reports why. Local models cache in `~/.axiom/models`.
- **Static export**: `axiom-wiki export` writes a self-contained HTML site — overview, filterable page list, per-page views with tables of contents, outgoing links, backlinks, and category paging, a self-contained SVG graph, and client-side search over titles, tags, summaries, and page text. Links are relative and the search index is inlined, so the export works from `file://` or any static host. Local images are copied and rewritten, inbox notes are excluded, and `--base-url` adds canonical tags, OpenGraph URLs, `sitemap.xml`, and `robots.txt`. Re-exports overwrite a marked export; anything else requires `--force`.
- **Nightly maintenance**: `axiom-wiki maintain` plans a deterministic, LLM-free pass over the corpus and `--apply` writes the safe fixes — backfill missing summaries from each page's own body, give orphans an inbound link (wrapping an existing mention, or adding a `## Related` bullet from a tag-sharing page), and optionally create stubs for dead links. Duplicate-looking pages are proposed but never auto-merged, and inbox notes are left alone for triage. The **Integrity** page gained a **Preview fixes** / **Apply safe fixes** panel, the JSON API gained `maintain` (read-only) and `maintain/apply` (write), and `serve --allow-write --maintain-interval <minutes>` runs the same pass on a timer.
- **Capture inbox**: `POST /actions/capture` writes a note straight into the `inbox` category with no title or category decision, deriving both from the text. The **Inbox** page gives you one box (`⌘↵` to capture) and a triage list: **Promote** into `concepts`/`entities`/`analyses`/`sources` (a rename that rewrites inbound links and drops the inbox tag) or **Merge** into an existing page. The sidebar shows a count badge, and `overview` now returns `inboxCount`.
- **Graph-aware Ask**: query retrieval is now deliberate instead of agent-driven. `assembleContext` seeds with hybrid search, expands one hop through outbound links and backlinks, renders a citable evidence block under a character budget, and reports the pages used. The Ask page shows **grounded in N pages**, offers a **what will it read?** preview with a token estimate, and can opt out with a `graph context` toggle.
- **Curation & link intelligence**: the web app is now an editor, not just a viewer. Create, edit, rename, merge, delete, and restore pages from the browser (Markdown editor with server-rendered preview). Renaming rewrites every inbound `[[wiki-link]]`, and `state.json` concept mappings follow. Every page now shows **Mentions, not links** (one-click linking) and **Related** pages scored by shared tags, links, and sources.
- **Page history**: `GET /api/v1/pages/:id/history` and `/diff?rev=` expose the git log per page with unified diffs and one-click restore. Page writes commit only the touched paths.
- **Web actions + feature parity**: `serve --allow-write` now exposes the core CLI workflows in the browser. New pages cover **Ask** (streaming query with optional forensic mode and filing as an analysis), **Sources** (clip a URL, ingest from `raw/`, re-ingest, delete), **Integrity** (dead links, orphans, metadata gaps, contradictions, citation audit, agent lint), and **Settings** (provider/model, embeddings, reindex). Long-running work runs as cancellable jobs with SSE progress.
- **Live web updates**: `GET /api/v1/events` streams `wiki-changed` events from the snapshot watcher, and the SPA refreshes mounted views without polling.
- **React Web App**: `axiom-wiki serve` now ships a Vite + React + TypeScript + Tailwind frontend (`apps/web`, built to `dist/web`) with an overview dashboard, filterable page library, rendered page views with backlinks, hybrid search with highlighted snippets, and an interactive pan/zoom link graph. The repo is now a pnpm workspace (`apps/*`). A JSON API at `/api/v1` backs the UI; the previous server-rendered pages remain as a fallback when `dist/web` is absent.
- **YouTube Transcripts**: `clip` and `ingest` now accept YouTube URLs (`watch?v=`, `youtu.be`, `/shorts/`, `/embed/`, `/live/`, with `?t=` offsets) and save a timestamped transcript instead of the video. Supports `--lang`, per-video chapters as headings, rolling-caption deduplication, and `[12:34]` markers that work as `#12:34` citation locators in forensic lint.
- **Zero-setup yt-dlp**: the standalone yt-dlp build is downloaded to `~/.axiom/bin` on first use and verified, so YouTube ingestion needs no manual install. `AXIOM_NO_AUTO_INSTALL=1` opts out.
- **Transcript Cache**: parsed transcripts are cached in `~/.axiom/cache/youtube/`, and an existing `raw/` transcript for the same video is reused, so re-clipping costs no network requests. This also removes most HTTP 429 exposure, which now additionally retries with backoff.

### Security
This release exposes more over HTTP than any before it (a write-capable web UI and the Scout listener), so it was reviewed end to end before shipping. Upgrade if you use `serve` or `scout`.
- **Rendered Markdown is sanitized.** Wiki pages are untrusted input — clipped web pages, LLM output, inbox captures, and Scout shares all become Markdown, which allows raw HTML. `renderMarkdown` now strips scripts, event handlers, `javascript:` links, iframes and SVG, so the web app, Ask answers, previews, and the static export no longer execute embedded markup. Wiki links, citations, tables, task lists, and code fences are unaffected.
- **DNS-rebinding protection.** A loopback `serve` now only answers requests whose `Host` is `localhost`, `127.0.0.1`, or `[::1]`, so a website cannot re-point its own domain at your machine and drive write actions. Servers bound to a non-loopback `--host` are unchanged.
- **Hardening headers.** `serve` sends a `Content-Security-Policy` (`script-src 'self'`, no plugins, no framing, no `<base>`), `X-Content-Type-Options`, `X-Frame-Options`, and `Referrer-Policy`.
- **JSON-only action bodies.** `POST /api/v1/actions/*` now requires `Content-Type: application/json`, which keeps cross-site form and `text/plain` posts away from every action, including the ones that spend LLM or Cohere credits.
- **Crash fixes.** A malformed request target (`GET //`) crashed `serve`, and a malformed `Host` header crashed the Scout listener without needing a token. Both now return `400`, and request handlers can no longer take the process down.
- **URL clipping is bounded.** URLs that arrive over the network (web UI, bulk import, Scout, `ingest` from the browser) are refused when they resolve to loopback, private, or link-local addresses, including via redirects (each hop is re-checked). Every clip reads at most 25 MB. The CLI still clips whatever you type.
- **`lang` is validated** (letters, digits, hyphen) before it is used in transcript cache file names, and `autoCommit` no longer builds a shell command from the commit message.

### Changed
- **`@huggingface/transformers` is now an optional dependency.** Local reranking brings a native ONNX Runtime into `node_modules` (about 480 MB unpacked, 704 MB total install versus 220 MB without it). `npm install -g axiom-wiki --omit=optional` skips it, and so does a platform where the native binary cannot be built; everything except the local reranker keeps working, and `axiom-wiki rerank --setup` explains how to get it. Models still download on demand and are not bundled.
- **CI runs the test suite.** Previously CI only type-checked and built.
- New dependency: `sanitize-html` (pure JavaScript).

### Fixed
- **Non-default ports dropped from canonical URLs**: `normalizeUrl` rebuilt links from the hostname alone, so `http://127.0.0.1:8899/a` became `http://127.0.0.1/a`. Scout deduplication and bulk URL import now keep the port, which makes local and LAN servers work.
- **Aliased and anchored wiki-links counted as dead**: `[[page|alias]]` and `[[page#heading]]` now resolve to their target when the link graph and orphan list are built. Links created by the editor's one-click mention wrapping no longer appear as dead links or leave the target orphaned.
- **Unlocked state writes**: the `sources` screen now takes the compilation lock before deleting a source or clearing its hash for re-ingest, so it cannot overwrite `state.json` while `ingest`/`watch` is running. A busy wiki reports the holding PID instead of racing.
- **Stale derived artifacts after source deletion**: removing a source now rebuilds `index.md` and `moc.md` and drops the summary page from the semantic index instead of leaving a deleted page in generated views.
- **Query state typing**: the Ink query screen's `answering` state is now part of its union instead of an `as any` escape hatch.
- **Silent state reset**: `loadState` now warns (once per process) when `state.json` is corrupt or has an unsupported version, names the backup it wrote, and preserves unknown-version files as `state.json.v<N>.bak` before falling back to an empty state.

### Performance
- **Debounced snapshot invalidation**: `serve` coalesces watcher events (~150 ms), so a bulk ingest rebuilds the page/graph snapshot once after writes settle instead of once per page.
- **ETag revalidation for page payloads**: `/api/v1/pages/:category/:slug` now returns a weak `ETag` + `Last-Modified` with `Cache-Control: no-cache`; `If-None-Match` gets a bodyless `304` without re-reading, parsing, or rendering the page.
- **One-pass read snapshot + watcher cache**: `serve` now builds page metadata and the link graph in a single corpus walk and keeps the result in memory, invalidating on Markdown changes. On a 10k-page corpus, warm `/api/v1/pages`, `/api/v1/graph`, and page views no longer repeat the 170–230ms full scan; backlinks drop from ~170ms to ~0.3ms.
- **Paginated page API**: `/api/v1/pages` now supports `limit`, `cursor`, `cat`, `q`, and `sort`, and returns category facets. At 10k pages the response drops from ~2.2MB to ~22KB for the default 100-row page.
- **Bounded graph API**: `/api/v1/graph` returns the most-connected slice by default (`limit`, or a `focus`/`depth` neighborhood) plus full totals and a `truncated` flag. At 10k pages the payload drops from ~1.8MB to ~289KB.
- **Status reuse**: `/api/v1/overview` reuses the snapshot's pages and precomputed wiki size instead of walking the corpus twice; warm overview latency drops from ~30ms to ~3ms at 10k pages.

## [0.9.2] - 2026-09-21

### Added
- **Strict Forensic Grounded Query Mode**: Added `--forensic`, `-g`, and in-session `Ctrl+G` / `/forensic` toggles to `axiom-wiki query`. Bars the AI agent from using pre-trained parametric knowledge or extrapolating beyond retrieved wiki documents, enforcing explicit refusal when documents lack the answer.
- **Forensic Citation Proof Mode**: Deterministic citation verification engine in `src/core/citations.ts` that audits all paragraph citations (`^[source#locator]`) against raw source files to guarantee zero hallucinated citations. Supports page locators (`#p. 14`), timestamps (`#12:45`), line numbers (`#L42`), exact quotes (`#"..."`), and claim grading (`data`, `anecdote`, `outcome`, `assertion`). Run via `axiom-wiki lint --forensic` or `--strict` (exiting with code 1 on failures for CI and pre-commit hooks).
- **Binary Citation Support**: Extended forensic citation verification to inspect binary source citations (`.pdf`, `.docx`) using extracted summary pages and declared frontmatter sources.
- **Dedicated Lint Documentation**: Added documentation guide for `axiom-wiki lint` (`docs/src/content/docs/commands/lint.md`) with pre-commit git hook setup and sidebar navigation.

### Fixed
- **Shell Flag Replacement**: Fixed word boundary regex when stripping `--grounded` in the interactive shell.
- **Strict Lint Standalone Execution**: Enabled running `axiom-wiki lint --strict` directly without requiring `--forensic`.

## [0.9.1] - 2026-09-21

### Added
- **Markdown Section Chunking (Parent-Child Indexing)**: Large pages and dense documents are automatically divided along markdown headings (`##`, `###`) into section chunks with hierarchical context (`[Document > Section]`). Prevents token truncation and allows pinpoint section-level search retrieval.
- **Embedding Consistency Manifest**: Dedicated `wiki/search.manifest.json` tracks `(provider, model, dimensions)` to prevent silent index wipes and coordinate space pollution across different embedding models.
- **Dynamic Dimension Probing**: Automatically probes embedding vectors during setup and reindexing, supporting any custom or newer embedding model without hardcoded dimension guesses.
- **Google Gemini 3072d Embeddings**: Added built-in support for Google's newest `gemini-embedding-001`, `gemini-embedding-2`, and `gemini-embedding-2-preview` (3,072 dimensions).
- **Two-Stage Search Retrieval**: Hybrid search over-fetches candidates and groups by document path to eliminate single-document chunk crowding and result starvation, resolving clean section anchors.
- **High-Performance Batch Reindexing**: Processes chunks in batches of up to 50 with provider-aware rate pacing (e.g. 3.5s delay on Google to honor 15 RPM).
- **Structural Tree Outline & Backlink Navigation**: Added `list_pages({ mode: 'tree' })` and `get_backlinks` tools, enabling AI agents to navigate large wikis via category/tag hierarchies and graph connections instead of reading flat indexes.
- **Backlinks on page views**: `axiom-wiki serve` now shows a "Linked from" card at the bottom of every page view listing the pages that link to it ("what links here"), powered by a new `getBacklinks()` core API that reuses the existing link graph.

### Fixed
- **Config Storage for Undefined Values**: `setConfig` now removes keys with `undefined` values instead of throwing in Conf v15.

## [0.9.0] - 2026-08-27

### Added
- **`serve` command**: Browse the wiki as a local read-only web UI (`axiom-wiki serve`) — dashboard with stats and semantic health, page list, rendered pages with rewritten wiki-links, hybrid search box, and an SVG link graph. Dark/light theme, `--port`/`--host`/`--open` flags, GET-only routes.
- **xAI (Grok) provider**: Grok model lineup (Grok 4.6 flagship through Grok Build 0.1) via the OpenAI-compatible API at `api.x.ai/v1`, with per-model context windows and pricing. Community contribution by @icn5381.
- **CSV/TSV ingestion**: `.csv` and `.tsv` sources are converted into Markdown tables before ingestion (RFC-4180 parser — quoted fields, embedded delimiters/newlines, escaped quotes), so tabular data works with every provider.

## [0.8.0] - 2026-08-16

### Added
- **`auth` command**: Authenticate providers from the CLI — interactive API-key entry or a browser-based OAuth flow (`axiom-wiki auth openai`), with `auth status` and `auth logout` subcommands.
- **OAuth for OpenAI**: PKCE-secured authorization-code flow with a localhost callback server, automatic OIDC discovery, and a default issuer — zero manual URL configuration required.
- **Non-interactive auth**: `--api-key`, `--activate`, and `--oauth` flags for scripts and CI; OAuth endpoints overridable via `AXIOM_OPENAI_OAUTH_*` environment variables.
- **Token persistence**: Access and refresh tokens are stored in config so authenticated sessions survive restarts.

## [0.7.2] - 2026-04-23

### Added
- **Feature Highlights**: Updated README with Live Maintenance, Agent Instructions, and Health Monitoring.

### Improved
- **Documentation**: Comprehensive scan and update of all documentation for stale information.
- **Migration Guides**: Refactored migration documentation into a structured hierarchy with a central hub.
- **Sidebar Navigation**: Improved Astro/Starlight sidebar with a dedicated Migration category.

### Fixed
- **Link Integrity**: Fixed 404s and broken links in the documentation migration guides.

## [0.7.1] - 2026-04-23

### Fixed
- **Path Resolution**: Fixed bug where semantic index was sought in the wrong directory.
- **UI Persistence**: Resolved vanishing slash command outputs in the interactive shell.
- **Orama Integration**: Corrected serialization and counting logic for Orama v3.
- **Navigation**: Standardized "Press Esc or Enter to return" behavior across all sub-screens.

### Improved
- **Ingest Screen**: Added real-time visual feedback during the vectorization phase.
- **Error Handling**: Added specific error messages for Ollama connection and model issues.
- **Agent Integration**: Ensured all agent-initiated wiki writes trigger semantic indexing.
- **Shell Commands**: Added `/embed` and `/init` support to the interactive REPL.

## [0.7.0] - 2026-04-23

### Added
- **Hybrid Semantic Search**: A major upgrade to the search engine combining lexical (keyword) and vector (semantic) search using Orama v3.
- **Multi-Provider Embeddings**: Support for Google Gemini (`text-embedding-004`), OpenAI (`text-embedding-3-small`), and Ollama (`nomic-embed-text`).
- **`axiom-wiki embed` command**: New CLI command for managing semantic search (setup, status, re-indexing).
- **Interactive Shell Upgrades**: Added `/embed` and `/init` commands to the interactive REPL.
- **Real-time Indexing**: Automatic vector updates during source ingestion, wiki sync, and code changes (via MCP).
- **Health Tracking**: Integrated semantic index health into `get_wiki_health` and the CLI status screen.
- **Agent.md**: A dedicated reference file for AI agents working on the project.

### Changed
- **Dependency Migration**: Fully transitioned from `npm` to `pnpm` for package management.
- **Search Core**: Refactored `searchWiki` to use Orama's hybrid search mode with Reciprocal Rank Fusion (RRF).
- **Documentation**: Updated all guides and command references to reflect semantic capabilities and `pnpm` usage.

### Fixed
- **UI Persistence**: Resolved an issue where slash command outputs in the interactive shell would vanish immediately.
- **Orama Integration**: Fixed serialization and counting issues with Orama v3 API.
- **Path Resolution**: Fixed a bug where the semantic index was being looked for in the wrong directory.

## [0.6.0] - 2026-04-15

### Added
- **Provider Expansion**: Support for OpenRouter, DeepSeek, Groq, and Mistral AI.
- **MCP Overhaul**: New planning tools (`plan_with_wiki`, `get_architecture_brief`) and resources (`axiom://overview`).
- **Token Efficiency**: Introduced `compact` and `summary` formats for agent context reduction.
- **Health Monitoring**: Initial implementation of `get_wiki_health` for staleness tracking.

## [0.5.0] - 2026-04-01

### Added
- **Tier 2 Incremental Sync**: Surgical wiki updates after code changes.
- **File Watcher**: Continuous monitoring of source files for automatic ingestion.
- **Web Clipper**: Integrated command to clip and ingest URLs.

## [0.4.0] - 2026-03-15

### Added
- **MCP Server**: Initial implementation of the Model Context Protocol server.
- **Autowiki**: Automated generation of wiki pages from codebase analysis.

## [0.3.0] - 2026-02-28

### Added
- **Interactive Query Mode**: REPL for chatting with the wiki.
- **Source Management**: Screen to list, view, and delete ingested sources.

## [0.2.0] - 2026-02-10

### Added
- **Basic Ingestion**: Support for Markdown and Text files.
- **Entity Extraction**: Initial agent logic for identifying people and concepts.

## [0.1.0] - 2026-01-20

### Added
- Initial release with core wiki structure and basic CLI.

[0.7.2]: https://github.com/abubakarsiddik31/axiom-wiki/compare/v0.7.1...v0.7.2
[0.7.1]: https://github.com/abubakarsiddik31/axiom-wiki/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/abubakarsiddik31/axiom-wiki/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/abubakarsiddik31/axiom-wiki/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/abubakarsiddik31/axiom-wiki/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/abubakarsiddik31/axiom-wiki/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/abubakarsiddik31/axiom-wiki/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/abubakarsiddik31/axiom-wiki/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/abubakarsiddik31/axiom-wiki/releases/tag/v0.1.0
