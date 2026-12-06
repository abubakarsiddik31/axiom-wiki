<p align="center">
  <a href="https://abubakarsiddik31.github.io/axiom-wiki">
    <img src="images/icon.svg" width="120" alt="Axiom Wiki logo" />
  </a>
</p>

<h1 align="center">Axiom Wiki</h1>

<p align="center">
  A knowledge base an LLM keeps up to date: compiles documents into a linked Markdown wiki that agents can query over MCP.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/axiom-wiki"><img src="https://img.shields.io/npm/v/axiom-wiki?color=blue" alt="npm version" /></a>
  <a href="https://github.com/abubakarsiddik31/axiom-wiki/actions/workflows/ci.yml"><img src="https://github.com/abubakarsiddik31/axiom-wiki/actions/workflows/ci.yml/badge.svg" alt="CI status" /></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-%3E%3D22.13-10b981.svg" alt="Node.js 22.13 or newer" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Elastic%202.0-0ea5e9.svg" alt="License: Elastic License 2.0" /></a>
</p>

<p align="center">
  <a href="https://abubakarsiddik31.github.io/axiom-wiki"><strong>Documentation</strong></a> ·
  <a href="https://abubakarsiddik31.github.io/axiom-wiki/getting-started/quick-start/"><strong>Quick start</strong></a> ·
  <a href="https://abubakarsiddik31.github.io/axiom-wiki/release-notes/"><strong>Release notes</strong></a> ·
  <a href="CHANGELOG.md"><strong>Changelog</strong></a>
</p>

<p align="center">
  <img src="images/web-app.png" width="840" alt="The Axiom Wiki web app showing a compiled page with cited claims, backlinks and related pages" />
</p>

