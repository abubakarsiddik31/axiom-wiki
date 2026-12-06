import { google, createGoogleGenerativeAI } from '@ai-sdk/google';
import { openai, createOpenAI } from '@ai-sdk/openai';
import { embed, embedMany } from 'ai';
import type { AxiomConfig } from '../config/index.js';
import { PROVIDERS } from '../config/models.js';

export interface EmbeddingResult {
  embedding: number[];
}

export interface EmbedManyResult {
  embeddings: number[][];
}

/**
 * Thrown when the configured embeddings provider has no usable credential of
 * its own. It is a configuration problem, not a transient failure: callers
 * degrade to keyword search and say why, they do not retry.
 */
export class EmbeddingKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EmbeddingKeyError';
  }
}

function providerLabel(id: string): string {
  return (PROVIDERS as Record<string, { label: string } | undefined>)[id]?.label ?? id;
}

/**
 * The API key for the embeddings provider, or undefined when none is needed
 * (Ollama).
 *
 * A key is only ever sent to the vendor it belongs to. The chat provider's key
 * is reused only when embeddings use that same provider id. OpenAI-compatible
 * chat providers (OpenRouter, DeepSeek, Groq, Mistral, xAI) are separate vendors
 * even though they share the OpenAI client, so their keys never fall back to
 * OpenAI embeddings. When no key can be resolved this throws instead of
 * guessing.
 */
export function resolveEmbeddingApiKey(config: AxiomConfig): string | undefined {
  const { embeddings } = config;
  if (!embeddings || embeddings.provider === 'none') {
    throw new Error('Embeddings not configured');
  }
  const provider = embeddings.provider;
  if (provider === 'ollama') return undefined;

  const explicit = embeddings.apiKey?.trim();
  if (explicit) return explicit;

  if (config.provider === provider && config.apiKey) return config.apiKey;

  // A key the user stored for this vendor when switching chat providers.
  const saved = (config.providerApiKeys as Record<string, string | undefined> | undefined)?.[provider];
  if (saved) return saved;

  throw new EmbeddingKeyError(
    `Semantic search uses ${providerLabel(provider)} embeddings and needs its own API key; ` +
      `your ${providerLabel(config.provider)} key is not sent to a different provider. ` +
      'Run "axiom-wiki embed --setup" to add a key (or pick Ollama, or turn semantic search off). ' +
      'Searches use keywords only until then.',
  );
}

/** Throws EmbeddingKeyError when embeddings are enabled but have no credential. */
export function assertEmbeddingCredentials(config: AxiomConfig): void {
  if (!config.embeddings || config.embeddings.provider === 'none') return;
  resolveEmbeddingApiKey(config);
}

let warnedReasons = new Set<string>();

/** Print a semantic-search warning once per process per distinct reason. */
export function warnEmbeddingsOnce(reason: string): void {
  if (warnedReasons.has(reason)) return;
  warnedReasons.add(reason);
  console.warn(`[semantic search] ${reason}`);
}

/** Test hook: forget which warnings were already shown. */
export function resetEmbeddingWarnings(): void {
  warnedReasons = new Set<string>();
}

/** resolveEmbeddingApiKey, plus the one visible warning for a missing key. */
function keyFor(config: AxiomConfig): string | undefined {
  try {
    return resolveEmbeddingApiKey(config);
  } catch (err) {
    if (err instanceof EmbeddingKeyError) warnEmbeddingsOnce(err.message);
    throw err;
  }
}

/**
 * The embeddings provider init offers for a chat provider, or null when that
 * chat provider has no embeddings of its own. Anthropic, OpenRouter, DeepSeek,
 * Groq, Mistral and xAI cannot be defaulted to Google: that would need a
 * Google key the user never entered.
 */
export function defaultEmbeddingProviderFor(
  chatProvider: AxiomConfig['provider'],
): 'google' | 'openai' | 'ollama' | null {
  return chatProvider === 'google' || chatProvider === 'openai' || chatProvider === 'ollama'
    ? chatProvider
    : null;
}

export async function generateEmbedding(config: AxiomConfig, text: string): Promise<number[]> {
  const { embeddings } = config;
  if (!embeddings || embeddings.provider === 'none') {
    throw new Error('Embeddings not configured');
  }

  const provider = embeddings.provider;
  const modelId = embeddings.model || getDefaultModel(provider);
  const apiKey = keyFor(config);

  if (provider === 'google') {
    const googleProvider = createGoogleGenerativeAI({ apiKey });
    const { embedding } = await embed({
      model: googleProvider.embedding(modelId),
      value: text,
    });
    return embedding;
  }

  if (provider === 'openai') {
    const openaiProvider = createOpenAI({ apiKey });
    const { embedding } = await embed({
      model: openaiProvider.embedding(modelId),
      value: text,
    });
    return embedding;
  }

  if (provider === 'ollama') {
    const baseUrl = config.ollamaBaseUrl || 'http://localhost:11434/v1';
    const ollama = createOpenAI({
      baseURL: baseUrl,
      apiKey: 'ollama',
    });
    try {
      const { embedding } = await embed({
        model: ollama.embedding(modelId),
        value: text,
      });
      return embedding;
    } catch (err: any) {
      if (err.message?.includes('404') || err.message?.includes('not found')) {
        throw new Error(`Ollama model "${modelId}" not found. Run "ollama pull ${modelId}" first.`);
      }
      if (err.message?.includes('ECONNREFUSED')) {
        throw new Error(`Could not connect to Ollama at ${baseUrl}. Is Ollama running?`);
      }
      throw err;
    }
  }

  throw new Error(`Unsupported embedding provider: ${provider}`);
}

