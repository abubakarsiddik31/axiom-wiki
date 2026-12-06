import { describe, it, expect } from 'vitest'

import { findEntryScript, waitForApp } from '../../apps/desktop/src/smoke.js'

const INDEX = '<!doctype html><div id="root"></div><script type="module" src="/assets/index-abc.js"></script>'

function respond(body: string, status = 200, json = false): Response {
  return new Response(body, {
    status,
    headers: { 'Content-Type': json ? 'application/json' : 'text/html' },
  })
}

function fakeFetch(handlers: Record<string, () => Response>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input))
    const handler = handlers[url.pathname]
    if (!handler) return respond('missing', 404)
    return handler()
  }) as typeof fetch
}

const noSleep = async () => {}

describe('findEntryScript', () => {
  it('finds the module bundle', () => {
    expect(findEntryScript(INDEX)).toBe('/assets/index-abc.js')
  })
  it('returns null without a same-origin script', () => {
    expect(findEntryScript('<script src="https://cdn.example/x.js"></script>')).toBeNull()
  })
})

describe('waitForApp', () => {
  const ok = {
    '/healthz': () => respond('{"ok":true}', 200, true),
    '/': () => respond(INDEX),
    '/assets/index-abc.js': () => respond('console.log(1)'),
  }

  it('resolves when health, index and bundle all answer', async () => {
    await expect(
      waitForApp('http://127.0.0.1:1', { fetchFn: fakeFetch(ok), sleep: noSleep }),
    ).resolves.toBeUndefined()
  })

  it('retries until the server comes up', async () => {
    let calls = 0
    const fetchFn = fakeFetch({
      ...ok,
      '/healthz': () => {
        calls += 1
        if (calls < 3) throw new Error('ECONNREFUSED')
        return respond('{"ok":true}', 200, true)
      },
    })
    await waitForApp('http://127.0.0.1:1', { fetchFn, sleep: noSleep })
    expect(calls).toBe(3)
  })

  it('fails with the reason when the entry document is not the SPA', async () => {
    const fetchFn = fakeFetch({ ...ok, '/': () => respond('<html>legacy page</html>') })
    await expect(
      waitForApp('http://127.0.0.1:1', { fetchFn, sleep: noSleep, timeoutMs: 1000, intervalMs: 250 }),
    ).rejects.toThrow(/entry document/)
  })

  it('fails when the bundle is missing or health is not ok', async () => {
    await expect(
      waitForApp('http://127.0.0.1:1', {
        fetchFn: fakeFetch({ ...ok, '/assets/index-abc.js': () => respond('x', 404) }),
        sleep: noSleep,
        timeoutMs: 500,
        intervalMs: 250,
      }),
    ).rejects.toThrow(/404/)
    await expect(
      waitForApp('http://127.0.0.1:1', {
        fetchFn: fakeFetch({ ...ok, '/healthz': () => respond('{"ok":false}', 200, true) }),
        sleep: noSleep,
        timeoutMs: 500,
        intervalMs: 250,
      }),
    ).rejects.toThrow(/healthz/)
  })
})
