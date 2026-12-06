---
title: scout
description: Always-on intake — hand the wiki a link or a note, tag it @scout.
---

```bash
axiom-wiki scout                          # start the listener
axiom-wiki scout --share https://youtu.be/… --tags read-later
axiom-wiki scout --status
axiom-wiki scout --once                   # drain the queue and exit
```

**Scout** is the wiki's front door. It is an always-on intake agent: you hand it a link or a note, from wherever you are, and it queues the hand-off, clips it, and compiles it into the wiki. There is no platform integration to maintain — a share sheet, `curl`, a dropped file, a pasted thread, or another agent all produce the same thing: a queue item.

Mention it as **`@scout`**. Tags in the shared text (`#read-later`) become page tags.

## Why a queue

Scout separates *capturing* from *compiling*. A phone share should return in milliseconds, not wait for a transcript download and an LLM pass. The queue is an append-only event log at `scout/queue.jsonl`, so:

- a share is durable the moment it returns;
- a crash mid-drain leaves a visible `running` item, not a lost one, and the next drain puts it back in the queue (see [Interrupted drains](#interrupted-drains));
- the same link shared twice is one item (a second share adds its note and timestamp to it instead of being dropped);
- `--status` and the web page replay the log into the current view.

The compilation lock is still respected. If `ingest`/`watch`/`clip` is running, Scout leaves the rest of the queue for the next pass instead of racing it. That includes the case where another process takes the lock just as Scout starts an item: the item goes back to `queued` (it is not counted as a failed attempt), the drain stops, and a status line says the wiki is busy. Nothing is marked `failed` because of a busy wiki.

## Starting the listener

```bash
# Loopback only (a shortcut or curl on this machine)
axiom-wiki scout

# Accept shares from your phone on the same network
axiom-wiki scout --host 0.0.0.0

# Run it alongside the web UI
axiom-wiki serve --allow-write --scout
```

On start it prints the share endpoint, the token, and the drop folder. The token is generated on first use and stored at `scout/token` (mode `0600`). **Every request except `/healthz` needs it.**

| Option | Description |
|---|---|
| `--status` | Show the queue, the listener heartbeat, and the last 25 items |
| `--share <value>` | Queue a URL (or a note) and exit |
| `--text <text>` | Extra context for `--share`, or a note on its own |
| `--file <path>` | Queue a file to ingest |
| `--tags <a,b>` | Comma-separated tags |
| `--once` | Scan the drop folder, drain the queue once, and exit |
| `--no-ingest` | Clip links into `raw/` but do not compile them |
| `--port <port>` | Listener port (default `1719`) |
| `--host <host>` | Listener host (default `127.0.0.1`) |
| `--limit <n>` | Maximum items per drain (default `5`) |
| `--json` | Machine-readable output |

## Sharing from a phone

The listener speaks plain HTTP, so any share sheet that can POST works. On iOS or Android, make a Shortcut that:

1. receives a URL from the share sheet;
2. sends `POST http://<your-machine>:1719/share` with the header
   `X-Scout-Token: <token>` and the JSON body `{"url": "…"}`;
3. optionally adds tags.

The equivalent from a terminal:

```bash
curl -X POST http://127.0.0.1:1719/share \
  -H "X-Scout-Token: $(cat axiom/scout/token)" \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://youtu.be/dQw4w9WgXcQ","tags":["read-later"]}'
```

For phone → laptop, bind `--host 0.0.0.0`. The token is the only credential; keep it out of screenshots. On a shared network, prefer a VPN or a local-only shortcut.

## Pasting a thread or a doc

Post the text to `/text` (or paste it into **Scout → Share** in the web app):

```bash
curl -X POST http://127.0.0.1:1719/text \
  -H "X-Scout-Token: $(cat axiom/scout/token)" \
  -H 'Content-Type: application/json' \
  -d '{"text":"@scout this thread is worth keeping #read-later\nhttps://example.com/post"}'
```

Scout extracts every link, treats the surrounding prose as the note for that link, and applies every `#tag` to the resulting source page. Text with **no** link becomes an inbox note, so a thought and a link take the same path.

## Notes, titles and timestamps

`POST /share` (and `POST /text`, the web `scout/share` action, and the `scout_share` agent tool) accept more than a link:

```json
{
  "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
  "tags": ["read-later"],
  "note": "the argument about incentives starts here",
  "title": "What the tab said",
  "capturedAt": "2026-02-01T10:00:00Z",
  "anchor": { "kind": "time", "seconds": 754, "label": "incentives" }
}
```

| Field | Rule |
|---|---|
| `note` | Your own words, up to 4000 characters (longer is truncated). |
| `title` | Up to 300 characters (longer is truncated). Used as the title of an inbox note and shown in the queue. |
| `capturedAt` | ISO 8601 date or date-time. Anything else is rejected with `400`. Stored as a UTC ISO string. |
| `anchor` | `{ "kind": "time", "seconds": <0 to 360000>, "label"?: string }`. A negative, non-numeric, non-finite or too large `seconds` is rejected with `400`. Fractions are rounded down. It describes the primary link: `url`, or the first link found in `text`. |

Unknown JSON fields are still ignored. When the link is a YouTube URL with `?t=`, `&start=` or `#t=` and you give no `anchor`, Scout reads the time from the URL before it canonicalizes the link. An explicit `anchor` wins.

### What the note does

- **It reaches ingest.** The note (and every later note on the same item) is passed to the compile step as context, labelled as the reader's own comments rather than source material.
- **It stays on the page.** After the source page is compiled, Scout writes a deterministic `## My notes` block at the end of the page, wrapped in `<!-- scout:notes -->` markers so it can be replaced in place. For a YouTube source each entry with a timestamp links to `https://youtu.be/<id>?t=<seconds>`, using the verified video id. Any other source lists the time as plain text: Scout never invents a link. Text notes get the same block.
- **It cannot inject anything.** Each note is collapsed to one line, `<`, `>` and `&` become entities, and Markdown punctuation is escaped, so a hostile note cannot add HTML, links, wiki-links, headings, a frontmatter fence, or a marker. The page still renders through the normal sanitizer.

### Sharing the same thing again

The dedupe key is unchanged (one item per video or URL), but a repeat share is no longer silently dropped. Its note and anchor are appended to the existing item (up to 50 entries, no exact duplicates) and the item is returned under `duplicates` with the same shape, now showing the merged `meta`. If the item is already compiled, the next drain rewrites its `## My notes` block under the compilation lock and logs a `maintain | scout notes added to …` line; if the wiki is busy the entries wait on the item and are written on a later pass. Nothing is re-ingested.

## Content from a browser extension

A browser extension runs in your signed-in browser, so it can read things the server cannot: a YouTube transcript that `yt-dlp` gets bot-checked or rate-limited on, a login-walled article, or a page on `localhost` or your intranet (which the server refuses to fetch). `POST /share` therefore accepts an optional `content` object next to the usual fields, and Scout uses it instead of fetching anything.

```json
{
  "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
  "note": "the chorus",
  "content": {
    "kind": "transcript",
    "title": "Never Gonna Give You Up",
    "channel": "Rick Astley",
    "durationSeconds": 213,
    "language": "en",
    "automatic": true,
    "segments": [
      { "startMs": 0, "text": "We're no strangers to love" },
      { "startMs": 4000, "text": "You know the rules and so do I" }
    ]
  }
}
```

| Field | Rule |
|---|---|
| `kind` | `"transcript"` or `"article"`. Anything else is `400`. |
| `title` | Optional. Up to 300 characters (longer is truncated); newlines collapse to spaces. |
| `channel`, `language`, `durationSeconds`, `automatic` | Optional, transcript only. `channel` is truncated at 200 characters; `language` keeps letters, digits, `-` and `_` (35 at most); `durationSeconds` is a non-negative number; `automatic` is a boolean. A wrong type is `400`. |
| `segments` | Transcript cues, `[{ "startMs": <number>, "text": <string> }]`. At most 20,000 cues; `startMs` must be a finite, non-negative number; `text` must be a string. A bad entry is `400` and names its index. |
| `markdown` | The article body. For a transcript it is accepted as plain text when `segments` is absent (it is then written without timestamps). Ignored when a transcript has `segments`. |

A transcript needs `segments` or `markdown`; an article needs `markdown`. All the text together (every cue, or the body) is limited to 2,000,000 characters, and more is rejected with `400`. `content` only works together with a `url` (http or https); `content` with no `url`, or text that merely contains a link, is `400`. `POST /text` ignores `content`.

`POST /share` accepts a JSON body of up to **8 MB** so a long transcript fits. Every other route keeps the 1 MB limit. A body over the limit is answered with `400` and nothing is queued.

### What Scout does with it

- **The queue stays small.** The payload is not written to `scout/queue.jsonl`. It is stored atomically (mode `0600`) at `scout/payloads/<itemId>.json`, and the item carries only `hasContent: true` and `contentKind`. The API never returns the content, only those two fields.
- **No fetch at all.** When the drain reaches an item with a payload it writes the `raw/` file itself and does not call `yt-dlp`, readability or the network. A YouTube transcript uses the same layout as a server-side clip, with timestamped paragraphs, and reuses a transcript for the same video that is already in `raw/`. Anything else uses the clipped-article shape (`title`, `source_url`, `clipped_at`, then the Markdown). Both add `source_origin: extension` to the frontmatter. A transcript shared for a link that is not a YouTube video is written as timestamped text in the article shape.
- **Progress.** Because nothing is fetched, the item goes straight to `compiling`; there is no `fetching` or `transcribing` phase. Your note, timestamp and anchors still reach ingest and the `## My notes` block exactly as before.
- **Missing payload.** If the payload file is missing or unreadable at drain time, Scout falls back to the normal server-side clip and says so in the item's `message` (`Shared content was not available; fetching from the web`).
- **Cleanup.** The payload is deleted when the item is `done`, removed, or cleared. A failed item keeps it so a retry does not need the extension again. At the start of each drain, payloads older than 7 days whose item is gone, done or skipped are deleted.
- **Sharing again.** A repeat share of an item that already has content keeps the first payload (a compiled page is never rebuilt from a later share; the note and timestamp are still merged). A queued item that had no content takes the content from a later share. A repeat share of a `failed` item with new `content` replaces the payload and queues the item again.

### Security of client content

Content is untrusted text from the network, like a clipped page. It is written into `raw/` and read by the ingest model, and wiki pages are only ever rendered through the sanitizing Markdown renderer. Titles, channels and languages are reduced to one line before they reach the file, frontmatter is produced by the YAML writer (a title containing `---` or newlines cannot add keys or end the block), and the item id is validated as `scout_<hex>` before it becomes a path. The token and the loopback Host check apply to `/share` as before.

## Item shape

Every item returned by the API (`/queue`, `/items/:id`, the `/share` response, the web page) looks like this:

```json
{
  "id": "scout_3f9a1c2b7d10",
  "kind": "url",
  "url": "https://youtube.com/watch?v=dQw4w9WgXcQ",
  "tags": ["read-later"],
  "status": "running",
  "phase": "transcribing",
  "message": "Fetching the transcript",
  "attempts": 1,
  "meta": {
    "title": "What the tab said",
    "capturedAt": "2026-02-01T10:00:00.000Z",
    "entries": [
      { "at": "2026-02-01T10:00:00.000Z", "note": "the argument…", "anchor": { "kind": "time", "seconds": 754, "label": "incentives" } }
    ]
  },
  "result": { "pages": ["sources/…"], "notesApplied": 1, "webUrl": "http://localhost:1717/page/sources/…" }
}
```

- `status` is `queued`, `running`, `done`, `failed`, or `skipped`.
- `phase` is set while an item is queued or running: `fetching`, `transcribing` (YouTube), `compiling`, `indexing`, or `waiting`. It is cleared when the item finishes. `message` is the last human-readable line: the current step, `waiting for another job` when the wiki is busy, or the failure reason on a `failed` item (the same text as `lastError`).
- `hasContent` and `contentKind` appear when the share carried [client content](#content-from-a-browser-extension). They stay on the item after it is done, even though the payload itself has been deleted.
- `result.webUrl` is added only when the listener runs inside `serve --scout`, which knows the web address. A standalone `axiom-wiki scout` returns page ids in `result.pages` and no link.
- Progress is stored as `progress` events in `scout/queue.jsonl`, next to `annotate` and `notes` events. Older readers ignore event types they do not know.

## Reading status and progress

All routes need the token (header `X-Scout-Token`, `Authorization: Bearer`, or `?token=`) except where noted, and the loopback Host check applies to all of them.

| Route | Description |
|---|---|
| `GET /status` | With the token: `{ ok, version, worker: { pid, heartbeatAt, ingest }, draining, current: { id, phase, message } \| null, summary }`. Without a token (or with a wrong one) it returns only `{ ok, version }`, because any web page can read it. |
| `GET /items/:id` | `{ item }`, or `404` for an unknown or malformed id. |
| `GET /queue?ids=a,b,c` | `{ summary, items, missing }` for just those ids, in request order. At most 50 ids are looked up; if you send more, the response has `capped: 50`. Without `ids`, the usual newest-first list (`?limit=`, up to 200). |
| `POST /items/:id/retry` | Requeues a `failed` or `skipped` item and starts a drain (`202`). `404` for an unknown id, `409` for a `running` or `done` item. A `queued` item is returned unchanged. |
| `POST /share`, `POST /text` | As above. `400` with an `error` message for an invalid `anchor`, `capturedAt`, `title` or (on `/share`) `content`. `/share` accepts up to 8 MB, `/text` 1 MB. |
| `POST /drain` | Drain now. |

### Pairing a browser extension

The repository ships one: see the [Chrome extension](/guides/chrome-extension) guide. The steps below are the contract it follows, for anyone building another client.

1. Show the user `scout/token` once (the web **Scout** page shows it in write mode) and store it in the extension.
2. Probe `GET /status` without a token to learn the listener is up and its version; call it with the token to learn the token is accepted (the response then has `worker`).
3. Capture with `POST /share` and remember each returned `id` (look in both `added` and `duplicates`). Send the transcript or article text you already read as [`content`](#content-from-a-browser-extension) so the server does not have to fetch it.
4. Poll `GET /queue?ids=<remembered ids>` every 2 to 5 seconds while any item is `queued` or `running`, and stop when all are `done`, `failed` or `skipped`. Use `phase` and `message` for the label, `result.webUrl` for an "open in wiki" link, and `POST /items/:id/retry` for a failed item.
5. Treat a connection error from `/status` as "Scout is not running": the queue is durable, but nothing drains until the listener (or `axiom-wiki scout --once`) runs.

## Dropping a file

Anything placed in `scout/drop/` is picked up within a few seconds (or by `--once`):

- `.md`, `.txt` — parsed as a note or a set of links;
- `.url`, `.webloc` — the URL inside is extracted;
- any other supported source extension (`.pdf`, `.docx`, `.html`, images, CSV) — queued as a file ingest.

Processed files move to `scout/processed/`. A drop is already an explicit hand-off, so no `@scout` mention is needed.

## Agents and MCP

Agents get two tools:

- `scout_share` — `{ url?, text?, tags?, note?, title?, capturedAt?, anchor? }` (no `content`; that is for the HTTP listener) queues a hand-off (see [Notes, titles and timestamps](#notes-titles-and-timestamps)).
- `scout_queue` — returns the queue summary and recent items.

They are available to the wiki agent (`axiom-wiki query`) and to any MCP client connected with `axiom-wiki mcp`. An agent that finds something worth keeping can hand it over without blocking its own turn.

## Failures

A failed clip or ingest is marked `failed` with the error, never silently dropped. The web page and `--status` show it; **Retry** (or `scout/retry`) puts it back in the queue. The most common causes are a missing transcript, an unreachable URL, and an LLM authentication error — the last one means the source was clipped but not compiled, so fixing the key and retrying does not re-download it.

## Interrupted drains

An item is marked `running` before its work starts. If the process is killed mid-drain, nothing ever marks it finished. The next drain, while it holds the Scout drain lock, requeues every `running` item that started more than 15 minutes ago (or has no start time) and reports `Recovered an interrupted share`. A `running` item that started more recently is left alone. The interrupted attempt still counts toward the item's attempt number.

## Security notes

- **Token.** Every request except `GET /` and `GET /healthz` needs the token. It is checked in constant time.
- **Host check.** When the listener is bound to a loopback address (the default), it only answers requests whose `Host` header is `127.0.0.1`, `localhost`, or `[::1]` (any port) and returns `403` for anything else. This closes DNS rebinding, where a hostile web page re-points its own domain at `127.0.0.1` to reach a local service. With `--host 0.0.0.0` the check is off, because a phone reaches the listener by its LAN address.
- **CORS stays open.** Responses carry `Access-Control-Allow-Origin: *`. A bookmarklet or browser extension runs on whatever page you are reading, so there is no fixed origin to allow, and tightening it would break those clients. It is safe because nothing is ambient: no cookies are used, and a page without the token can queue nothing and read nothing but `/healthz`. Native clients (Shortcuts, `curl`) are not subject to CORS at all.
- **`/healthz` and `/status`.** Because any page can read them, `/healthz` returns only `{ ok, name, mention, version, pending }` and an unauthenticated `/status` only `{ ok, version }`. Worker, queue and item detail need the token.
- **Client content is untrusted text.** See [Security of client content](#security-of-client-content): bounded size, stored outside the queue, never returned by the API, and serialized safely into `raw/`.
- **Notes are untrusted text.** They are escaped before they reach a wiki page (see above) and are labelled as commentary in the ingest prompt.

## Revisit

The source page made from a shared link is scheduled for another look the next day, then after longer gaps (see [Revisit](/guides/revisit)). Your `## My notes` block and timestamps are what the Revisit card shows. Turn this off with `revisit.autoEnroll: false`. Text notes filed in the inbox and dropped local files are not scheduled automatically.

## Related

- [`revisit`](/commands/revisit) — what is due today.
- [`watch`](/commands/watch) — the older folder watcher for `raw/`.
- [`clip`](/commands/clip) — one-off URL clipping.
- [`serve`](/commands/serve) — the web app, including the Scout page.
