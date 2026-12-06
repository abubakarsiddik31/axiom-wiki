import { describe, it, expect } from 'vitest'

import { OFFLINE_MESSAGE, ScoutHttpError, ScoutNetworkError, describeError } from '../../apps/extension/src/lib/errors.js'
import { checkConnection, connectionHint, connectionLabel, discoverFromServer, normalizeManualPairing, parseDiscovery } from '../../apps/extension/src/lib/pairing.js'
import { DEFAULT_SETTINGS, normalizeSettings, normalizeToken, parsePort } from '../../apps/extension/src/lib/settings.js'

const TOKEN = 'abcDEF123_-abcDEF123_-xy'

describe('parseDiscovery', () => {
  const payload = (extra: Record<string, unknown>) => ({ name: 'Scout', summary: { pending: 0 }, items: [], ...extra })

  it('reads the token and the listener port from a write-mode server', () => {
    expect(parseDiscovery(payload({ token: TOKEN, worker: { host: '127.0.0.1', port: 1719, pid: 1 } }))).toEqual({ ok: true, token: TOKEN, scoutPort: 1719, listening: true })
    expect(parseDiscovery(payload({ token: TOKEN, worker: { host: '0.0.0.0', port: 5000 } }))).toMatchObject({ scoutPort: 5000, listening: true })
  })

  it('falls back to the default port when the listener is not running', () => {
    expect(parseDiscovery(payload({ token: TOKEN, worker: null }))).toEqual({ ok: true, token: TOKEN, scoutPort: 1719, listening: false })
  })

  it('says why a read-only server cannot pair', () => {
    const result = parseDiscovery(payload({ worker: null }))
    expect(result).toMatchObject({ ok: false, reason: 'read-only' })
  })

  it('never follows a worker that is not on loopback', () => {
    const result = parseDiscovery(payload({ token: TOKEN, worker: { host: 'evil.example', port: 80 } }))
    expect(result).toMatchObject({ ok: true, scoutPort: 1719, listening: false })
  })

  it('rejects things that are not the Scout page payload or have a malformed token', () => {
    for (const bad of [null, 'x', 3, {}, { token: TOKEN }, { summary: {}, items: 'no' }]) expect(parseDiscovery(bad)).toMatchObject({ ok: false, reason: 'invalid' })
    expect(parseDiscovery(payload({ token: 'short' }))).toMatchObject({ ok: false, reason: 'invalid' })
    expect(parseDiscovery(payload({ token: 'has space and symbols!!!!!!' }))).toMatchObject({ ok: false, reason: 'invalid' })
  })
})

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

describe('discoverFromServer', () => {
  it('asks the server on 127.0.0.1 for the token', async () => {
    const urls: string[] = []
    const result = await discoverFromServer(
      1717,
      async (url) => {
        urls.push(url)
        return jsonResponse(200, { summary: {}, items: [], token: TOKEN, worker: { host: '127.0.0.1', port: 1719 } })
      },
    )
    expect(urls).toEqual(['http://127.0.0.1:1717/api/v1/scout'])
    expect(result).toMatchObject({ ok: true, token: TOKEN })
  })

  it('reports an unreachable server, a non-Axiom port, and garbage', async () => {
    expect(await discoverFromServer(1717, async () => Promise.reject(new TypeError('fetch failed')))).toMatchObject({ ok: false, reason: 'unreachable' })
    expect(await discoverFromServer(1717, async () => jsonResponse(404, {}))).toMatchObject({ ok: false, reason: 'invalid' })
    expect(await discoverFromServer(1717, async () => new Response('<html>', { status: 200 }))).toMatchObject({ ok: false, reason: 'invalid' })
  })
})

describe('normalizeManualPairing', () => {
  it('cleans a pasted token and validates the port', () => {
    expect(normalizeManualPairing({ token: `  "${TOKEN}"\n`, port: ' 1719 ' })).toEqual({ ok: true, token: TOKEN, scoutPort: 1719 })
    expect(normalizeManualPairing({ token: `Bearer ${TOKEN}`, port: 8080 })).toMatchObject({ ok: true, token: TOKEN })
  })

  it('rejects a bad token or port with a message', () => {
    expect(normalizeManualPairing({ token: 'nope', port: 1719 })).toMatchObject({ ok: false })
    expect(normalizeManualPairing({ token: TOKEN, port: '0' })).toMatchObject({ ok: false })
    expect(normalizeManualPairing({ token: TOKEN, port: '70000' })).toMatchObject({ ok: false })
    expect(normalizeManualPairing({ token: TOKEN, port: 'abc' })).toMatchObject({ ok: false })
  })
})

