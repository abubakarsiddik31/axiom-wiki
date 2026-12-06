import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

// The config module opens the user's global store when it loads. Point HOME at
// a temp dir first so these tests can never read or touch a real config.
let home: string
let work: string
let realHome: string | undefined
let mod: typeof import('../../src/config/index.js')

beforeAll(async () => {
  realHome = process.env['HOME']
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-cfg-home-'))
  process.env['HOME'] = home
  vi.resetModules()
  mod = await import('../../src/config/index.js')
})

afterAll(() => {
  if (realHome === undefined) delete process.env['HOME']
  else process.env['HOME'] = realHome
  fs.rmSync(home, { recursive: true, force: true })
})

beforeEach(() => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-cfg-work-'))
  fs.mkdirSync(path.join(work, 'axiom'), { recursive: true })
  vi.spyOn(process, 'cwd').mockReturnValue(work)
  mod.clearLocalConfigCache()
})

afterEach(() => {
  vi.restoreAllMocks()
  mod.clearLocalConfigCache()
  fs.rmSync(work, { recursive: true, force: true })
})

function writeLocal(contents: string): string {
  const file = path.join(work, 'axiom', 'config.json')
  fs.writeFileSync(file, contents, 'utf-8')
  return file
}

describe('getLocalConfigError / missingConfigMessage', () => {
  it('says nothing is configured when there is no local config', () => {
    expect(mod.getLocalConfigError()).toBeNull()
    expect(mod.missingConfigMessage()).toBe('Axiom Wiki is not configured. Run: axiom-wiki init')
  })

  it('explains missing required fields and names the file', () => {
    const file = writeLocal(JSON.stringify({ provider: 'openai', model: 'gpt-4o-mini' }))
    const message = mod.missingConfigMessage()
    expect(message).toContain(file)
    expect(message).toContain('missing required fields')
    expect(message).toContain('axiom-wiki init')
    expect(message).not.toContain('is not configured')
  })

  it('explains a missing API key without printing any key', () => {
    writeLocal(
      JSON.stringify({ provider: 'openai', model: 'm', wikiDir: '/w', rawDir: '/w/raw', providerApiKeys: { google: 'sk-other-secret' } }),
    )
    const message = mod.missingConfigMessage()
    expect(message).toContain("missing apiKey for provider 'openai'")
    expect(message).not.toContain('sk-other-secret')
  })

  it('does not leak file contents through a JSON parse error', () => {
    // Node quotes a snippet of the source in SyntaxError messages.
    const file = writeLocal('{ "apiKey": sk-live-SECRET-VALUE-1234567890, ')
    const message = mod.missingConfigMessage()
    expect(message).toContain(file)
    expect(message).toContain('not valid JSON')
    expect(message).not.toContain('SECRET')
    expect(message).not.toContain('sk-live')
  })

  it('rejects a config that is not an object', () => {
    writeLocal('null')
    expect(mod.getLocalConfigError()).toContain('must be a JSON object')
    mod.clearLocalConfigCache()
    writeLocal('[1, 2]')
    expect(mod.getLocalConfigError()).toContain('must be a JSON object')
  })

  it('returns null for a complete config', () => {
    writeLocal(JSON.stringify({ provider: 'ollama', model: 'llama3', wikiDir: '/w', rawDir: '/w/raw' }))
    expect(mod.getLocalConfigError()).toBeNull()
    expect(mod.hasLocalConfig()).toBe(true)
  })
})
