---
name: portolan-qa
description: Generate, run, and repair end-to-end tests against the local app with Portolan QA. Use after code changes, when the user asks to test a flow, or when a test fails. The runner is deterministic; you author and repair the cases.
---

# Portolan QA

The app under test is local. Cases are JSON files under
`.portolan/qa/cases/`. Runs and evidence live under `.portolan/state/`. You
are the test author; the runner replays what you write.

## The loop

1. After a change, call `qa_plan` with `changed: true`. It returns the cases
   the diff touches and any case that is not verified.
2. Run the selection with `qa_run`. Do not run the whole suite unless asked.
3. On a failure, call `qa_result` for the case. Read `fail_code`, the failed
   step, expected vs actual, and the evidence paths. Branch on the code:
   - `assertion_failed` — the app or the expectation is wrong.
   - `not_found`, `stale_ref`, `not_interactive` — the UI moved; call
     `qa_repair` with the case id. It replays to the failure, recovers the
     target by name similarity, rewrites the case as a draft, and confirms
     with one run. If it refuses, update the locator by hand.
   - `harness_error` — the app or browser is not ready; ask me to run
     `portolan qa doctor` (there is no `qa_doctor` MCP tool).
   - `unknown_outcome` — a write may have happened. Stop. Do not retry.
4. Fix the app or the case, then rerun the affected case.

## Tools

`qa_list`, `qa_plan`, `qa_run`, `qa_status`, `qa_result`,
`qa_case_read`, `qa_case_write`, `qa_generate`, `qa_verify`,
`qa_repair`, `qa_coverage`, `qa_report`, `qa_environments`. Doctor,
sync, and sign-in are CLI-only (`portolan qa doctor`, `portolan qa sync`,
`portolan auth login`).

## Environments and sign-in

To test dev, QA, or prod, call `qa_environments` to see the configured
environments, their profiles, and whether each has a saved session. Then pass
`env` (and `as`, the profile) to `qa_run`, `qa_verify`, or `qa_repair`.

- You choose an environment and a profile by name. You never receive, store,
  or type a password, cookie, or token, and no tool returns one.
- `auth_missing`, or a failure on what looks like a sign-in page — the
  session is missing or expired. Stop and ask me to run the command in
  `next` (`portolan auth login --env NAME --profile PROFILE`). Do not try to
  sign in yourself.
- A read-only environment (`writes: false`, the default) skips any case whose
  `effect` is not `read` and blocks mutating requests. Do not work around
  it; ask me to change the config if a write is intended.
- Cases may not `goto` another origin during an environment run.

## Authoring

- Write one case per file with `qa_case_write`. The id must match the path:
  `auth/login` lives in `.portolan/qa/cases/auth/login.json`.
- Or hand `qa_generate` a step list (`from_spec`) or a recorded trace file
  (`from_trace`); it fills id, suite, routes, and fixtures and writes a
  draft. Secret-looking fill values become `${env.QA_*}` references — set
  them before running.
- Prefer semantic targets: `{ role, name }`, `{ label }`, or `{ test_id }`.
  Never use CSS selectors.
- Assert with `expect` checks: `url`, `visible`, `absent`, `text`, `value`.
- Reference fixtures as `${fixture.user.email}` and secrets as
  `${env.QA_PASSWORD}`. Only `QA_*` variables resolve, and only in a
  step's `value` or `params`, never in a `goto`. Never write a secret
  into a case.
- A new case is written as `draft`. Call `qa_verify` to replay it on fresh
  sessions; only then is it `verified`.
- Editing a verified case makes it a draft again. That is correct.

## Rules

- Never mark a case verified by editing its JSON. Use `qa_verify`.
- Never run unverified cases in CI without `allow_unverified`.
- Never retry a write whose result is `unknown_outcome`.
- Keep evidence out of git; `.portolan/state/` is ignored.
- If the diff selects nothing, say so and ask whether to run a suite.
