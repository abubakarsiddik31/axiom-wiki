import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const sdk = vi.hoisted(() => ({
  google: [] as Array<{ apiKey?: string }>,
  openai: [] as Array<{ apiKey?: string; baseURL?: string }>,
}))

vi.mock('@ai-sdk/google', () => ({
  google: {},
  createGoogleGenerativeAI: (opts: { apiKey?: string }) => {
    sdk.google.push(opts)
    return { embedding: (id: string) => ({ id }) }
  },
}))

vi.mock('@ai-sdk/openai', () => ({
  openai: {},
  createOpenAI: (opts: { apiKey?: string; baseURL?: string }) => {
    sdk.openai.push(opts)
    return { embedding: (id: string) => ({ id }) }
  },
}))

vi.mock('ai', () => ({
  embed: async () => ({ embedding: [0.1, 0.2, 0.3] }),
  embedMany: async ({ values }: { values: string[] }) => ({ embeddings: values.map(() => [0.1, 0.2, 0.3]) }),
}))

import type { AxiomConfig } from '../../src/config/index.js'
import {
  EmbeddingKeyError,
  assertEmbeddingCredentials,
  defaultEmbeddingProviderFor,
  generateEmbedding,
  generateEmbeddings,
  probeEmbeddingDimensions,
  resetEmbeddingWarnings,
  resolveEmbeddingApiKey,
} from '../../src/core/embeddings.js'
import { indexPagesBestEffort, reindexWiki } from '../../src/core/indexing.js'
import {
  checkEmbeddingConsistency,
  getOrama,
  hybridSearch,
  persistOrama,
  saveSearchManifest,
} from '../../src/core/search/orama-store.js'

const CHAT_KEY = 'chat-key-must-not-leak'

function cfg(
  provider: AxiomConfig['provider'],
  embeddings: AxiomConfig['embeddings'],
  extra: Partial<AxiomConfig> = {},
): AxiomConfig {
  return {
    provider,
    apiKey: provider === 'ollama' ? '' : CHAT_KEY,
    model: 'm',
    wikiDir: '/tmp/unused-wiki',
    rawDir: '/tmp/unused-raw',
    embeddings,
    ...extra,
  }
}

const OTHER_CHAT_PROVIDERS: Array<AxiomConfig['provider']> = [
  'anthropic',
  'openrouter',
  'deepseek',
  'groq',
  'mistral',
  'xai',
]

beforeEach(() => {
  sdk.google.length = 0
  sdk.openai.length = 0
  resetEmbeddingWarnings()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('resolveEmbeddingApiKey', () => {
  it('reuses the chat key only for the same vendor', () => {
    expect(resolveEmbeddingApiKey(cfg('google', { provider: 'google' }))).toBe(CHAT_KEY)
    expect(resolveEmbeddingApiKey(cfg('openai', { provider: 'openai' }))).toBe(CHAT_KEY)
  })

  it('throws for a different vendor and never returns the chat key', () => {
    const cases: Array<[AxiomConfig['provider'], 'google' | 'openai']> = [
      ['google', 'openai'],
      ['openai', 'google'],
      ...OTHER_CHAT_PROVIDERS.flatMap((p): Array<[AxiomConfig['provider'], 'google' | 'openai']> => [
        [p, 'google'],
        [p, 'openai'],
      ]),
    ]
    for (const [chat, emb] of cases) {
      expect(() => resolveEmbeddingApiKey(cfg(chat, { provider: emb }))).toThrow(EmbeddingKeyError)
    }
  })

  it('treats OpenAI-compatible chat providers as separate vendors from OpenAI', () => {
    for (const chat of ['openrouter', 'deepseek', 'groq', 'mistral', 'xai'] as const) {
      expect(() => resolveEmbeddingApiKey(cfg(chat, { provider: 'openai' }))).toThrow(EmbeddingKeyError)
    }
  })

  it('always prefers an explicit embeddings key', () => {
    expect(resolveEmbeddingApiKey(cfg('google', { provider: 'google', apiKey: 'own' }))).toBe('own')
    expect(resolveEmbeddingApiKey(cfg('anthropic', { provider: 'google', apiKey: ' own ' }))).toBe('own')
  })

  it('uses a key saved for that vendor, but not one saved for another', () => {
    const withGoogle = cfg('anthropic', { provider: 'google' }, { providerApiKeys: { google: 'saved-google' } })
    expect(resolveEmbeddingApiKey(withGoogle)).toBe('saved-google')
    const withOpenai = cfg('anthropic', { provider: 'google' }, { providerApiKeys: { openai: 'saved-openai' } })
    expect(() => resolveEmbeddingApiKey(withOpenai)).toThrow(EmbeddingKeyError)
  })

  it('needs no key for Ollama', () => {
    expect(resolveEmbeddingApiKey(cfg('anthropic', { provider: 'ollama' }))).toBeUndefined()
    expect(resolveEmbeddingApiKey(cfg('ollama', { provider: 'ollama' }))).toBeUndefined()
  })

  it('gives an actionable message', () => {
    expect(() => resolveEmbeddingApiKey(cfg('anthropic', { provider: 'google' }))).toThrow(
      /Google Gemini embeddings.*own API key.*axiom-wiki embed --setup/s,
    )
  })

  it('rejects disabled embeddings with a plain error', () => {
    expect(() => resolveEmbeddingApiKey(cfg('google', { provider: 'none' }))).toThrow('Embeddings not configured')
    expect(() => assertEmbeddingCredentials(cfg('google', { provider: 'none' }))).not.toThrow()
  })
})

describe('embedding clients never receive another vendor key', () => {
  it('constructs no client in the cross-vendor case', async () => {
    const bad = [
      cfg('anthropic', { provider: 'google' }),
      cfg('anthropic', { provider: 'openai' }),
      cfg('google', { provider: 'openai' }),
      cfg('openai', { provider: 'google' }),
      cfg('openrouter', { provider: 'openai' }),
    ]
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const config of bad) {
      await expect(generateEmbedding(config, 'x')).rejects.toBeInstanceOf(EmbeddingKeyError)
      await expect(generateEmbeddings(config, ['x'])).rejects.toBeInstanceOf(EmbeddingKeyError)
      await expect(probeEmbeddingDimensions(config)).rejects.toBeInstanceOf(EmbeddingKeyError)
    }
    expect(sdk.google).toHaveLength(0)
    expect(sdk.openai).toHaveLength(0)
  })

  it('sends the chat key to its own vendor and the explicit key when set', async () => {
    await generateEmbedding(cfg('google', { provider: 'google' }), 'x')
    await generateEmbeddings(cfg('openai', { provider: 'openai' }), ['x'])
    await generateEmbedding(cfg('anthropic', { provider: 'google', apiKey: 'own-google' }), 'x')
    expect(sdk.google.map((o) => o.apiKey)).toEqual([CHAT_KEY, 'own-google'])
    expect(sdk.openai.map((o) => o.apiKey)).toEqual([CHAT_KEY])
  })

  it('does not send a chat key to the Ollama embeddings client', async () => {
    await generateEmbedding(cfg('anthropic', { provider: 'ollama' }), 'x')
    expect(sdk.openai).toHaveLength(1)
    expect(sdk.openai[0]?.apiKey).toBe('ollama')
    expect(sdk.google).toHaveLength(0)
  })

  it('warns once per process however many calls fail', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const config = cfg('anthropic', { provider: 'google' })
    for (let i = 0; i < 5; i++) {
      await generateEmbedding(config, 'x').catch(() => {})
      await generateEmbeddings(config, ['x']).catch(() => {})
    }
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('needs its own API key')
  })
})

