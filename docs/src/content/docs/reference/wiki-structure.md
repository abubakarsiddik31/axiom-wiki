---
title: Wiki Structure
description: Directory layout and page frontmatter schema.
---

## Directory layout

### Local wiki (inside a project)

```
my-project/
  axiom/                  # Everything lives here
    config.json           # Local config (provider, model, paths, obsidianCompat)
    state.json            # Compilation state (SHA-256 hashes, concepts, frozenSlugs)
    map-state.json        # Autowiki/sync state (pages, git hash)
    search.index          # Orama search index (binary/JSON)
    raw/                  # Source files to ingest
      .axiomignore
      assets/
    wiki/
      pages/
        entities/         # People, places, organisations
        concepts/         # Ideas, topics, theories
        sources/          # One summary per source file
        analyses/         # Filed answers, comparisons
      index.md            # Page catalog (by category)
      moc.md              # Map of Content (by tag)
      log.md              # Operation history
      usage.log           # Token usage and cost
      schema.md           # Wiki conventions
```

### Global wiki (personal knowledge base)

```
~/axiom/
  state.json              # Compilation state (SHA-256 hashes, concepts, frozenSlugs)
  map-state.json          # Autowiki/sync state
  search.index            # Orama search index
  raw/                    # Source files to ingest
    .axiomignore
    assets/
  wiki/
    pages/
      entities/
      concepts/
      sources/
      analyses/
    index.md
    moc.md
    log.md
    usage.log
    schema.md
```

:::note
Before v0.5.0 the default was `~/my-wiki/`. See the [migration guide](/axiom-wiki/guides/migration) if upgrading.
:::

Global config lives in your OS config directory (`~/.config/axiom-wiki/` on macOS/Linux).

## Page frontmatter

Every wiki page uses this YAML frontmatter:

```yaml
---
title: "Alan Turing"
summary: "British mathematician and pioneer of computer science"
tags: [mathematics, computing, ai]
category: entities
sources: ["turing-biography.pdf"]
updatedAt: "2026-04-10"
---
```

A page can also carry an optional `revisit` block, which schedules it for another look (see [Revisit](/guides/revisit)). It is written and updated by `axiom-wiki revisit` and the web app, and ingest leaves it in place:

```yaml
revisit:
  next: "2026-12-07"
  interval: 3
  count: 2
```

## Categories

| Category | Contains |
|----------|----------|
| `entities` | People, places, organisations, named things |
| `concepts` | Ideas, topics, themes, theories |
| `sources` | One summary page per raw source file |
| `analyses` | Filed answers, comparisons, syntheses |

## Cross-references

Internal links use wiki-link syntax:

```
[[entities/alan-turing]]
[[concepts/turing-completeness]]
```

With `obsidianCompat: true` in config, links use bare names instead:

```
[[alan-turing]]
[[turing-completeness]]
```

Axiom's graph parser handles both formats — bare names default to the `entities/` category.

## Source citations & Forensic Proof

Wiki pages use paragraph-level citations to trace information back to source files:

```markdown
Alan Turing was a British mathematician who made foundational contributions
to computer science and artificial intelligence. ^[turing-biography.pdf#p. 14 | grade: data]

His work at Bletchley Park was instrumental in breaking the Enigma code. ^[turing-biography.pdf#p. 82] ^[intelligence-trap.md#14:20 | grade: anecdote]
```

Every factual paragraph cites the source file(s) it was derived from.

### Citation Locators & Claim Grading

In **Forensic Mode**, Axiom mechanically verifies citations against raw source files to guarantee **zero hallucinated citations**:

- **Page locators**: `^[paper.pdf#p. 14]` or `^[paper.pdf#page 14]`
- **Timestamps**: `^[interview.md#12:45]`
- **Section slugs**: `^[spec.md#architecture]`
- **Line numbers**: `^[code.ts#L42]`
- **Exact quotes**: `^[transcript.md#"founder sales"]`
- **Claim grades**: `| grade: data` (empirical evidence), `| grade: anecdote` (individual story with sample count), `| grade: outcome` (measurable result), or `| grade: assertion` (unsupported claim).

Run `axiom-wiki lint --forensic` (or `--strict`) to execute a deterministic citation audit. It exits with code `1` if any missing source files or unverified locators are detected, making it ideal as a CI check or pre-commit git hook.

## Map of Content (moc.md)

The `moc.md` file is an auto-generated tag-grouped index. While `index.md` organizes pages by category, `moc.md` groups them by tag — each page appears under every tag it has:

```markdown
## machine-learning
- [[pages/concepts/gradient-descent]] — Gradient Descent
- [[pages/concepts/neural-networks]] — Neural Networks

## history
- [[pages/entities/alan-turing]] — Alan Turing
```

It is rebuilt automatically after every ingest, watch, clip, and autowiki operation.

## Index and log

The `index.md` and `log.md` files are plain text — parseable with standard Unix tools:

```bash
grep "^## \[" wiki/log.md | tail -5       # last 5 operations
grep "ingest" wiki/log.md | wc -l          # total sources ingested
grep "ingest" wiki/usage.log               # cost breakdown per ingest
```

Each line is `## [date] kind | entry`. Besides `ingest` and `query`, the log records `maintain` and `revisit` (for example `## [2026-12-06] revisit | rate good sources/my-video`). Only `ingest` lines count as ingested sources.
