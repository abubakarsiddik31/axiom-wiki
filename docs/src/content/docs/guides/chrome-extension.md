---
title: Chrome extension
description: Save the page you are on to your wiki with one click or Alt+Shift+S, with your own note and the YouTube playback time.
---

:::caution[Experimental]
The extension runs from a source checkout and is loaded unpacked. There is no Chrome Web Store listing yet.
:::

The extension is a front end for [Scout](/commands/scout). One click or a shortcut on any page queues it for your wiki, with a note in your own words. On YouTube it also records the current playback time and reads the transcript from the page, using your own session. Afterwards it shows the save moving from **Saved** to **Processing** to **Ready**, or **Failed** with a Retry button.

It works for any page: articles, documentation, a link to a PDF. YouTube is the richest case, not the only one.

## Install

You need a source checkout and Chrome 116 or newer.

```bash
pnpm install
pnpm build:extension          # writes apps/extension/dist
```

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Choose **Load unpacked** and select `apps/extension/dist`.
3. Pin the Axiom icon to the toolbar.

While developing, `pnpm dev:extension` rebuilds on every change (reload the extension in `chrome://extensions` afterwards). `pnpm typecheck:extension` type checks it.

## Pair it

Scout needs a token on every request. The extension finds it in one of two ways.

**Automatic.** Run Axiom so that the web server has write access and Scout is on. The desktop app does this itself; from a terminal:

```bash
axiom-wiki serve --allow-write --scout
```

Open the extension. It asks `http://127.0.0.1:1717/api/v1/scout` for the token and the listener port, stores them, and shows **Paired**. It tries this on first run and whenever it is not paired. If your web server uses another port, set it under **Settings**.

**Manual.** If the server is read-only, or Scout runs on its own (`axiom-wiki scout`), copy the token from the **Scout** page in Axiom or from `scout/token` in your wiki folder. Open **Settings** (right-click the icon, then Options), paste the token, set the port if it is not `1719`, and choose **Save and test**.

The connection pill in the popup always shows one of three plain states, and the circular arrow checks again:

| State | Meaning |
|---|---|
| **Paired** | The listener is up and accepts the token. |
| **Not paired yet** | The listener is up, but the extension has no token. |
| **Axiom isn't running** | Nothing answers. Start the desktop app or `axiom-wiki scout`. The queue is durable, so nothing already saved is lost. |

If the listener is up but rejects the saved token (for example after the token file was replaced), the pill says **Token not accepted**: pair again.

## Saving

| How | What happens |
|---|---|
| Toolbar icon, or **Alt+Shift+S** | Opens the panel with the page title, a note box (focused), tags, and on YouTube a **Save at 12:34** chip. **Cmd/Ctrl+Enter** saves. **Esc** closes. |
| Right-click, **Save page to Axiom** | Saves the page without opening the panel. On YouTube it records the current time. |
| Right-click selected text, **Save selection to Axiom** | Same, with the selected text as the note. |
| **Quick save** command | Saves the current page without opening the panel. It has no key until you assign one. |

Change the keys at `chrome://extensions/shortcuts` (the Settings page has a button for it).

The **Save at** chip holds the time the video was at when you opened the panel. It is editable (`12:34`, `1:02:03`, `754` or `12m34s`), **Now** re-reads the player, and the checkbox turns it off for this save. Saving a video again with another time adds the new note and time to the existing item instead of creating a second one.

The toolbar badge counts saves in flight, then shows a check when something finished and an exclamation mark when something failed or the listener could not be reached. It clears when you open the panel. For a save made with the shortcut or the menu, the badge tooltip and the next panel say what went wrong.

## What is sent, and where

Everything goes to the Scout listener on `127.0.0.1` and nowhere else. The extension asks Chrome for access to `http://127.0.0.1/*` and `http://localhost/*` only. It cannot read other sites in the background: it gets access to the current tab only when you click it, press the shortcut, or use the menu (`activeTab`).

Every save sends:

- the link (a YouTube video becomes its plain watch URL; other pages lose tracking parameters such as `utm_*` and `fbclid`, and the fragment),
- the page title, your note, your tags, the time of the save,
- on YouTube, the playback time.

Optional extras, added as the `content` field of the share:

| Extra | Default | Notes |
|---|---|---|
| YouTube transcript | on | Read from the page with your own session so Axiom does not have to download it. Prefers your language and human-written captions over automatic ones, and marks automatic ones. If it cannot be read, only the link is sent and Axiom fetches the video itself. Turn it off in Settings. |
| Readable page text | **off** | Sends the main text of ordinary pages, extracted in the page. Useful for pages you are signed in to. It sends the page body to the local server, so it is opt-in. |
| Text from localhost and private networks | **off** | Even with page text on, intranet pages, local dev servers and router pages are not sent unless you add this second opt-in. |
| All extra content | on | A master switch in Settings. Off means only the link, title, note and tags are sent. |

If the listener rejects a share that carries `content` as invalid (`400`) or too large (`413`), the extension tries once more without it, so the link and your note are never lost to the extra text.

Nothing leaves your machine because of the extension. What Axiom itself later sends to your LLM provider while compiling the page is governed by your provider settings, as for any other source.

The token is stored in `chrome.storage.local` for this browser profile. It is never put in `chrome.storage.sync`, so it does not follow your Google account to other computers. Clearing the extension's data or removing it deletes it.

