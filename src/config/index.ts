import Conf from 'conf'
import fs from 'fs'
import path from 'path'

export interface RerankConfig {
  provider: 'none' | 'local' | 'llm' | 'cohere'
  /** Local Hugging Face model id (or a preset key); Cohere model id for cohere. */
  model?: string
  /** Final number of seeds kept for the evidence block. */
  topN?: number
  /** Candidates pulled from hybrid search before reranking. */
  candidates?: number
  /** Cohere API key. Never exposed over the API. */
  apiKey?: string
}

export interface RevisitConfig {
  /** Enroll source pages captured from a link (Scout, clip, URL ingest) for revisiting. Default true. */
  autoEnroll?: boolean
  /** Most cards shown per day in the revisit queue and digest. Default 10, clamped to 1-100. */
  dailyLimit?: number
}

export interface AxiomConfig {
  provider: 'google' | 'openai' | 'anthropic' | 'openrouter' | 'deepseek' | 'groq' | 'mistral' | 'xai' | 'ollama'
  apiKey: string
  providerApiKeys?: Partial<Record<'google' | 'openai' | 'anthropic' | 'openrouter' | 'deepseek' | 'groq' | 'mistral' | 'xai', string>>
  auth?: {
    openai?: {
      method: 'apikey' | 'oauth'
      issuer?: string
      clientId?: string
      authUrl?: string
      tokenUrl?: string
      redirectPort?: number
      accessToken?: string
      refreshToken?: string
      tokenType?: string
      scope?: string
      expiresAt?: string
      configuredAt: string
    }
  }
  model: string
  wikiDir: string
  rawDir: string
  ollamaBaseUrl?: string
  /** Override Ollama num_ctx (context window tokens). Default: 65536. */
  ollamaNumCtx?: number
  /** Use [[page-name]] instead of [[category/page-name]] for Obsidian compatibility. */
  obsidianCompat?: boolean
  /** Enforce forensic citation verification (zero hallucinated citations). */
  forensicCitations?: boolean
  embeddings?: {
    provider: 'google' | 'openai' | 'ollama' | 'none'
    apiKey?: string
    model?: string
    dimensions?: number
  }
  /** Candidate reranking before the evidence block is built. */
  rerank?: RerankConfig
  /** Spaced resurfacing of captured pages. */
  revisit?: RevisitConfig
}

export type ConfigScope = 'local' | 'global'

const LOCAL_CONFIG_FILENAME = 'axiom/config.json'
const LEGACY_LOCAL_CONFIG_FILENAME = '.axiom/config.json'

const store = new Conf<AxiomConfig>({ projectName: 'axiom-wiki' })

function resolveProviderCredential(
  provider: AxiomConfig['provider'] | undefined,
  apiKey: string | undefined,
  providerApiKeys: AxiomConfig['providerApiKeys'] | undefined,
  auth: AxiomConfig['auth'] | undefined,
): string {
  if (!provider || provider === 'ollama') return ''
  if (apiKey) return apiKey
  if (provider === 'openai' && auth?.openai?.accessToken) return auth.openai.accessToken
  return providerApiKeys?.[provider] ?? ''
}

function getGlobalConfig(): AxiomConfig | null {
  const provider = store.get('provider')
  const apiKey = store.get('apiKey')
  const providerApiKeys = store.get('providerApiKeys')
  const auth = store.get('auth')
  const model = store.get('model')
  const wikiDir = store.get('wikiDir')
  const rawDir = store.get('rawDir')
  const resolvedApiKey = resolveProviderCredential(provider, apiKey, providerApiKeys, auth)

  if (!provider || !model || !wikiDir || !rawDir) return null
  if (provider !== 'ollama' && !resolvedApiKey) return null

  const ollamaBaseUrl =
    process.env['OLLAMA_BASE_URL'] ||
    store.get('ollamaBaseUrl') ||
    'http://localhost:11434/v1'

  const ollamaNumCtx = store.get('ollamaNumCtx')
  const obsidianCompat = store.get('obsidianCompat')
  const embeddings = store.get('embeddings')
  const rerank = store.get('rerank')
  const revisit = store.get('revisit')
  return { provider, apiKey: resolvedApiKey, providerApiKeys, auth, model, wikiDir, rawDir, ollamaBaseUrl, ollamaNumCtx, obsidianCompat, embeddings, rerank, revisit }
}

let _cachedLocalConfigPath: string | null | undefined = undefined

export function findLocalConfig(startDir?: string): string | null {
  if (_cachedLocalConfigPath !== undefined) return _cachedLocalConfigPath

  let dir = path.resolve(startDir ?? process.cwd())
  const root = path.parse(dir).root

  while (true) {
    const candidate = path.join(dir, LOCAL_CONFIG_FILENAME)
    if (fs.existsSync(candidate)) {
      _cachedLocalConfigPath = candidate
      return candidate
    }
    // Fall back to legacy .axiom/ directory for existing users
    const legacyCandidate = path.join(dir, LEGACY_LOCAL_CONFIG_FILENAME)
    if (fs.existsSync(legacyCandidate)) {
      _cachedLocalConfigPath = legacyCandidate
      return legacyCandidate
    }
    const parent = path.dirname(dir)
    if (parent === dir || dir === root) break
    dir = parent
  }

  _cachedLocalConfigPath = null
  return null
}

interface LocalConfigFile {
  provider?: AxiomConfig['provider']
  apiKey?: string
  providerApiKeys?: AxiomConfig['providerApiKeys']
  auth?: AxiomConfig['auth']
  model?: string
  wikiDir?: string
  rawDir?: string
  ollamaBaseUrl?: string
  ollamaNumCtx?: number
  obsidianCompat?: boolean
  embeddings?: AxiomConfig['embeddings']
  rerank?: AxiomConfig['rerank']
  revisit?: AxiomConfig['revisit']
}

