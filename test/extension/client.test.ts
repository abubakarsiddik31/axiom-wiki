import { describe, it, expect } from 'vitest'

import { ScoutClient, parseItem, scoutBaseUrl, type FetchLike } from '../../apps/extension/src/lib/client.js'
import { ScoutHttpError, ScoutNetworkError } from '../../apps/extension/src/lib/errors.js'
import type { ShareBody } from '../../apps/extension/src/lib/share.js'

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

const item = { id: 'scout_aaa', status: 'queued', url: 'https://youtube.com/watch?v=dQw4w9WgXcQ', meta: { title: 'T' } }

describe('parseItem', () => {
  it('reads the fields the extension uses', () => {
    expect(parseItem({ ...item, phase: 'compiling', message: 'm', result: { pages: ['sources/a'], webUrl: 'http://localhost:1717/page/sources/a' } })).toEqual({
      id: 'scout_aaa',
      status: 'queued',
      url: item.url,
      phase: 'compiling',
      message: 'm',
      title: 'T',
      pages: ['sources/a'],
      webUrl: 'http://localhost:1717/page/sources/a',
    })
  })

  it('rejects non-items, odd ids, and unknown statuses', () => {
    for (const bad of [null, 'x', {}, { id: 'a b', status: 'queued' }, { id: 'ok', status: 'exploded' }, { id: 5, status: 'done' }]) expect(parseItem(bad)).toBeNull()
  })
})

describe('ScoutClient', () => {
  it('sends the token only on authenticated calls, and JSON for bodies', async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = []
    const fetch: FetchLike = async (url, init) => {
      seen.push({ url, init })
      return json(202, { ok: true, added: [item], duplicates: [] })
    }
    const client = new ScoutClient({ baseUrl: scoutBaseUrl(1719), token: 'tok_tok_tok', fetch })
    await client.health()
    await client.share({ url: 'https://example.com' })
    expect(seen[0]?.url).toBe('http://127.0.0.1:1719/status')
    expect(seen[0]?.init?.headers).toEqual({})
    expect(seen[1]?.url).toBe('http://127.0.0.1:1719/share')
    expect(seen[1]?.init?.headers).toEqual({ 'X-Scout-Token': 'tok_tok_tok', 'Content-Type': 'application/json' })
    expect(seen[1]?.init?.method).toBe('POST')
  })

  it('treats duplicates as success and returns them with the new items', async () => {
    const fetch: FetchLike = async () => json(202, { ok: true, added: [], duplicates: [{ ...item, id: 'scout_bbb' }] })
    const result = await new ScoutClient({ baseUrl: scoutBaseUrl(1), token: 'tok_tok_tok', fetch }).share({ url: 'https://example.com' })
    expect(result).toMatchObject({ added: 0, duplicates: 1, items: [{ id: 'scout_bbb' }] })
  })

  it('maps a refused connection and a timeout to network errors', async () => {
    const refused = new ScoutClient({ baseUrl: scoutBaseUrl(1), fetch: async () => Promise.reject(new TypeError('fetch failed')) })
    await expect(refused.health()).rejects.toBeInstanceOf(ScoutNetworkError)

    const timedOut = new ScoutClient({
      baseUrl: scoutBaseUrl(1),
      fetch: async () => Promise.reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })),
    })
    await expect(timedOut.health()).rejects.toMatchObject({ timedOut: true })
  })

  it('maps non-2xx answers to HTTP errors carrying the server message', async () => {
    const client = new ScoutClient({ baseUrl: scoutBaseUrl(1), token: 'tok_tok_tok', fetch: async () => json(400, { error: 'bad anchor' }) })
    await expect(client.share({ url: 'https://example.com' })).rejects.toMatchObject({ status: 400, serverMessage: 'bad anchor' })
    const text = new ScoutClient({ baseUrl: scoutBaseUrl(1), fetch: async () => new Response('Forbidden: unexpected Host header.', { status: 403 }) })
    await expect(text.health()).rejects.toMatchObject({ status: 403 })
  })

  it('refuses ids that are not safe path segments without calling the network', async () => {
    let calls = 0
    const client = new ScoutClient({ baseUrl: scoutBaseUrl(1), token: 'tok_tok_tok', fetch: async () => (calls += 1, json(200, {})) })
    expect(await client.item('../x')).toBeNull()
    expect(await client.retry('a/b')).toBeNull()
    expect(await client.queue(['../x', 'a b'])).toEqual({ items: [], missing: [] })
    expect(calls).toBe(0)
  })

  it('asks for at most 50 ids, URL-encoded', async () => {
    const urls: string[] = []
    const client = new ScoutClient({ baseUrl: scoutBaseUrl(1), token: 'tok_tok_tok', fetch: async (url) => (urls.push(url), json(200, { items: [], missing: [] })) })
    await client.queue(Array.from({ length: 80 }, (_, i) => `id${i}`))
    expect(new URL(urls[0] as string).searchParams.get('ids')?.split(',')).toHaveLength(50)
  })

  describe('share with the optional content field', () => {
    const body: ShareBody = { url: 'https://example.com/a', content: { kind: 'article', markdown: 'text' } }

    function flaky(status: number) {
      const bodies: unknown[] = []
      const fetch: FetchLike = async (_url, init) => {
        const sent = JSON.parse(String(init?.body))
        bodies.push(sent)
        return 'content' in sent ? json(status, { error: 'rejected' }) : json(202, { ok: true, added: [item], duplicates: [] })
      }
      return { bodies, client: new ScoutClient({ baseUrl: scoutBaseUrl(1), token: 'tok_tok_tok', fetch }) }
    }

    it.each([400, 413])('retries once without content after a %i', async (status) => {
      const { bodies, client } = flaky(status)
      const result = await client.shareWithFallback(body)
      expect(result).toMatchObject({ droppedContent: true, added: 1 })
      expect(bodies).toHaveLength(2)
      expect(bodies[0]).toHaveProperty('content')
      expect(bodies[1]).not.toHaveProperty('content')
      expect(bodies[1]).toMatchObject({ url: 'https://example.com/a' })
    })

    it('does not retry other failures, or when there was no content', async () => {
      const { bodies, client } = flaky(500)
      await expect(client.shareWithFallback(body)).rejects.toBeInstanceOf(ScoutHttpError)
      expect(bodies).toHaveLength(1)

      let calls = 0
      const plain = new ScoutClient({ baseUrl: scoutBaseUrl(1), token: 'tok_tok_tok', fetch: async () => (calls += 1, json(400, { error: 'x' })) })
      await expect(plain.shareWithFallback({ url: 'https://example.com' })).rejects.toBeInstanceOf(ScoutHttpError)
      expect(calls).toBe(1)
    })

    it('surfaces the error if the retry fails too', async () => {
      const client = new ScoutClient({ baseUrl: scoutBaseUrl(1), token: 'tok_tok_tok', fetch: async () => json(400, { error: 'still bad' }) })
      await expect(client.shareWithFallback(body)).rejects.toMatchObject({ status: 400, serverMessage: 'still bad' })
    })
  })
})