Axiom Wiki reads your PDFs, Markdown, web pages, YouTube transcripts and codebases, and writes a cross-linked wiki of plain Markdown pages with YAML frontmatter. When a source changes, only the affected pages are rebuilt. You browse the result in the terminal, in a local web app, in [Obsidian](https://abubakarsiddik31.github.io/axiom-wiki/guides/obsidian/), or from an AI agent through MCP.

The idea comes from Andrej Karpathy's [llm-wiki](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) gist: instead of re-deriving answers from raw chunks on every question, have an LLM compile what it reads into a wiki once and keep it current.

> **Status:** pre-1.0 (see the [latest release](https://github.com/abubakarsiddik31/axiom-wiki/releases/latest)). Commands and the on-disk layout can still change between minor versions; breaking changes are listed in the [changelog](CHANGELOG.md).

## Why Axiom Wiki?

- **Compiled, not retrieved:** synthesis happens at ingest time and is updated incrementally, using SHA-256 hashes of each source. Reading the wiki costs no tokens.
- **Plain files you own:** every page is Markdown with `[[wiki-links]]`, backlinks and tags. No database, no lock-in.
- **Checkable citations:** claims cite a page, line, timestamp or exact quote, and `axiom-wiki lint --forensic` verifies those locators against the raw source. It exits with code 1 on a bad reference, so it works in CI.
- **Hybrid search:** BM25 keyword search plus vector embeddings (Gemini, OpenAI or local Ollama) in an embedded [Orama](https://orama.com) index, with optional reranking.
- **Agent-ready:** an [MCP server](https://abubakarsiddik31.github.io/axiom-wiki/guides/mcp/) lets Claude Code, Cursor and Windsurf read, search and update the wiki.
- **Works offline:** run the whole pipeline against a local model with [Ollama](https://abubakarsiddik31.github.io/axiom-wiki/guides/ollama/).

### How it compares

| | Vector RAG | Axiom Wiki |
|---|---|---|
| When answers are synthesized | At query time, every time | At ingest time, then updated incrementally |
| Storage | Embeddings in a vector database | Markdown files on disk |
| Relationships between documents | Lost when documents are chunked | Explicit links, backlinks and tags |
| Verifying a claim | Trust the answer | Follow the citation to the source location |
| Token cost | On every query | When sources change |

Axiom Wiki is not a replacement for RAG over millions of documents. It is built for a personal or project-sized corpus that you want to read, edit and keep.

## Installation

Requires Node.js 22.13 or newer.

```bash
npm install -g axiom-wiki      # or: pnpm add -g axiom-wiki
```

Or run it without installing: `npx axiom-wiki init`. See [Installation](https://abubakarsiddik31.github.io/axiom-wiki/getting-started/installation/) for Docker and building from source. `axwiki` is a shorter alias for the `axiom-wiki` command.

## Quick start

```bash
axiom-wiki init                       # choose scope, LLM provider, API key and folders
cp ~/Documents/paper.pdf axiom/raw/   # drop sources into raw/ (the path depends on your init choices)
axiom-wiki ingest                     # compile new and changed sources into wiki pages
axiom-wiki query "What does the paper conclude?"
axiom-wiki serve --open               # browse the wiki and link graph at http://127.0.0.1:1717
```

Other ways to get content in:

```bash
axiom-wiki ingest https://youtu.be/zjkBMFhNj_g       # a YouTube transcript (downloads yt-dlp on first use)
axiom-wiki clip https://example.com/article           # an article, saved into raw/
axiom-wiki import ~/ObsidianVault --dry-run           # plan a bulk import first
axiom-wiki autowiki                                   # map a whole codebase into a wiki
```

## Commands

| Task | Commands |
|---|---|
| Build the wiki | `init`, `ingest`, `import`, `clip`, `watch`, `scout`, `autowiki` (alias `map`), `sync` |
| Ask and explore | `query`, `threads`, `serve`, `graph`, `sources`, `export`, `revisit` |
| Keep it healthy | `lint`, `review`, `maintain`, `status` |
| Models and agents | `model`, `auth`, `embed`, `rerank`, `mcp`, `setup-agent` |

Run `axiom-wiki --help` for every option, or see the [command reference](https://abubakarsiddik31.github.io/axiom-wiki/commands/init/).

## Use it from an AI agent

```bash
axiom-wiki setup-agent     # writes MCP config for your agent tools
```

Or add it by hand, for example in Claude Code:

```json
{
  "axiom-wiki": {
    "command": "axiom-wiki",
    "args": ["mcp"]
  }
}
```

The server exposes tools such as `read_page`, `search_wiki`, `write_page`, `ingest_source`, `get_backlinks` and `verify_citations`, plus planning tools like `plan_with_wiki` and `check_before_commit`. Details are in the [MCP guide](https://abubakarsiddik31.github.io/axiom-wiki/guides/mcp/).

## Supported LLM providers

Google Gemini (recommended, has a free tier), OpenAI, Anthropic, OpenRouter, DeepSeek, Groq, Mistral AI, xAI, and Ollama for fully local use. Switch at any time with `axiom-wiki model`. Model lists, pricing notes and free-tier details are in the [providers reference](https://abubakarsiddik31.github.io/axiom-wiki/reference/providers/).

## What a wiki looks like

```text
axiom/
├── raw/                 # your sources (PDF, Markdown, DOCX, HTML, images, ...)
├── state.json           # SHA-256 hashes and source-to-page mappings
└── wiki/
    ├── pages/           # entities/, concepts/, sources/, analyses/
    ├── index.md         # catalog of every page
    ├── moc.md           # map of content, grouped by tag
    └── log.md           # append-only operation log
```

A page looks like this:

```markdown
---
title: "Distributed Consensus"
summary: "Protocols enabling distributed nodes to agree on a shared state."
tags: [systems, consensus]
category: concepts
sources: ["raft-paper.pdf"]
updatedAt: "2026-04-12"
---

Consensus algorithms keep a replicated state machine consistent across unreliable
machines. ^[raft-paper.pdf#p. 3 | grade: data]

Unlike [[entities/paxos]], [[concepts/raft]] separates leader election from log replication.
```

The full layout is in the [wiki structure reference](https://abubakarsiddik31.github.io/axiom-wiki/reference/wiki-structure/).

## Getting help

| For | Go to |
|---|---|
| Usage questions and how-tos | The [documentation](https://abubakarsiddik31.github.io/axiom-wiki) |
| Bugs and feature requests | [GitHub Issues](https://github.com/abubakarsiddik31/axiom-wiki/issues/new/choose). For bugs, include your `axiom-wiki --version`, provider and the error output |
| Security vulnerabilities | Follow [SECURITY.md](SECURITY.md). Please do not open a public issue |

## Contributing

Contributions are welcome. To get set up:

```bash
git clone https://github.com/abubakarsiddik31/axiom-wiki.git && cd axiom-wiki
pnpm install
pnpm build
pnpm test
```

Then read [CONTRIBUTING.md](CONTRIBUTING.md) for the code layout and pull request process. Good places to start are the [`good first issue`](https://github.com/abubakarsiddik31/axiom-wiki/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) issues. Coding agents should read [AGENTS.md](AGENTS.md).

## Support the project

If Axiom Wiki saves you time, you can sponsor it on [GitHub](https://github.com/sponsors/abubakarsiddik31), [Ko-fi](https://ko-fi.com/abubakarsiddik) or [Open Collective](https://opencollective.com/axiom-wiki).

## License

[Elastic License 2.0](LICENSE). You can use, copy, modify and redistribute the code, but you may not offer it to others as a hosted or managed service, or circumvent license-key functionality. This makes it source-available rather than open source in the [OSI sense](https://opensource.org/osd). Read the license for the exact terms.

## Star history

<p align="center">
  <a href="https://star-history.com/#abubakarsiddik31/axiom-wiki&Date">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=abubakarsiddik31/axiom-wiki&type=Date&theme=dark" />
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=abubakarsiddik31/axiom-wiki&type=Date" />
      <img alt="Star history chart" src="https://api.star-history.com/chart?repos=abubakarsiddik31/axiom-wiki&type=Date" width="800" />
    </picture>
  </a>
</p>
