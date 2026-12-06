---
title: Revisit
description: Spaced resurfacing of captured pages, so the videos and articles you save are not forgotten.
---

You capture a lot: a talk on a phone, an article from a browser. Most of it is never opened again. **Revisit** brings a page back after a day, then after longer and longer gaps, a light version of spaced repetition. It is deterministic and local. There is no model call anywhere in it.

## How a page gets scheduled

A page is scheduled when its frontmatter has a `revisit` block:

```yaml
revisit:
  next: "2026-12-07"   # the date it is next due
  interval: 3          # the gap, in days, that led to that date
  count: 2             # how many times you have reviewed it
  last: "2026-12-04"   # optional, your last review
  paused: true         # optional, keeps it out of the queue
```

Pages without the block are not scheduled and are never touched. Dates are your local calendar date.

Anything unreadable is ignored rather than failing: a missing or impossible `next` means the page is simply not scheduled, and a bad `interval`, `count`, `last` or `paused` falls back to its default.

### Auto-enroll

Source pages made from a link are scheduled automatically, with the first look the next day:

- links shared through [Scout](/commands/scout) (including a browser extension or share sheet),
- `axiom-wiki clip` followed by ingest, and the web **Sources → Clip** action,
- `axiom-wiki ingest <url>` and the web ingest action given a URL.

Not scheduled automatically: pages you write or save by hand, local files you ingest (including a file dropped into Scout), notes in the inbox, and bulk imports. Schedule any page yourself with `axiom-wiki revisit enroll <page>` or the **Revisit** control on its page.

Turn auto-enroll off with `revisit.autoEnroll` in `axiom/config.json` (or **Settings → Revisit**):

```json
{ "revisit": { "autoEnroll": true, "dailyLimit": 10 } }
```

`dailyLimit` (1 to 100, default 10) caps how many cards the queue and the digest show at once. The rest wait, and the count of what is held back is shown. Re-ingesting a source never resets a schedule, and if a model rewrites a page during ingest and drops the `revisit` block, ingest puts it back.

## The ladder

Intervals follow a fixed ladder, in days:

```
1 → 3 → 7 → 14 → 30 → 60 → 120 → 240
```

| Rating | What it means | New gap |
|---|---|---|
| **Again** | You forgot it | Back to 1 day |
| **Good** | You remembered | The next rung |
| **Easy** | It was obvious | Skip a rung |

The next date is counted from the day you review, not from the old due date, so a page that is a month overdue does not get a month of credit. A gap that sits between two rungs (a custom `--days`) counts as the rung below it, and 240 days is the ceiling. **Snooze** moves the due date only; the gap and the review count stay.

## What is due, and in what order

A page is due when `next` is today or earlier and it is not paused. The queue is ordered most overdue first, then the pages you have reviewed least, then by id, so the same wiki always gives the same order. Each card carries the title, the summary, your own `## My notes` text (the block [Scout](/commands/scout) writes, or a section you wrote), and the link back to the original. For a video, the link opens at the first moment you noted.

## Where to use it

- **Terminal:** [`axiom-wiki revisit`](/commands/revisit) lists what is due, `--digest` prints a short Markdown summary, and `rate`, `snooze`, `pause`, `resume`, `enroll` and `unenroll` change a page.
- **Web:** the **Revisit** page shows one card at a time with **Again**, **Good**, **Easy**, **Snooze** and **Pause**. Keys `1`, `2`, `3` rate and `S` snoozes. The sidebar shows how many are due, the overview has a **Due for revisit** card, and every page has a **Revisit** control. On a read-only server the buttons are disabled.
- **From an agent (MCP):** ask "what should I revisit today?". `get_revisit_queue` (read-only) returns the due pages, most overdue first, with notes and links. `rate_revisit` records a review and is available over MCP only, not to the ingest or query agent.

## Changes and the log

Every change (rate, snooze, pause, resume, enroll, unenroll) rewrites only the `revisit` lines of that one page and leaves every other key, comment and the body exactly as they were. It takes the same compilation lock as ingest and `maintain`, appends `## [date] revisit | rate good sources/my-video` to `wiki/log.md` (a `revisit` line is never read as an ingested source), and commits just that page and the log in a git wiki. A busy wiki refuses the change and nothing is written.

Each rating is its own commit, so a session of twenty reviews makes twenty small commits in a git-backed wiki.

## Privacy

Everything is local. The schedule lives in your page files, the queue is computed from them on demand, and nothing is sent anywhere. The only network access in the neighbourhood is the clipping you already chose to do.

## For the desktop shell

`GET /api/v1/overview` includes `revisitDue`, and `GET /api/v1/revisit` includes `dueCount`, both computed on the server. The [desktop app](/guides/desktop) does not send notifications yet; when it does, that is the number to watch.
