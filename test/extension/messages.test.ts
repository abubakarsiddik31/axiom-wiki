import { describe, it, expect } from 'vitest'

import { isTrustedSender, parseRequest } from '../../apps/extension/src/lib/messages.js'

const extension = { id: 'abcdefghijklmnop', origin: 'chrome-extension://abcdefghijklmnop', optionsUrl: 'chrome-extension://abcdefghijklmnop/options.html' }

describe('parseRequest', () => {
  it('accepts the documented requests', () => {
    expect(parseRequest({ type: 'getState' })).toEqual({ type: 'getState' })
    expect(parseRequest({ type: 'getContext', tabId: 4 })).toEqual({ type: 'getContext', tabId: 4 })
    expect(parseRequest({ type: 'save', tabId: 4, note: 'n', tags: 't', anchorSeconds: 12 })).toEqual({ type: 'save', tabId: 4, note: 'n', tags: 't', anchorSeconds: 12 })
    expect(parseRequest({ type: 'save', tabId: 4, note: '', tags: '', anchorSeconds: null })).toMatchObject({ anchorSeconds: null })
    expect(parseRequest({ type: 'retry', id: 'scout_3f9a1c2b7d10' })).toEqual({ type: 'retry', id: 'scout_3f9a1c2b7d10' })
    expect(parseRequest({ type: 'pairManual', token: 'abc', port: '1719' })).toMatchObject({ type: 'pairManual' })
    expect(parseRequest({ type: 'saveSettings', settings: { attachTime: false } })).toMatchObject({ type: 'saveSettings' })
  })

  it('rejects malformed messages', () => {
    for (const bad of [
      null,
      undefined,
      'getState',
      42,
      {},
      { type: 'nope' },
      { type: 'getContext' },
      { type: 'getContext', tabId: -1 },
      { type: 'getContext', tabId: 1.5 },
      { type: 'getContext', tabId: '4' },
      { type: 'save', tabId: 4, note: 'n', tags: 't', anchorSeconds: -1 },
      { type: 'save', tabId: 4, note: 'n', tags: 't', anchorSeconds: Number.POSITIVE_INFINITY },
      { type: 'save', tabId: 4, note: 'n', tags: 't', anchorSeconds: 1e9 },
      { type: 'save', tabId: 4, note: 5, tags: 't', anchorSeconds: 1 },
      { type: 'save', tabId: 4, note: 'n', tags: 't' },
      { type: 'retry', id: '../etc' },
      { type: 'retry', id: 5 },
      { type: 'pairManual', token: 5, port: 1 },
      { type: 'saveSettings', settings: 'x' },
    ]) {
      expect(parseRequest(bad), JSON.stringify(bad)).toBeNull()
    }
  })

  it('bounds free text', () => {
    const request = parseRequest({ type: 'save', tabId: 1, note: 'x'.repeat(50_000), tags: 'y'.repeat(5000), anchorSeconds: null })
    expect(request && request.type === 'save' && request.note.length).toBe(20_000)
    expect(request && request.type === 'save' && request.tags.length).toBe(500)
  })
})

describe('isTrustedSender', () => {
  it('accepts this extension’s own pages', () => {
    expect(isTrustedSender({ id: extension.id, url: `${extension.origin}/popup.html` }, extension, 'getState')).toBe(true)
    expect(isTrustedSender({ id: extension.id, url: `${extension.origin}/options.html?x=1#y` }, extension, 'getSettings')).toBe(true)
  })

  it('rejects a content script, even one we injected (its sender URL is the web page)', () => {
    expect(isTrustedSender({ id: extension.id, url: 'https://evil.example/page' }, extension, 'getState')).toBe(false)
    expect(isTrustedSender({ id: extension.id, url: 'https://evil.example/chrome-extension://abcdefghijklmnop/' }, extension, 'getState')).toBe(false)
  })

  it('rejects other extensions, a missing sender, and a look-alike origin', () => {
    expect(isTrustedSender({ id: 'someoneelse', url: `${extension.origin}/popup.html` }, extension, 'getState')).toBe(false)
    expect(isTrustedSender(undefined, extension, 'getState')).toBe(false)
    expect(isTrustedSender({ id: extension.id }, extension, 'getState')).toBe(false)
    expect(isTrustedSender({ id: extension.id, url: `${extension.origin}.evil.example/popup.html` }, extension, 'getState')).toBe(false)
  })

  it('keeps token-touching requests to the options page', () => {
    const popup = { id: extension.id, url: `${extension.origin}/popup.html` }
    for (const type of ['getSettings', 'saveSettings', 'pairManual'] as const) {
      expect(isTrustedSender(popup, extension, type), type).toBe(false)
    }
    expect(isTrustedSender(popup, extension, 'pair')).toBe(true)
  })
})
