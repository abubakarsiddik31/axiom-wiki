import type { AddressInfo } from 'node:net'

/**
 * Pure URL policy for the desktop shell. Nothing here imports Electron, so it
 * is unit-tested directly.
 */

export type NavigationDecision =
  | { action: 'allow' }
  | { action: 'external'; url: string }
  | { action: 'deny' }

function parse(raw: string): URL | null {
  try {
    return new URL(raw)
  } catch {
    return null
  }
}

/**
 * The origin of the in-process server, built from the address it bound to.
 * Throws unless that is an IPv4/IPv6 loopback TCP address with a real port, so
 * a misconfigured host can never end up as the window's origin.
 */
export function appOriginFromAddress(address: string | AddressInfo | null): string {
  if (!address || typeof address === 'string') {
    throw new Error('The server is not listening on a TCP port.')
  }
  const { address: host, port } = address
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`The server reported an invalid port (${port}).`)
  }
  if (host === '127.0.0.1') return `http://127.0.0.1:${port}`
  if (host === '::1') return `http://[::1]:${port}`
  throw new Error(`The server bound to a non-loopback address (${host}).`)
}

/** True for an http(s) URL without embedded credentials. Safe to hand to the OS browser. */
export function isSafeExternalUrl(raw: string): boolean {
  const url = parse(raw)
  if (!url) return false
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  if (url.username || url.password) return false
  return true
}

/**
 * Decides what to do with a navigation or `window.open` target.
 *
 * - Same origin as the app: allowed.
 * - Any other http(s) URL: opened in the user's browser, never in the window.
 * - Everything else (file:, data:, javascript:, custom schemes, junk): denied.
 *
 * `appOrigin` is null while the window shows a built-in static page, in which
 * case nothing is allowed in-window.
 */
export function classifyNavigation(raw: string, appOrigin: string | null): NavigationDecision {
  const url = parse(raw)
  if (!url) return { action: 'deny' }
  // `blob:` and `filesystem:` URLs inherit the app origin; only http counts.
  if (appOrigin && url.protocol === 'http:' && url.origin === appOrigin) return { action: 'allow' }
  if (isSafeExternalUrl(raw)) return { action: 'external', url: url.toString() }
  return { action: 'deny' }
}

/** Whether closing the window hides it (keeping the tray and Scout alive) or quits. */
export function shouldHideOnClose(platform: NodeJS.Platform, quitting: boolean): boolean {
  return platform === 'darwin' && !quitting
}
