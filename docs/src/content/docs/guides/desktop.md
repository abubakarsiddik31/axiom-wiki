---
title: Desktop app (experimental)
description: An Electron shell that runs Axiom Wiki and its web app in one native window, with a tray icon for Scout.
---

:::caution[Experimental]
The desktop app is a development preview. It runs from a source checkout only, there is no installer, and the first-run setup is not built yet. The CLI and `axiom-wiki serve` remain the supported ways to run Axiom Wiki.
:::

The desktop app is a thin Electron shell around what you already have. It does not add a second interface: the window renders the same web app that `axiom-wiki serve` serves, and the server runs inside the app process.

What the shell owns:

- the window,
- the tray icon (Open Axiom, a Scout status line, Quit),
- the process lifecycle (single instance, hide to tray, graceful quit).

Everything else (pages, Ask, Scout, import, settings) is the web app.

## Run it

You need a source checkout and a configured wiki. Run `axiom-wiki init` first; the app reads the same configuration as the CLI.

```bash
pnpm install
pnpm build:all        # the shell loads the compiled server and the built web app
pnpm dev:desktop      # builds the shell, then starts Electron
```

Electron downloads its binary the first time it runs, not at install time, so `pnpm install` stays fast and CI does not fetch it.

Other scripts:

```bash
pnpm build:desktop       # compile the shell to apps/desktop/dist
pnpm typecheck:desktop   # type check only, no Electron binary needed
pnpm --filter @axiom-wiki/desktop smoke
```

`smoke` boots the app against a throwaway wiki in a temporary directory (it never reads your configuration or wiki, and never calls a model provider). It waits for `/healthz`, the web app's entry document and bundle, checks that the window mounts the app and can reach the API, checks that a write without the `X-Axiom-Write` header is refused, confirms Scout is listening, then exits `0`. Any failure exits `1`.

### Choosing the wiki

The wiki location comes from the normal configuration: a local `axiom/config.json` found by walking up from the working directory, otherwise the global configuration. An app launched from Finder or the Dock starts in `/`, so it finds only the global configuration. To use a project-local wiki, pass its project directory:

```bash
pnpm --filter @axiom-wiki/desktop exec electron . --project ~/notes
```

If no usable configuration is found, the window shows a static page asking you to run `axiom-wiki init`. Guided setup in the app is planned.

### Scout port

Scout listens on `127.0.0.1:1719` by default. Set `AXIOM_SCOUT_PORT` to use another port, for example if `axiom-wiki scout` is already running. If the port is taken the app still works and the tray shows Scout as unavailable.

## Architecture

```text
Electron main process
├── Axiom server (in-process, 127.0.0.1, random port, write mode on)
│   ├── JSON API + the built web app (dist/web)
│   ├── Scout listener + queue drain
│   └── wiki/ watcher
├── BrowserWindow → http://127.0.0.1:<port>   (renders the web app)
└── Tray: Open Axiom · Scout status · Quit
```

The shell imports the server through the package's `exports` map (`axiom-wiki/server`, `axiom-wiki/config`, `axiom-wiki/scout`, `axiom-wiki/lock`, `axiom-wiki/wiki`) and builds its options with the same `buildServeOptions` the `serve` command uses. The server is bound with `loopbackOnly`, so requests with a non-loopback `Host` header get a 403.

### Security

- The renderer is sandboxed: `contextIsolation` on, `nodeIntegration` off, `sandbox` on, no `<webview>`, and **no preload script or IPC**. The web app talks to the server over HTTP, as it does in a browser.
- Write actions keep the server's gating. The web app sends `X-Axiom-Write: 1` on mutations, the server only accepts them in write mode, and it rejects cross-origin writes.
- Navigation is limited to the app's own origin. Any other `http` or `https` link (including `target="_blank"`) opens in your default browser; every other scheme (`file:`, `data:`, `javascript:`, custom schemes) is dropped.
- Permission requests (camera, microphone, geolocation, notifications, devices) are denied.

### Lifecycle

- **Single instance.** Launching a second copy focuses the first window.
- **Closing the window** hides it to the tray on macOS and keeps Scout running. On Windows and Linux, closing the window quits.
- **Quit** (tray menu, Cmd+Q, or SIGTERM) closes the server, the Scout listener, the watcher and the maintenance timer, then releases the compilation lock if this process holds it. A job that is mid-run is abandoned, the same as if the process had been killed; it never touches a lock held by another process.

## What is coming

- A guided first-run flow (pick or create a wiki, choose a provider and model) instead of the "run `axiom-wiki init`" page.
- Packaged, signed builds (see below).
- Start at login, a global capture shortcut and notifications when Scout finishes an item or when pages are due for [revisit](/guides/revisit) (the server already reports `dueCount` for this).
- Tray icons for Windows and Linux (the current icon is a macOS template image).

## Packaging notes

Packaging is not set up yet. Nothing below is implemented; it is what a packaged build will need.

- **Packager.** Add electron-builder (or Electron Forge) to `apps/desktop`. Bundle the compiled `axiom-wiki` package (`dist/`, including `dist/web`) with the shell. pnpm's symlinked `node_modules` does not package cleanly, so use `pnpm deploy` for a flat production copy or switch the packaging step to a hoisted layout.
- **Web directory.** The server finds the web app by walking up to the `axiom-wiki` package root. In a packaged app, either keep that layout or set `AXIOM_WEB_DIR`.
- **Native optional dependencies.** `@huggingface/transformers` (the local reranker) pulls in `onnxruntime-node`, and `sharp` for images. Both ship prebuilt N-API binaries, so they load under Electron without a rebuild (checked with Electron 45), but the `.node` and shared libraries cannot be read from inside an asar archive: list them in `asarUnpack`. They add several hundred MB across platforms; ship per-platform builds, or leave the package out and let the app fall back to the `llm`, `cohere` or `none` reranker, which the code already supports.
- **Signing and notarization.** macOS needs a Developer ID certificate, the hardened runtime with entitlements for JIT and unsigned executable memory (Electron's defaults), and notarization. Windows needs an Authenticode certificate. Linux needs no signing.
- **Updates.** `electron-updater` or Squirrel, once builds are signed.
- **Icons.** Real application icons (`.icns`, `.ico`, `.png`) in addition to the tray template image.
