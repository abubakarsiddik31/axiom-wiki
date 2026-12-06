import React, { useState, useEffect } from 'react'
import { Box, Text, useApp, useInput } from 'ink'
import SelectInput from 'ink-select-input'
import TextInput from 'ink-text-input'
import { count } from '@orama/orama'
import { getConfig, setConfig, type AxiomConfig } from '../../config/index.js'
import { reindexWiki } from '../../core/indexing.js'
import { getOrama, checkEmbeddingConsistency, loadSearchManifest } from '../../core/search/orama-store.js'
import { getKnownDimensions, probeEmbeddingDimensions, EmbeddingKeyError, resolveEmbeddingApiKey } from '../../core/embeddings.js'
import path from 'path'
import fs from 'fs'

interface Props {
  setup?: boolean
  reindex?: boolean
  status?: boolean
  onExit?: () => void
}

type Step = 'menu' | 'provider' | 'apiKey' | 'model' | 'reindexing' | 'status' | 'done'

export function EmbedScreen({ setup, reindex, status, onExit }: Props) {
  const { exit } = useApp()
  const doExit = onExit ?? exit
  const config = getConfig()

  const [step, setStep] = useState<Step>(reindex ? 'reindexing' : status ? 'status' : setup ? 'provider' : 'menu')
  const [provider, setProvider] = useState<'google' | 'openai' | 'ollama' | 'none'>(config?.embeddings?.provider ?? 'none')
  const [apiKey, setApiKey] = useState(config?.embeddings?.apiKey ?? '')
  const [model, setModel] = useState(config?.embeddings?.model ?? '')
  const [reindexCount, setReindexCount] = useState(0)
  const [warning, setWarning] = useState('')
  const [keyError, setKeyError] = useState('')
  const [notice, setNotice] = useState('')
  const [isReindexing, setIsReindexing] = useState(false)
  const [oramaStatus, setOramaStatus] = useState<{ totalPages: number; lastSyncAt: string | null } | null>(null)

  useInput((_input, key) => {
    if (key.escape) { doExit() }
    if ((step === 'done' || step === 'status') && key.return) { doExit() }
  })

  useEffect(() => {
    if (step === 'reindexing' && !isReindexing) {
      const run = async () => {
        if (!config) return
        setIsReindexing(true)
        const result = await reindexWiki(config)
        setReindexCount(result.count)
        setWarning(result.warning ?? '')
        setIsReindexing(false)
        setStep('done')
      }
      void run()
    }
  }, [step, isReindexing, config])

  useEffect(() => {
    if (step === 'status' && !oramaStatus) {
      const run = async () => {
        if (!config) return
        try {
          const db = await getOrama(config)
          const total = await count(db)
          setOramaStatus({
            totalPages: total,
            lastSyncAt: config.embeddings?.provider !== 'none' ? 'Active' : 'Disabled'
          })
        } catch {
          setOramaStatus({ totalPages: 0, lastSyncAt: 'Not found' })
        }
      }
      void run()
    }
  }, [step, oramaStatus, config])

  if (!config) {
    return (
      <Box padding={1}>
        <Text color="yellow">No configuration found. Run <Text color="cyan">axiom-wiki init</Text> first.</Text>
      </Box>
    )
  }

  if (step === 'menu') {
    const items = [
      { label: 'Setup Embedding Provider', value: 'provider' },
      { label: 'Re-index all pages', value: 'reindexing' },
      { label: 'Show status', value: 'status' },
      { label: 'Exit', value: 'exit' },
    ]
    return (
      <Box flexDirection="column" padding={1}>
        <Text bold underline>Semantic Search Management</Text>
        <Box marginTop={1}>
          <SelectInput
            items={items}
            onSelect={(item) => {
              if (item.value === 'exit') doExit()
              else setStep(item.value as Step)
            }}
          />
        </Box>
      </Box>
    )
  }

  if (step === 'provider') {
    const items = [
      { label: 'Google Gemini (Recommended)', value: 'google' },
      { label: 'OpenAI', value: 'openai' },
      { label: 'Ollama (Local)', value: 'ollama' },
      { label: 'Disable Semantic Search', value: 'none' },
    ]
    return (
      <Box flexDirection="column" padding={1}>
        <Text bold>Choose an embedding provider:</Text>
        <Box marginTop={1}>
          <SelectInput
            items={items}
            onSelect={(item) => {
              const p = item.value as any
              setProvider(p)
              if (p === 'none') {
                setConfig({ embeddings: { provider: 'none' } })
                setStep('done')
              } else if (p === 'ollama') {
                setStep('model')
              } else {
                setStep('apiKey')
              }
            }}
          />
        </Box>
      </Box>
    )
  }

  if (step === 'apiKey') {
    // The chat key is only reused for the same provider; anything else needs its own key.
    const canReuseChatKey = provider === config.provider && Boolean(config.apiKey)
    return (
      <Box flexDirection="column" padding={1}>
        <Text bold>Enter API Key for {provider}:</Text>
        {canReuseChatKey ? (
          <Text color="gray">(Press Enter to reuse your {config.provider} key from model setup)</Text>
        ) : (
          <Text color="gray">(Required: your {config.provider} key is never sent to a different provider)</Text>
        )}
        {keyError ? <Text color="yellow">{keyError}</Text> : null}
        <Box marginTop={1}>
          <Text>{'> '}</Text>
          <TextInput
            value={apiKey}
            onChange={setApiKey}
            mask="•"
            onSubmit={(val) => {
              const trimmed = val.trim()
              try {
                resolveEmbeddingApiKey({
                  ...config,
                  embeddings: { provider, apiKey: trimmed || undefined },
                })
              } catch (err) {
                if (err instanceof EmbeddingKeyError) {
                  setKeyError(`Enter an API key for ${provider}.`)
                  return
                }
                throw err
              }
              setKeyError('')
              setApiKey(trimmed)
              setStep('model')
            }}
          />
        </Box>
      </Box>
    )
  }

  if (step === 'model') {
    const defaultModels = {
      google: 'text-embedding-004',
      openai: 'text-embedding-3-small',
      ollama: 'nomic-embed-text',
      none: '',
    }
    const def = defaultModels[provider]
    return (
      <Box flexDirection="column" padding={1}>
        <Text bold>Enter Model ID:</Text>
        <Text color="gray">(Press Enter for default: {def})</Text>
        <Box marginTop={1}>
          <Text>{'> '}</Text>
          <TextInput
            value={model}
            placeholder={def}
            onChange={setModel}
            onSubmit={async (val) => {
              const m = val.trim() || def
              const knownDim = getKnownDimensions(m, provider) || (provider === 'openai' ? 1536 : 768)
              const tempConfig = {
                ...config,
                embeddings: {
                  provider,
                  apiKey: apiKey || undefined,
                  model: m,
                  dimensions: knownDim,
                },
              }
              let dimensions: number
              try {
                dimensions = await probeEmbeddingDimensions(tempConfig, 3000, (reason) =>
                  setNotice(`Could not probe the vector size (${reason}); using ${knownDim}.`),
                )
              } catch (err) {
                if (err instanceof EmbeddingKeyError) {
                  setKeyError(err.message)
                  setStep('apiKey')
                  return
                }
                throw err
              }
              setConfig({
                embeddings: {
                  provider,
                  apiKey: apiKey || undefined,
                  model: m,
                  dimensions,
                },
              })
              setStep('reindexing')
            }}
          />
        </Box>
      </Box>
    )
  }

  if (step === 'reindexing') {
    return (
      <Box flexDirection="column" padding={1}>
        <Text bold>Semantic Indexing in progress...</Text>
        <Text color="gray">This may take a few minutes depending on wiki size and provider.</Text>
        <Box marginTop={1}>
          <Text>Indexing pages...</Text>
        </Box>
      </Box>
    )
  }

  if (step === 'status') {
    const emb = config.embeddings
    const consistency = checkEmbeddingConsistency(config)
    const manifest = config ? loadSearchManifest(config.wikiDir) : null
    return (
      <Box flexDirection="column" padding={1}>
        <Text bold underline>Semantic Search Status</Text>
        <Box marginTop={1} flexDirection="column">
          <Text>  Enabled    : {emb?.provider !== 'none' ? <Text color="green">Yes</Text> : <Text color="red">No</Text>}</Text>
          <Text>  Provider   : <Text color="cyan">{emb?.provider ?? 'none'}</Text></Text>
          <Text>  Model      : <Text color="cyan">{emb?.model ?? 'N/A'}</Text></Text>
          <Text>  Dimensions : <Text color="cyan">{emb?.dimensions ?? 'N/A'}</Text></Text>
          <Text>  Index Size : <Text color="cyan">{oramaStatus?.totalPages ?? 0} indexed chunks</Text></Text>
          {manifest && (
            <Text>  Indexed At : <Text color="gray">{manifest.lastReindexAt}</Text></Text>
          )}
          <Text>  Consistency: {consistency.consistent ? <Text color="green">✓ Synchronized</Text> : <Text color="yellow">⚠ Mismatch ({consistency.message})</Text>}</Text>
        </Box>
        <Box marginTop={1}>
          <Text color="gray">Press Esc or Enter to return</Text>
        </Box>
      </Box>
    )
  }

  if (step === 'done') {
    return (
      <Box flexDirection="column" padding={1}>
        {warning ? (
          <Text bold color="yellow">⚠ {warning}</Text>
        ) : (
          <Text bold color="green">✓ Semantic Search configured successfully!</Text>
        )}
        {notice ? <Text color="yellow">{notice}</Text> : null}
        <Box marginTop={1}>
          <Text>Indexed <Text bold>{reindexCount}</Text> pages.</Text>
        </Box>
        <Box marginTop={1}>
          <Text color="gray">Press Enter to exit</Text>
        </Box>
      </Box>
    )
  }

  return null
}
