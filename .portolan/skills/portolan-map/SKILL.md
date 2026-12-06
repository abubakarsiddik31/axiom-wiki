---
name: portolan-map
description: Build or update a Portolan map until every capability is mapped or explicitly excluded. Use when the user asks to map a web app, test it repeatedly, or keep its map current.
---

# Build a Portolan map

You are the author; Portolan is the verifier. Enumerate capabilities from the
codebase and the live app, then map each one to a verified op or exclude it
with a reason. Never invent an op.

## Set up once

`portolan init --site <site> --url <app url>`; for an app behind a sign-in add
`--login <sign-in path> --fill "Email=<USER_VAR>" --fill "Password=<PASSWORD_VAR>" --wait-for <signed-in path>`
(env var names, never values). Then `portolan doctor --site` and fix every `fail`.

## Map in one go

`portolan map auto` signs in, discovers, records a run for each gap in a browser
that refuses writes, verifies, and publishes. A control that sends a write is
excluded; record it only with the user's OK: `portolan policy allow-write --site <site> "<label>"`,
then `map auto` again. Slow pages: `--wait-for "<css>"` or `settleMs` in the config.
Then close what is left with the loop.

## Loop

1. Inventory the codebase: routes, API handlers, forms, buttons, menus, e2e
   tests. If you have no repository access, browse the live app instead and
   treat every page, link, form, and button you see as a capability. Add what
   the crawl cannot see:
   `portolan map capability add --site <site> --maps ./.portolan/maps --page <page> --kind button --name "<label>" --source code`

2. Inventory the live app (`map auto` did this; after a change):
   `portolan map build --site <site> --maps ./.portolan/maps --url <url> --verify --publish`

3. Read the gaps:
   `portolan map coverage --site <site> --maps ./.portolan/maps --json`

4. Resolve every `missing` and `stale` entry:
   - One click: `portolan map record --gaps --site <site> --only <id>`, then rebuild.
   - Your own browser is reconnaissance, not a trace. Record one run through
     Portolan's MCP browser tools: `open_url(url, intent)` (or `open_site` then
     `fallback_begin`), `view` / `act` / `read`, then `fallback_done(scope_id)`.
     Compile it: `portolan map build --site <site> --maps ./.portolan/maps --traces-dir ./.portolan/state/traces --verify --publish`
   - Or exclude it with a reason:
     `portolan map capability set --site <site> --maps ./.portolan/maps --id <id> --status excluded --reason "<why>"`

5. Gate. Repeat 3-4 until this passes:
   `portolan map build ... --require-complete --verify --publish`

## Rules

- Code is an inventory, not proof. Only verification marks an op mapped.
- Use a dedicated test account. Never run delete, checkout, upgrade, sign-out,
  or credit-spending actions; exclude them with a reason.
- Commit `capabilities.json`, `draft.json`, `tasks.json`, and `v*.json`.
- Keep the map in sync: `portolan map update` after the app changes, then
  rebuild traces and re-check coverage; do not delete gaps.

Definition of done: `0 missing, 0 stale`, every mapped op verified, every
exclusion has a reason, and `--require-complete --publish` succeeds.