export async function generateEmbeddings(config: AxiomConfig, texts: string[]): Promise<number[][]> {
  const { embeddings } = config;
  if (!embeddings || embeddings.provider === 'none') {
    throw new Error('Embeddings not configured');
  }

  const provider = embeddings.provider;
  const modelId = embeddings.model || getDefaultModel(provider);
  const apiKey = keyFor(config);

  if (provider === 'google') {
    const googleProvider = createGoogleGenerativeAI({ apiKey });
    const { embeddings: result } = await embedMany({
      model: googleProvider.embedding(modelId),
      values: texts,
    });
    return result;
  }

  if (provider === 'openai') {
    const openaiProvider = createOpenAI({ apiKey });
    const { embeddings: result } = await embedMany({
      model: openaiProvider.embedding(modelId),
      values: texts,
    });
    return result;
  }

  if (provider === 'ollama') {
    const baseUrl = config.ollamaBaseUrl || 'http://localhost:11434/v1';
    const ollama = createOpenAI({
      baseURL: baseUrl,
      apiKey: 'ollama',
    });
    try {
      const { embeddings: result } = await embedMany({
        model: ollama.embedding(modelId),
        values: texts,
      });
      return result;
    } catch (err: any) {
      if (err.message?.includes('404') || err.message?.includes('not found')) {
        throw new Error(`Ollama model "${modelId}" not found. Run "ollama pull ${modelId}" first.`);
      }
      if (err.message?.includes('ECONNREFUSED')) {
        throw new Error(`Could not connect to Ollama at ${baseUrl}. Is Ollama running?`);
      }
      throw err;
    }
  }

  throw new Error(`Unsupported embedding provider: ${provider}`);
}

export function getDefaultModel(provider: string): string {
  switch (provider) {
    case 'google':
      return 'text-embedding-004';
    case 'openai':
      return 'text-embedding-3-small';
    case 'ollama':
      return 'nomic-embed-text';
    default:
      return '';
  }
}

export const KNOWN_DIMENSIONS: Record<string, number> = {
  // Google
  'text-embedding-004': 768,
  'gemini-embedding-001': 3072,
  'gemini-embedding-2': 3072,
  'gemini-embedding-2-preview': 3072,
  // OpenAI
  'text-embedding-3-small': 1536,
  'text-embedding-3-large': 3072,
  'text-embedding-ada-002': 1536,
  // Ollama / open source standard
  'nomic-embed-text': 768,
  'all-minilm': 384,
  'all-minilm:l6-v2': 384,
  'bge-small-en': 384,
  'bge-base-en': 768,
  'bge-large-en': 1024,
  'bge-large': 1024,
  'mxbai-embed-large': 1024,
  'snowflake-arctic-embed': 1024,
  'snowflake-arctic-embed:m': 768,
  'snowflake-arctic-embed:s': 384,
};

export function getKnownDimensions(modelId: string, provider?: string): number | null {
  const norm = modelId.toLowerCase().trim();
  if (KNOWN_DIMENSIONS[norm]) return KNOWN_DIMENSIONS[norm];
  for (const [key, dim] of Object.entries(KNOWN_DIMENSIONS)) {
    if (norm.includes(key)) return dim;
  }
  if (provider === 'openai') return 1536;
  if (provider === 'google') return 768;
  return null;
}

/**
 * Ask the provider for the real vector size, falling back to the known size of
 * the model. A missing credential throws EmbeddingKeyError (nothing is sent);
 * any other probe failure calls `onFallback` with the reason and keeps going.
 */
export async function probeEmbeddingDimensions(
  config: AxiomConfig,
  timeoutMs = 3000,
  onFallback?: (reason: string) => void,
): Promise<number> {
  const { embeddings } = config;
  if (!embeddings || embeddings.provider === 'none') {
    return 768;
  }

  assertEmbeddingCredentials(config);

  const modelId = embeddings.model || getDefaultModel(embeddings.provider);
  const known = getKnownDimensions(modelId, embeddings.provider);

  try {
    const probePromise = generateEmbedding(config, 'probe');
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Embedding probe timed out')), timeoutMs)
    );
    const vector = await Promise.race([probePromise, timeoutPromise]);
    if (Array.isArray(vector) && vector.length > 0) {
      return vector.length;
    }
  } catch (err) {
    if (err instanceof EmbeddingKeyError) throw err;
    onFallback?.(err instanceof Error ? err.message : String(err));
    if (known) return known;
    return 768;
  }

  return known || 768;
}
