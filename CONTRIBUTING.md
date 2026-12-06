# Contributing to Axiom Wiki

Thanks for your interest in contributing. This guide covers everything you need to get started.

---

## Table of Contents

- [Code of Conduct](#code-of-conduct)
- [Ways to Contribute](#ways-to-contribute)
- [Development Setup](#development-setup)
- [Project Structure](#project-structure)
- [Making Changes](#making-changes)
- [Submitting a Pull Request](#submitting-a-pull-request)
- [Commit Style](#commit-style)
- [Where to Start](#where-to-start)

---

## Code of Conduct

Be respectful. Disagreement is fine; rudeness is not. We're all here to build something useful.

---

## Ways to Contribute

| Type | How |
|------|-----|
| Bug report | [Open an issue](https://github.com/abubakarsiddik31/axiom-wiki/issues/new?template=bug_report.md) |
| Feature request | [Open an issue](https://github.com/abubakarsiddik31/axiom-wiki/issues/new?template=feature_request.md) |
| Fix a bug | Open an issue first (for anything non-trivial), then a PR |
| New file type | Add a handler in `src/core/files.ts`, open a PR |
| New LLM provider | Add to `src/config/models.ts` and `src/agent/index.ts`, open a PR |
| Documentation | PRs welcome without an issue |
| UI/UX improvement | Describe the problem first in an issue |

---

## Development Setup

**Requirements:** Node.js ≥ 22.13, pnpm

```bash
git clone https://github.com/abubakarsiddik31/axiom-wiki.git
cd axiom-wiki
pnpm install
pnpm build
```

Run a command directly without installing globally:

```bash
pnpm dlx tsx bin/axiom-wiki.ts init
pnpm dlx tsx bin/axiom-wiki.ts ingest path/to/file.md
```

Watch mode for development (recompiles on save):

```bash
pnpm dev
```

After any code change, compile and check for errors:

```bash
pnpm build        # CLI (strict TypeScript)
pnpm build:web    # frontend type-check + production build → dist/web
pnpm build:all    # both
```

Tests and type checks:

```bash
pnpm test            # Vitest
pnpm typecheck:web   # frontend-only type check
```

### End-to-end tests (web UI)

The web UI has a browser suite driven by [Portolan](https://github.com/abubakarsiddik31/portolan) (`npm i -g @abubakarsiddiik/portolan`, Node ≥ 22.12, Chrome or Chromium; set `CHROME_PATH` if it is not found). It needs no LLM and no API key.

```bash
pnpm e2e                          # rebuilds dist/ if stale, seeds, serves, runs every case
pnpm e2e --suite read             # one suite (read | write)
pnpm e2e --case read/overview     # one case
pnpm e2e --serve                  # seed and serve only, for writing a case by hand
pnpm e2e --keep                   # keep the temp directory for inspection
```

`scripts/e2e/seed.ts` builds a throwaway project (122 pages, two inbox notes, three files in `raw/`, one dead link, one orphan, a git repo for history) in a temp directory. `scripts/e2e/run.ts` serves it from `dist/` with `serve --allow-write` on `127.0.0.1:17170` under an isolated `HOME`, so your real Axiom config and wiki are never touched (the runner hashes the real global config before and after and fails if it changed).

Cases are JSON files in `.portolan/qa/cases/<suite>/`. The `read` suite runs first and may assert exact counts from the seed; the `write` suite runs last and mutates the temp wiki, so keep write cases independent and do not assert absolute totals in them. To add one:

1. Run `pnpm e2e --serve`, then write `.portolan/qa/cases/read/<name>.json` (steps, then `expect` checks). Target elements by role and accessible name, never CSS. Page text is read as rendered, so text that the UI upper-cases (section labels, buttons) must be matched upper-cased, and a phrase that spans two elements will not match.
2. `portolan qa run --case read/<name> --allow-unverified` against the served wiki. Failure evidence (`view.txt`, `text.txt`, `result.json`) lands in `.portolan/state/qa/runs/`.
3. If the seed changes a number a case asserts, update `FIXTURE` and the case together; `seedProject` fails loudly when the fixture drifts.

The seed also carries spaced-revisit and Scout data, so the Revisit and Scout pages have something to show:

- Nine existing pages get a `revisit:` schedule (five due with 9, 4, 2, 1 and 0 days overdue, three upcoming, one paused), so no page count changes. The most overdue card is `sources/raft-paper`: it has a `## My notes` block with a YouTube `?t=754` link and its raw file carries a `source_url`. `entities/spanner` stays unscheduled for the enroll flow. Dates are relative to the day of the run.
- Five Scout queue items (two queued, one running with a phase and message, one compiled, one failed) are written through `queueShare` and `appendScoutEvent`; no worker runs.
- The `write` cases that touch Revisit rate, snooze and pause a queue they all share, so the runner runs each write case on its own and calls `resetRevisitFixture` first, waiting until `/api/v1/revisit` reflects it. If you run a write case by hand against `pnpm e2e --serve`, restart the server (or call that function) between runs.
- Notes for authoring: `press` acts on a `target` locator (default: the first textbox), so give it one, for example a link on the page; `select` takes the option value, not its label; `check`/`uncheck` do not fire React's onChange on controlled checkboxes, so use `click`; and `ordinal` is zero-based.

`.portolan/config.json`, the policy, maps and `qa/` specs are committed. `.portolan/state/` (database, traces, evidence) is ignored. Cases are drafts in a fresh clone, so the runner uses `--allow-unverified`. The CI job is `.github/workflows/e2e.yml` and runs on manual dispatch.

---

## Project Structure

```
apps/
  web/                  ← Vite + React + TypeScript + Tailwind frontend
    src/pages/          ← Overview, Pages, PageView, Search, Graph
    src/components/     ← AppShell, Markdown, Icons, UI primitives
bin/
  axiom-wiki.ts         ← CLI entry point (Commander.js)
src/
  server/
    index.ts            ← node:http server for `serve`
    api.ts              ← read-only /api/v1 JSON API
    static.ts           ← serves dist/web with SPA fallback
    render.ts           ← Markdown/link rendering shared with SSR fallback
  agent/
    index.ts            ← Creates the Mastra agent
    tools.ts            ← All 16 agent tools
    prompts.ts          ← System prompt and wiki conventions
    types.ts            ← Shared types (CoreMessage)
  cli/
    index.tsx           ← Maps commands to Ink screen components
    screens/
      home.tsx          ← Interactive REPL shell
      ingest.tsx        ← Ingest screen
      watch.tsx         ← Watch mode screen
      clip.tsx          ← Web clipper screen
      sources.tsx       ← Source management screen
      review.tsx        ← Contradiction review screen
      query.tsx         ← Query screen
      status.tsx        ← Status screen
      model.tsx         ← Model switcher
      init.tsx          ← Setup wizard
      embed.tsx         ← Semantic search management
  core/
    wiki.ts             ← Atomic wiki I/O (read/write/index/log/snapshot)
    files.ts            ← File reading, Google Files API upload, message building
    sources.ts          ← Ingested source tracking via log.md
    usage.ts            ← Token cost calculation and usage.log
    clip.ts             ← Web clipper (fetch + Readability + save)
    watcher.ts          ← Chokidar file watcher with .axiomignore
    search.ts           ← Hybrid search engine
    embeddings.ts       ← Multi-provider vector generation
    indexing.ts         ← Full and incremental semantic indexing
    search/
      orama-store.ts    ← Orama v3 search index management
  config/
    index.ts            ← conf-based persistent config
    models.ts           ← Provider and model definitions with pricing
  mcp/
    server.ts           ← MCP server exposing all tools via stdio
```

**Key conventions:**
- ESM modules — use `.js` extensions in all relative imports (even for `.ts` source files)
- `"module": "NodeNext"` in tsconfig — no CommonJS
- Ink 5 + React 18 for all terminal UI
- All wiki writes go through `writePage()` in `wiki.ts` — atomic via `.tmp` rename

---

## Making Changes

### Adding a new file type

1. Add the extension to `SUPPORTED_EXTS` in `src/core/files.ts`
2. Add a handler branch in `readSourceFile()` that returns a `SourceFile`
3. If the format is binary (like PDF), set `isBase64: true` and handle it in `buildIngestMessage()`

### Adding a new LLM provider

1. Add the provider entry to `PROVIDERS` in `src/config/models.ts` with model list and pricing
2. Add the provider case in `createAxiomAgent()` in `src/agent/index.ts`
3. Add the API key env var and setup step in `src/cli/screens/init.tsx`

### Adding a new agent tool

1. Define the tool in `src/agent/tools.ts` using `createTool()` from Mastra
2. Add it to the tools array in `src/agent/index.ts`
3. Expose it in `src/mcp/server.ts` if it should be available via MCP

### Modifying the system prompt

Edit `src/agent/prompts.ts`. The prompt defines all wiki conventions — be precise about any new behaviour you add.

---

## Submitting a Pull Request

1. Fork the repo and create a branch from `main`
2. Make your changes
3. Run `pnpm build:all` and `pnpm test` — both must pass
4. Open a PR against `main` with a clear title and description
5. Link the related issue if one exists

**PR checklist:**
- [ ] `pnpm build:all` passes clean
- [ ] `pnpm test` passes
- [ ] No new TypeScript `any` casts without a comment explaining why
- [ ] New behaviour is reflected in the README/docs if user-facing
- [ ] Commit messages follow the style below

---

## Commit Style

We use [Conventional Commits](https://www.conventionalcommits.org/):

```
feat(core): add support for .epub files
fix(cli): handle filenames with spaces in ingest screen
refactor(agent): extract buildIngestMessage to core/files
docs: update README with cost tracking section
chore(config): pin dependency versions for npm release
```

Types: `feat`, `fix`, `refactor`, `docs`, `chore`, `build`, `ci`

Scope is the affected layer: `core`, `cli`, `agent`, `config`, `mcp`, `ci`

---

## Where to Start

Good first issues are tagged [`good first issue`](https://github.com/abubakarsiddik31/axiom-wiki/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) on GitHub.

Areas that always welcome contributions:
- **New file types** — `.epub`, `.rtf`, `.csv`, `.pptx`
- **Provider pricing** — keep model pricing tables up to date as providers change rates
- **Error messages** — make failures more actionable for users
- **Documentation** — usage examples, walkthroughs, recipes

If you're unsure whether something is a good idea, open a discussion issue first. We'd rather talk it through than have you spend time on something that won't land.