function readLocalConfig(configPath: string): AxiomConfig | null {
  try {
    const raw = fs.readFileSync(configPath, 'utf-8')
    const parsed: LocalConfigFile = JSON.parse(raw)
    const { provider, apiKey, providerApiKeys, auth, model, wikiDir, rawDir, ollamaBaseUrl, ollamaNumCtx, obsidianCompat, embeddings, rerank, revisit } = parsed
    const resolvedApiKey = resolveProviderCredential(provider, apiKey, providerApiKeys, auth)

    if (!provider || !model || !wikiDir || !rawDir) return null
    if (provider !== 'ollama' && !resolvedApiKey) return null

    const resolvedOllamaUrl =
      process.env['OLLAMA_BASE_URL'] ?? ollamaBaseUrl ?? 'http://localhost:11434/v1'

    return {
      provider,
      apiKey: resolvedApiKey,
      providerApiKeys,
      auth,
      model,
      wikiDir,
      rawDir,
      ollamaBaseUrl: resolvedOllamaUrl,
      ollamaNumCtx,
      obsidianCompat,
      embeddings,
      rerank,
      revisit,
    }
  } catch {
    return null
  }
}

export function getLocalConfig(): AxiomConfig | null {
  const configPath = findLocalConfig()
  if (!configPath) return null
  return readLocalConfig(configPath)
}

export function hasLocalConfig(): boolean {
  return getLocalConfig() !== null
}

export function setLocalConfig(cfg: Partial<AxiomConfig>, configPath?: string): void {
  const target = configPath ?? findLocalConfig() ?? path.join(process.cwd(), LOCAL_CONFIG_FILENAME)

  if (cfg.wikiDir && !path.isAbsolute(cfg.wikiDir)) {
    cfg = { ...cfg, wikiDir: path.resolve(cfg.wikiDir) }
  }
  if (cfg.rawDir && !path.isAbsolute(cfg.rawDir)) {
    cfg = { ...cfg, rawDir: path.resolve(cfg.rawDir) }
  }

  let existing: LocalConfigFile = {}
  try {
    existing = JSON.parse(fs.readFileSync(target, 'utf-8'))
  } catch {
    // File doesn't exist or is empty — start fresh
  }

  const merged = { ...existing, ...cfg }
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, JSON.stringify(merged, null, 2), 'utf-8')
}

export function configScope(): ConfigScope {
  return getLocalConfig() !== null ? 'local' : 'global'
}

/** Clear the cached local config path. Call after renaming the config directory. */
export function clearLocalConfigCache(): void {
  _cachedLocalConfigPath = undefined
}

/** Returns true if the local config is in a legacy `.axiom/` directory. */
export function isLegacyLocalConfig(): boolean {
  const configPath = findLocalConfig()
  if (!configPath) return false
  return configPath.includes('/.axiom/')
}

/**
 * Why the local config (if any) is unusable, or null when there is none or it
 * is fine. The text is safe to print: it names the file and the problem, never
 * a value from it. Do not interpolate a parse error's message here; Node's
 * JSON errors quote a snippet of the source, and that can be an API key.
 */
export function getLocalConfigError(): string | null {
  const configPath = findLocalConfig()
  if (!configPath) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, 'utf-8'))
  } catch (e) {
    if (e instanceof SyntaxError) return `Local config at ${configPath} is not valid JSON.`
    const code = (e as NodeJS.ErrnoException).code
    return `Local config at ${configPath} could not be read${code ? ` (${code})` : ''}.`
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return `Local config at ${configPath} must be a JSON object.`
  }
  const config = parsed as LocalConfigFile
  const { provider, model, wikiDir, rawDir } = config

  if (!provider || !model || !wikiDir || !rawDir) {
    return `Local config at ${configPath} is missing required fields (provider, model, wikiDir, rawDir).`
  }
  const hasProviderKey = Boolean(resolveProviderCredential(provider, config.apiKey, config.providerApiKeys, config.auth))
  if (provider !== 'ollama' && !hasProviderKey) {
    return `Local config at ${configPath} is missing apiKey for provider '${provider}'.`
  }
  return null
}

/**
 * The message for a command that needs a working config and found none. When a
 * local config file exists but is unusable, say so instead of claiming nothing
 * is configured.
 */
export function missingConfigMessage(): string {
  const problem = getLocalConfigError()
  if (problem) return `${problem}\nFix that file, or run: axiom-wiki init`
  return 'Axiom Wiki is not configured. Run: axiom-wiki init'
}

export function getConfig(): AxiomConfig | null {
  const local = getLocalConfig()
  if (local) return local
  return getGlobalConfig()
}

export function setConfig(cfg: Partial<AxiomConfig>): void {
  const localPath = findLocalConfig()
  if (localPath) {
    setLocalConfig(cfg, localPath)
  } else {
    for (const [key, value] of Object.entries(cfg)) {
      if (value === undefined) {
        store.delete(key as keyof AxiomConfig)
      } else {
        store.set(key as keyof AxiomConfig, value)
      }
    }
  }
}

export function hasConfig(): boolean {
  return getConfig() !== null
}

export function clearConfig(scope?: ConfigScope): void {
  const target = scope ?? configScope()
  if (target === 'local') {
    const localPath = findLocalConfig()
    if (localPath) fs.writeFileSync(localPath, '{}', 'utf-8')
  } else {
    store.clear()
  }
}
