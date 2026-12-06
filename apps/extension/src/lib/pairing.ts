/**
 * Finding and checking the Scout token.
 *
 * Automatic path: `GET /api/v1/scout` on the Axiom web server returns the token
 * when it runs with `--allow-write` (the desktop app does). Manual path: the
 * person pastes the token and port from `scout/token` or the Scout page.
 */
import { ScoutHttpError, ScoutNetworkError } from './errors.js'
import { ScoutClient, scoutBaseUrl, type FetchLike } from './client.js'
import { DEFAULT_SCOUT_PORT, normalizeToken, parsePort } from './settings.js'

export type DiscoveryResult =
  | { ok: true; token: string; scoutPort: number; listening: boolean }
  | { ok: false; reason: 'unreachable' | 'read-only' | 'invalid'; message: string }

const LOOPBACK_WORKER_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '0.0.0.0', '::'])

/**
 * Reads the `/api/v1/scout` payload. The token is only accepted in its exact
 * format, and the listener port only from a loopback worker, so a confused or
 * hostile process on the server port cannot point the extension elsewhere.
 */
export function parseDiscovery(json: unknown): DiscoveryResult {
  const data = json && typeof json === 'object' ? (json as Record<string, unknown>) : null
  // The Scout page payload always carries a queue summary and an items list.
  if (!data || typeof data['summary'] !== 'object' || !Array.isArray(data['items'])) {
    return { ok: false, reason: 'invalid', message: "That address didn't answer like Axiom." }
  }
  if (!('token' in data)) {
    return {
      ok: false,
      reason: 'read-only',
      message: 'Axiom is running in read-only mode, so it cannot hand out the token. Paste it in settings, or start it with --allow-write.',
    }
  }
  const token = normalizeToken(data['token'])
  if (!token) return { ok: false, reason: 'invalid', message: 'Axiom returned a token in an unexpected format.' }

  const worker = data['worker']
  if (worker && typeof worker === 'object') {
    const { host, port } = worker as { host?: unknown; port?: unknown }
    const scoutPort = parsePort(port)
    if (scoutPort && typeof host === 'string' && LOOPBACK_WORKER_HOSTS.has(host)) {
      return { ok: true, token, scoutPort, listening: true }
    }
  }
  return { ok: true, token, scoutPort: DEFAULT_SCOUT_PORT, listening: false }
}

/** Asks the Axiom web server for the Scout token. */
export async function discoverFromServer(serverPort: number, doFetch: FetchLike, timeoutMs = 4000): Promise<DiscoveryResult> {
  let response: Response
  try {
    response = await doFetch(`http://127.0.0.1:${serverPort}/api/v1/scout`, {
      method: 'GET',
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    return { ok: false, reason: 'unreachable', message: `Nothing answered on port ${serverPort}. Start Axiom (axiom-wiki serve --allow-write --scout, or the desktop app).` }
  }
  if (!response.ok) {
    return { ok: false, reason: 'invalid', message: `Port ${serverPort} answered with HTTP ${response.status}, which is not the Axiom web server.` }
  }
  let json: unknown
  try {
    json = await response.json()
  } catch {
    return { ok: false, reason: 'invalid', message: `Port ${serverPort} did not answer like the Axiom web server.` }
  }
  return parseDiscovery(json)
}

export type ManualPairing = { ok: true; token: string; scoutPort: number } | { ok: false; error: string }

/** Validates what a person typed into the pairing fields. */
export function normalizeManualPairing(input: { token: string; port: string | number }): ManualPairing {
  const token = normalizeToken(input.token)
  if (!token) return { ok: false, error: 'That does not look like a Scout token. Copy it from scout/token or the Scout page.' }
  const scoutPort = parsePort(input.port)
  if (!scoutPort) return { ok: false, error: 'The port must be a number between 1 and 65535.' }
  return { ok: true, token, scoutPort }
}

export type ConnectionState =
  | { kind: 'paired'; version?: string }
  | { kind: 'not-paired'; version?: string }
  | { kind: 'bad-token'; version?: string }
  | { kind: 'offline' }
  | { kind: 'error'; message: string }

/** Plain-language label for each state. */
export function connectionLabel(state: ConnectionState): string {
  switch (state.kind) {
    case 'paired':
      return 'Paired'
    case 'not-paired':
      return 'Not paired yet'
    case 'bad-token':
      return 'Token not accepted'
    case 'offline':
      return "Axiom isn't running"
    case 'error':
      return 'Cannot reach Axiom'
  }
}

/** One sentence under the label that says what to do next. */
export function connectionHint(state: ConnectionState): string {
  switch (state.kind) {
    case 'paired':
      return 'Saves go straight to your wiki.'
    case 'not-paired':
      return 'Pair once so the extension can send pages to your wiki.'
    case 'bad-token':
      return 'The listener is up but does not accept the saved token. Pair again.'
    case 'offline':
      return 'Start the Axiom desktop app, or run axiom-wiki scout, then check again.'
    case 'error':
      return state.message
  }
}

/**
 * Works out the connection state with at most two requests: an unauthenticated
 * `/status` (is anything there?) and an authenticated one (does it accept us?).
 */
export async function checkConnection(options: { scoutPort: number; token: string; fetch?: FetchLike; timeoutMs?: number }): Promise<ConnectionState> {
  const base = {
    baseUrl: scoutBaseUrl(options.scoutPort),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
  }
  let version: string | undefined
  try {
    version = (await new ScoutClient(base).health()).version
  } catch (error) {
    if (error instanceof ScoutNetworkError) return { kind: 'offline' }
    if (error instanceof ScoutHttpError && error.status === 403) {
      return { kind: 'error', message: 'Axiom refused the connection. Use the default 127.0.0.1 setup.' }
    }
    return { kind: 'error', message: 'Something answered, but not like Axiom.' }
  }
  const versionPart = version ? { version } : {}
  if (!options.token) return { kind: 'not-paired', ...versionPart }
  try {
    const verdict = await new ScoutClient({ ...base, token: options.token }).verifyToken()
    return verdict === 'ok' ? { kind: 'paired', ...versionPart } : { kind: 'bad-token', ...versionPart }
  } catch (error) {
    if (error instanceof ScoutNetworkError) return { kind: 'offline' }
    if (error instanceof ScoutHttpError && error.status === 401) return { kind: 'bad-token', ...versionPart }
    return { kind: 'error', message: 'Something answered, but not like Axiom.' }
  }
}