describe('settings', () => {
  it('defaults to the safe choices', () => {
    expect(DEFAULT_SETTINGS).toMatchObject({ sendPageText: false, sendPrivatePageText: false, attachTranscript: true, sendContent: true, token: '' })
    expect(normalizeSettings(undefined)).toEqual(DEFAULT_SETTINGS)
  })

  it('repairs malformed stored values field by field', () => {
    const settings = normalizeSettings({ scoutPort: 'abc', serverPort: 99999, token: 5, sendPageText: 'yes', attachTime: false, defaultTags: 'x'.repeat(500) })
    expect(settings).toMatchObject({ scoutPort: 1719, serverPort: 1717, token: '', sendPageText: false, attachTime: false })
    expect(settings.defaultTags).toHaveLength(200)
  })

  it('parses ports and tokens strictly', () => {
    expect(parsePort('1719')).toBe(1719)
    expect(parsePort(1.5)).toBeNull()
    expect(parsePort('1e3')).toBeNull()
    expect(normalizeToken('a b')).toBeNull()
    expect(normalizeToken(null)).toBeNull()
  })
})

describe('checkConnection', () => {
  const status = (body: unknown, code = 200) => async () => jsonResponse(code, body)

  it('reports offline when nothing listens', async () => {
    const fetch = async () => Promise.reject(new TypeError('fetch failed'))
    expect(await checkConnection({ scoutPort: 1719, token: TOKEN, fetch })).toEqual({ kind: 'offline' })
  })

  it('reports not paired when there is no token, without sending one', async () => {
    const headers: Array<unknown> = []
    const state = await checkConnection({
      scoutPort: 1719,
      token: '',
      fetch: async (_url, init) => {
        headers.push(init?.headers)
        return jsonResponse(200, { ok: true, version: '1.2.3' })
      },
    })
    expect(state).toEqual({ kind: 'not-paired', version: '1.2.3' })
    expect(headers).toEqual([{}])
  })

  it('reports paired only when the authenticated status carries a worker', async () => {
    const fetch = async (url: string, init?: RequestInit) => {
      const authed = Boolean((init?.headers as Record<string, string> | undefined)?.['X-Scout-Token'])
      return jsonResponse(200, authed ? { ok: true, version: '1', worker: { pid: 1 } } : { ok: true, version: '1' })
    }
    expect(await checkConnection({ scoutPort: 1719, token: TOKEN, fetch })).toEqual({ kind: 'paired', version: '1' })
  })

  it('reports a rejected token when the status has no worker', async () => {
    expect(await checkConnection({ scoutPort: 1719, token: TOKEN, fetch: status({ ok: true, version: '1' }) })).toEqual({ kind: 'bad-token', version: '1' })
  })

  it('reports an error when something answers that is not Axiom, or refuses the host', async () => {
    expect(await checkConnection({ scoutPort: 1719, token: TOKEN, fetch: status({ error: 'x' }, 500) })).toMatchObject({ kind: 'error' })
    expect(await checkConnection({ scoutPort: 1719, token: TOKEN, fetch: status({}, 403) })).toMatchObject({ kind: 'error' })
  })

  it('has a label and a hint for every state', () => {
    for (const state of [{ kind: 'paired' }, { kind: 'not-paired' }, { kind: 'bad-token' }, { kind: 'offline' }, { kind: 'error', message: 'message' }] as const) {
      expect(connectionLabel(state).length).toBeGreaterThan(3)
      expect(connectionHint(state).length).toBeGreaterThan(3)
    }
    expect(connectionLabel({ kind: 'offline' })).toBe("Axiom isn't running")
    expect(connectionLabel({ kind: 'not-paired' })).toBe('Not paired yet')
    expect(connectionLabel({ kind: 'paired' })).toBe('Paired')
  })
})

describe('describeError', () => {
  it('maps network and HTTP failures to plain language', () => {
    expect(describeError(new ScoutNetworkError('fetch failed'))).toBe(OFFLINE_MESSAGE)
    expect(describeError(new ScoutNetworkError('t', true))).toMatch(/in time/)
    expect(describeError(new ScoutHttpError(401))).toMatch(/token/)
    expect(describeError(new ScoutHttpError(403))).toMatch(/refused/)
    expect(describeError(new ScoutHttpError(400, '“anchor.seconds” must be a non-negative number.'))).toContain('anchor.seconds')
    expect(describeError(new ScoutHttpError(400))).toBe('Axiom rejected the save.')
    expect(describeError(new ScoutHttpError(413))).toMatch(/too large/)
    expect(describeError(new ScoutHttpError(404))).toMatch(/no longer/)
    expect(describeError(new ScoutHttpError(409, 'A running item cannot be retried.'))).toBe('A running item cannot be retried.')
    expect(describeError(new ScoutHttpError(500))).toMatch(/internal error/)
    expect(describeError(new Error('custom'))).toBe('custom')
    expect(describeError('weird')).toBe('Something went wrong.')
  })

  it('never includes the token', () => {
    expect(describeError(new ScoutHttpError(401))).not.toContain(TOKEN)
    expect(describeError(new ScoutNetworkError('connect ECONNREFUSED 127.0.0.1:1719'))).not.toMatch(/ECONNREFUSED/)
  })
})
