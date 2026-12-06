import { describe, it, expect } from 'vitest'

import {
  appOriginFromAddress,
  classifyNavigation,
  isSafeExternalUrl,
  shouldHideOnClose,
} from '../../apps/desktop/src/url-policy.js'

const ORIGIN = 'http://127.0.0.1:51234'

describe('appOriginFromAddress (port selection result)', () => {
  it('builds the origin from a loopback address and the bound port', () => {
    expect(appOriginFromAddress({ address: '127.0.0.1', family: 'IPv4', port: 51234 })).toBe(ORIGIN)
    expect(appOriginFromAddress({ address: '::1', family: 'IPv6', port: 8080 })).toBe('http://[::1]:8080')
  })

  it('rejects a missing, pipe, non-loopback, or invalid address', () => {
    expect(() => appOriginFromAddress(null)).toThrow(/not listening/)
    expect(() => appOriginFromAddress('/tmp/sock')).toThrow(/not listening/)
    expect(() =>
      appOriginFromAddress({ address: '0.0.0.0', family: 'IPv4', port: 1717 }),
    ).toThrow(/non-loopback/)
    expect(() =>
      appOriginFromAddress({ address: '192.168.1.5', family: 'IPv4', port: 1717 }),
    ).toThrow(/non-loopback/)
    expect(() =>
      appOriginFromAddress({ address: '127.0.0.1', family: 'IPv4', port: 0 }),
    ).toThrow(/invalid port/)
  })
})

describe('classifyNavigation allow-list', () => {
  it('allows only the app origin in-window', () => {
    expect(classifyNavigation(`${ORIGIN}/`, ORIGIN)).toEqual({ action: 'allow' })
    expect(classifyNavigation(`${ORIGIN}/page/concepts/foo?x=1#h`, ORIGIN)).toEqual({ action: 'allow' })
  })

  it('sends other http(s) origins to the OS browser, never the window', () => {
    expect(classifyNavigation('https://example.com/a', ORIGIN)).toEqual({
      action: 'external',
      url: 'https://example.com/a',
    })
    // A different port on loopback is a different origin.
    expect(classifyNavigation('http://127.0.0.1:9999/', ORIGIN).action).toBe('external')
    // Lookalike hosts do not match by prefix.
    expect(classifyNavigation('http://127.0.0.1.evil.example:51234/', ORIGIN).action).toBe('external')
    expect(classifyNavigation('http://localhost:51234/', ORIGIN).action).toBe('external')
  })

  it('denies every non-http(s) scheme', () => {
    for (const url of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,<script>1</script>',
      'ftp://example.com/x',
      'vscode://open',
      'about:blank',
      'blob:http://127.0.0.1:51234/abc',
    ]) {
      expect(classifyNavigation(url, ORIGIN)).toEqual({ action: 'deny' })
    }
  })

  it('denies garbage and credentialed URLs', () => {
    expect(classifyNavigation('', ORIGIN)).toEqual({ action: 'deny' })
    expect(classifyNavigation('not a url', ORIGIN)).toEqual({ action: 'deny' })
    expect(classifyNavigation('https://user:pw@example.com/', ORIGIN)).toEqual({ action: 'deny' })
  })

  it('allows nothing in-window while a static page is shown', () => {
    expect(classifyNavigation(`${ORIGIN}/`, null).action).toBe('external')
    expect(classifyNavigation('file:///tmp/x.html', null)).toEqual({ action: 'deny' })
  })
})

describe('isSafeExternalUrl', () => {
  it('accepts plain http and https only', () => {
    expect(isSafeExternalUrl('http://example.com')).toBe(true)
    expect(isSafeExternalUrl('https://example.com/path?q=1')).toBe(true)
    expect(isSafeExternalUrl('mailto:a@b.c')).toBe(false)
    expect(isSafeExternalUrl('javascript:alert(1)')).toBe(false)
    expect(isSafeExternalUrl('https://a:b@example.com')).toBe(false)
  })
})

describe('shouldHideOnClose', () => {
  it('hides to the tray on macOS unless quitting', () => {
    expect(shouldHideOnClose('darwin', false)).toBe(true)
    expect(shouldHideOnClose('darwin', true)).toBe(false)
  })

  it('closes normally on other platforms', () => {
    expect(shouldHideOnClose('win32', false)).toBe(false)
    expect(shouldHideOnClose('linux', false)).toBe(false)
  })
})
