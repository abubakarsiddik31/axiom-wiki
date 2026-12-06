import { describe, it, expect } from 'vitest'

import { parseArgs, resolveStartup } from '../../apps/desktop/src/startup.js'
import { formatScoutStatus } from '../../apps/desktop/src/scout-status.js'
import { escapeHtml, setupPage, toDataUrl } from '../../apps/desktop/src/pages.js'
import type { AxiomConfig } from 'axiom-wiki/config'

const config = { wikiDir: '/w', rawDir: '/w/raw', provider: 'ollama', model: 'm', apiKey: '' } as AxiomConfig

describe('parseArgs', () => {
  it('detects --smoke anywhere and ignores Electron arguments', () => {
    expect(parseArgs(['/path/Electron', '.', '--smoke'])).toEqual({ smoke: true })
    expect(parseArgs(['/path/Electron', '.'])).toEqual({ smoke: false })
    expect(parseArgs(['--no-sandbox', '--inspect=9229']).smoke).toBe(false)
  })

  it('reads --project in both spellings', () => {
    expect(parseArgs(['.', '--project', '/tmp/p']).projectDir).toBe('/tmp/p')
    expect(parseArgs(['.', '--project=/tmp/q']).projectDir).toBe('/tmp/q')
  })

  it('does not swallow a following flag as the project path', () => {
    const args = parseArgs(['.', '--project', '--smoke'])
    expect(args.projectDir).toBeUndefined()
    expect(args.smoke).toBe(true)
    expect(parseArgs(['--project=']).projectDir).toBeUndefined()
  })
})

describe('resolveStartup (wiki location)', () => {
  it('is ready when a config exists and its wiki directory exists', () => {
    const state = resolveStartup({
      getConfig: () => config,
      getLocalConfigError: () => null,
      dirExists: () => true,
    })
    expect(state).toEqual({ kind: 'ready', config })
  })

  it('needs setup when there is no config at all', () => {
    const state = resolveStartup({ getConfig: () => null, getLocalConfigError: () => null })
    expect(state.kind).toBe('needs-setup')
    if (state.kind === 'needs-setup') expect(state.reason).toMatch(/No Axiom Wiki configuration/)
  })

  it('surfaces a broken local config instead of the generic message', () => {
    const state = resolveStartup({
      getConfig: () => null,
      getLocalConfigError: () => 'Local config at /p/axiom/config.json is missing apiKey.',
    })
    expect(state).toEqual({
      kind: 'needs-setup',
      reason: 'Local config at /p/axiom/config.json is missing apiKey.',
    })
  })

  it('needs setup when the configured wiki directory is gone', () => {
    const state = resolveStartup({
      getConfig: () => config,
      getLocalConfigError: () => null,
      dirExists: () => false,
    })
    expect(state.kind).toBe('needs-setup')
    if (state.kind === 'needs-setup') expect(state.reason).toContain('/w')
  })
})

describe('formatScoutStatus', () => {
  it('describes each listener state', () => {
    expect(formatScoutStatus(null, null)).toBe('Scout: starting…')
    expect(formatScoutStatus({ state: 'starting' }, null)).toBe('Scout: starting…')
    expect(formatScoutStatus({ state: 'unavailable', error: 'EADDRINUSE' }, null)).toBe(
      'Scout: listener unavailable',
    )
    const listening = { state: 'listening', url: 'http://127.0.0.1:1719', token: 't' } as const
    expect(formatScoutStatus(listening, 0)).toBe('Scout: listening on 127.0.0.1:1719 · queue empty')
    expect(formatScoutStatus(listening, 3)).toBe('Scout: listening on 127.0.0.1:1719 · 3 queued')
    expect(formatScoutStatus(listening, null)).toBe('Scout: listening on 127.0.0.1:1719')
  })
})

describe('static pages', () => {
  it('shows the init message and escapes the reason', () => {
    const html = setupPage('Bad <script>alert(1)</script> "config"')
    expect(html).toContain('axiom-wiki init')
    expect(html).toContain('Guided setup is coming')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
    expect(html).toContain("default-src 'none'")
  })

  it('escapes all HTML metacharacters and encodes data URLs', () => {
    expect(escapeHtml(`<a href="x">&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;')
    expect(toDataUrl('<p>é</p>')).toMatch(/^data:text\/html;charset=utf-8,/)
    expect(decodeURIComponent(toDataUrl('<p>é</p>').split(',')[1]!)).toBe('<p>é</p>')
  })
})