## Troubleshooting

**"Axiom isn't running".** Start the desktop app, or `axiom-wiki scout` (or `axiom-wiki serve --allow-write --scout`), then press the circular arrow. Check the port: Settings, **Scout port**, defaults to `1719`.

**"Not paired yet" and automatic pairing fails.** The server is probably read-only, or on a different port. Use the manual path, or set the web server port in Settings.

**Pairing worked, then "Token not accepted".** The token file changed. Pair again.

**"Axiom refused the request".** The listener only answers the host names `127.0.0.1`, `localhost` and `[::1]` when bound to loopback. The extension always uses `127.0.0.1`; do not put a proxy in front of it.

**Saves sit at "Saved" and never become "Processing".** The listener is up but another job holds the wiki (the phase reads "Waiting for another job"), or nothing is draining. Run `axiom-wiki scout --status`.

**No transcript was attached.** YouTube changes how captions are served from time to time, and some videos have none. The save still goes through as a link; Axiom fetches the transcript itself and the item shows its progress. When this extension was first run in a real browser (Chromium 159, signed out), YouTube answered the in-page caption request with an empty body for every track, so on real videos the link-only path is the one you should expect today; `pnpm e2e:extension --real-youtube` shows what YouTube does at the moment.

**The shortcut does nothing.** Another extension or Chrome itself may own Alt+Shift+S. Assign a different key at `chrome://extensions/shortcuts`.

**This page cannot be saved.** Only `http` and `https` pages can be saved. `chrome://` pages, the Chrome Web Store, and local files are not supported.

## Testing

Three layers cover the extension. Unit and integration tests (`pnpm test`) cover the logic and the wire contract against a real Scout listener. `pnpm e2e:extension` loads the built extension into a real Chromium and drives it against a real `axiom-wiki serve --allow-write` and a real Scout listener with ingest off, so it needs no model or API key and never leaves loopback. It needs a one-time browser download (`pnpm exec playwright-core install chromium`); see CONTRIBUTING.md. What it cannot do is listed below, and that remainder is the manual checklist.

What `pnpm e2e:extension` covers, by checklist step:

| Step | Automated | How |
|---|---|---|
| 1 Load unpacked | yes | Chromium loads `apps/extension/dist`, the worker starts without console errors, the two menu items are registered |
| 2 Axiom stopped, pair | yes | offline, **Not paired yet**, a wrong token, automatic discovery against `serve --allow-write`, the pasted-token path, a stale token, the listener stopping and starting |
| 3 Open the panel on a video | partly | the real action popup is opened with `chrome.action.openPopup()` and driven over DevTools: title and host, note focus, the **Save at** chip. The **Alt+Shift+S** chord itself cannot be sent to the browser from a script |
| 4 Save with Cmd/Ctrl+Enter | partly | **Saved**, **Processing** (the listener's progress is written to the queue), **Ready** and the **Open** link to the real web server are checked. The compiled `## My notes` block needs a model, so it is not |
| 5 Same video, another time | yes | no second item, the second note and time on the same item |
| 6 Chip off | yes | no anchor in the share or on the item |
| 7 Invalid time | yes | the field reports the error and nothing is sent |
| 8 Transcript | yes, on fixtures | the transcript is parsed from a served fixture page (json3, and WebVTT when json3 is empty), `content.kind` is `transcript`, the server writes a raw file with timestamps; only `127.0.0.1` is contacted. A real YouTube page is a separate best-effort run: `pnpm e2e:extension --real-youtube` |
| 9 No captions | yes | a blocked caption request still saves as a link and Axiom fills in the transcript |
| 10 Menu save and badge | partly | the menu handler runs inside the real worker and the badge text and colour are read back. The native right-click menu is not driven |
| 11 Save selection | partly | same: the handler receives the selection and it becomes the note |
| 12 Page text | yes | off by default sends no content, on sends Readability text, localhost needs the second opt-in |
| 13 Axiom stopped, Quick save | partly | the handler, the **!** badge and the explanation in the next popup. The physical key is not pressed |
| 14 Failure and Retry | yes | a page the server cannot fetch ends **Failed** with the reason; **Retry** requeues it |
| 15 Worker stopped mid-save | yes | the worker is stopped over DevTools and the 30 second alarm wakes it and finishes the save |
| 16 `chrome://` page and site access | yes | the popup says the page cannot be saved; the manifest, `chrome.permissions.getAll()` and a cross-origin read show access limited to `127.0.0.1` and `localhost` |

Not covered by anything automated, so check these by hand before a release, in Chrome with `axiom-wiki serve --allow-write --scout` against a throwaway wiki:

1. The toolbar button and **Alt+Shift+S** open the panel on the current tab, and **Quick save** (once you give it a key) saves without opening it. A real click is what grants `activeTab` to the page; the automated run uses a second copy of the build whose manifest lists its fixture sites for flows on fixture sites, and the unmodified build for a `localhost` page.
2. Right-click, **Save page to Axiom** and **Save selection to Axiom** appear in the native menu and save.
3. A save of a real video reaches **Ready**, and the compiled source page has a `## My notes` block with a timestamp link. This needs your model provider.
4. A real YouTube watch page still returns captions to the in-page read. YouTube changes this, so run `pnpm e2e:extension --real-youtube` or check by hand that the `POST /share` body carries `content.kind` `transcript`.
5. The pinned icon and badge look right in the toolbar.
