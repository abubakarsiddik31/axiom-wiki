---
title: revisit
description: See which captured pages are due for another look, and rate, snooze, enroll, pause or resume them.
---

```bash
axiom-wiki revisit                          # what is due today
axiom-wiki revisit --digest                 # a short Markdown digest
axiom-wiki revisit --digest --json          # the same digest as JSON
axiom-wiki revisit rate <page> <again|good|easy>
axiom-wiki revisit snooze <page> <days>
axiom-wiki revisit enroll <page> [--days <n>]
axiom-wiki revisit unenroll <page>
axiom-wiki revisit pause <page>
axiom-wiki revisit resume <page>
```

`revisit` resurfaces pages you captured so you do not forget them. It never calls a model and never rewrites prose: it reads a small schedule from each page's frontmatter and orders what is due. See [Revisit](/guides/revisit) for how the schedule works.

`<page>` is a page id such as `sources/my-video`. The `wiki/pages/sources/my-video.md` path also works, and so does a bare slug when exactly one page has it.

## Listing

With no action, `revisit` prints what is due (most overdue first, then pages you have reviewed least), the reader's own `## My notes` text, the link back to the original, and the next few pages coming up. It exits `0` when nothing is due, so it is safe in scripts and cron jobs.

| Option | Description |
|---|---|
| `--digest` | Print a capped Markdown digest grouped into overdue and due today |
| `--json` | With no action, the whole plan as JSON. With `--digest`, the digest as JSON. With a change, the result as JSON |
| `--limit <n>` | Most pages to list (default: `revisit.dailyLimit`, 10) |

The digest stops at the limit and at roughly 4,000 characters and says how many more are waiting.

## Changing a schedule

| Action | Effect |
|---|---|
| `rate <page> again` | Forgot it. Back tomorrow, and the gap starts over |
| `rate <page> good` | Remembered. Next rung up the ladder |
| `rate <page> easy` | Obvious. Skip a rung |
| `snooze <page> <days>` | Push the due date to that many days from today (1 to 365). The gap and review count stay |
| `enroll <page>` | Schedule the page for tomorrow (`--days <n>` to start later). Does nothing if it is already scheduled |
| `unenroll <page>` | Remove the schedule |
| `pause <page>` / `resume <page>` | Keep a page out of the queue, or bring it back. A resumed page is due today at the earliest, never weeks overdue |

Rating a paused page also resumes it.

Each change edits only the `revisit` lines in that one page's frontmatter, takes the compilation lock (a busy wiki refuses with the holder's pid), appends a `revisit` line to `wiki/log.md`, and commits just that page and the log when the wiki is a git repository. `index.md`, `moc.md` and the semantic index are not touched, because the page's title, summary, tags and text do not change.

## Related

- [Revisit guide](/guides/revisit) — the ladder, auto-enroll, privacy, MCP.
- [serve](/commands/serve) — the **Revisit** page and `GET /api/v1/revisit`.
- [mcp](/commands/mcp) — `get_revisit_queue` and `rate_revisit`.