describe('probeEmbeddingDimensions', () => {
  it('reports a non-credential failure through onFallback and keeps the known size', async () => {
    const ai = await import('ai')
    vi.spyOn(ai, 'embed').mockRejectedValueOnce(new Error('network down'))
    const reasons: string[] = []
    const dims = await probeEmbeddingDimensions(
      cfg('google', { provider: 'google', model: 'text-embedding-004' }),
      3000,
      (r) => reasons.push(r),
    )
    expect(dims).toBe(768)
    expect(reasons).toEqual(['network down'])
  })
})

describe('init default', () => {
  it('offers embeddings only for providers that have their own', () => {
    expect(defaultEmbeddingProviderFor('google')).toBe('google')
    expect(defaultEmbeddingProviderFor('openai')).toBe('openai')
    expect(defaultEmbeddingProviderFor('ollama')).toBe('ollama')
    for (const p of OTHER_CHAT_PROVIDERS) expect(defaultEmbeddingProviderFor(p)).toBeNull()
  })
})

describe('saved bad config fails closed and degrades', () => {
  let dir: string

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-embkey-'))
    fs.mkdirSync(path.join(dir, 'wiki/pages/concepts'), { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'wiki/pages/concepts/alpha.md'),
      '---\ntitle: Alpha\nsummary: about alpha\ntags: []\ncategory: concepts\n---\nAlpha content about widgets.\n',
    )
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const bad = () => cfg('anthropic', { provider: 'google', model: 'text-embedding-004', dimensions: 768 }, { wikiDir: dir, rawDir: path.join(dir, 'raw') })

  it('keyword search still works with one warning and no client built', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const config = bad()
    // A consistent index, so the search reaches the embedding step.
    await getOrama(config)
    await persistOrama(config)
    saveSearchManifest(dir, {
      version: 1,
      provider: 'google',
      model: 'text-embedding-004',
      dimensions: 768,
      lastReindexAt: new Date().toISOString(),
    })
    expect(checkEmbeddingConsistency(config).consistent).toBe(true)

    const first = await hybridSearch(config, 'widgets')
    const second = await hybridSearch(config, 'widgets')
    expect(first.hits).toEqual([])
    expect(second.hits).toEqual([])
    expect(sdk.google).toHaveLength(0)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(error).not.toHaveBeenCalled()
  })

  it('reindexWiki returns a warning instead of crashing or sending a key', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const result = await reindexWiki(bad())
    expect(result.count).toBe(0)
    expect(result.warning).toMatch(/^semantic indexing skipped: .*own API key/)
    expect(sdk.google).toHaveLength(0)
    expect(warn).toHaveBeenCalledTimes(1)
  })
})

describe('indexPagesBestEffort', () => {
  it('returns a single warning for a run and never throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const config = cfg('anthropic', { provider: 'google' })
    const result = await indexPagesBestEffort(config, ['a.md', 'b.md', 'c.md'])
    expect(result.indexed).toBe(0)
    expect(result.warning).toMatch(/^semantic indexing skipped: /)
    expect(result.warning?.match(/semantic indexing skipped/g)).toHaveLength(1)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(sdk.google).toHaveLength(0)
  })

  it('is a no-op when semantic search is off', async () => {
    expect(await indexPagesBestEffort(cfg('anthropic', { provider: 'none' }), ['a.md'])).toEqual({ indexed: 0 })
    expect(await indexPagesBestEffort(cfg('anthropic', undefined), ['a.md'])).toEqual({ indexed: 0 })
  })
})
