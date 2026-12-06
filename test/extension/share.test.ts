import { describe, it, expect } from 'vitest'

import {
  MAX_ANCHOR_SECONDS,
  MAX_BODY_BYTES,
  MAX_NOTE_CHARS,
  MAX_TAGS,
  boundContent,
  buildShareBody,
  formatClock,
  parseClock,
  parseTags,
  validAnchorSeconds,
  withoutContent,
} from '../../apps/extension/src/lib/share.js'

describe('parseTags', () => {
  it('splits on commas and spaces, strips #, lowercases, and de-duplicates', () => {
    expect(parseTags('#Read-Later, AI notes,ai')).toEqual(['read-later', 'ai', 'notes'])
  })

  it('drops characters that cannot be part of a tag and caps the count', () => {
    expect(parseTags('a!b, c$d')).toEqual(['ab', 'cd'])
    expect(parseTags(Array.from({ length: 50 }, (_, i) => `t${i}`).join(','))).toHaveLength(MAX_TAGS)
    expect(parseTags(undefined)).toEqual([])
  })
})

describe('clock', () => {
  it('formats m:ss and h:mm:ss', () => {
    expect(formatClock(0)).toBe('0:00')
    expect(formatClock(754)).toBe('12:34')
    expect(formatClock(3723)).toBe('1:02:03')
    expect(formatClock(-5)).toBe('0:00')
    expect(formatClock(Number.NaN)).toBe('0:00')
  })

  it('parses what people type', () => {
    expect(parseClock('12:34')).toBe(754)
    expect(parseClock('1:02:03')).toBe(3723)
    expect(parseClock('754')).toBe(754)
    expect(parseClock('12m34s')).toBe(754)
    expect(parseClock(' 90s ')).toBe(90)
    expect(parseClock('0:00')).toBe(0)
  })

  it('rejects what is not a time', () => {
    for (const bad of ['', 'abc', '12:75', '1:2:3:4', '-3', '12:3x', ':30']) expect(parseClock(bad), bad).toBeNull()
  })
})

describe('anchor validation', () => {
  it('accepts a finite, non-negative number within the ceiling', () => {
    expect(validAnchorSeconds(0)).toBe(true)
    expect(validAnchorSeconds(MAX_ANCHOR_SECONDS)).toBe(true)
    expect(validAnchorSeconds(MAX_ANCHOR_SECONDS + 1)).toBe(false)
    expect(validAnchorSeconds(-1)).toBe(false)
    expect(validAnchorSeconds(Number.NaN)).toBe(false)
    expect(validAnchorSeconds(Number.POSITIVE_INFINITY)).toBe(false)
    expect(validAnchorSeconds('90')).toBe(false)
  })
})

describe('buildShareBody', () => {
  const base = { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=x', title: '  A   video\n' }

  it('builds the wire body Scout documents', () => {
    const built = buildShareBody({ ...base, note: ' why ', tags: '#a, b', capturedAt: new Date('2026-02-01T10:00:00Z'), anchorSeconds: 754.9, anchorLabel: ' the point ' })
    expect(built).toEqual({
      ok: true,
      warnings: [],
      body: {
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        note: 'why',
        title: 'A video',
        tags: ['a', 'b'],
        capturedAt: '2026-02-01T10:00:00.000Z',
        anchor: { kind: 'time', seconds: 754, label: 'the point' },
      },
    })
  })

  it('omits empty optional fields', () => {
    const built = buildShareBody({ url: 'https://example.com/a', note: '   ', tags: '' })
    expect(built).toEqual({ ok: true, warnings: [], body: { url: 'https://example.com/a' } })
  })

  it('caps the note and warns', () => {
    const built = buildShareBody({ url: 'https://example.com/a', note: 'x'.repeat(MAX_NOTE_CHARS + 50) })
    expect(built.ok && built.body.note).toHaveLength(MAX_NOTE_CHARS)
    expect(built.ok && built.warnings[0]).toMatch(/cut/)
  })

  it('drops an invalid anchor with a warning instead of failing the save', () => {
    for (const seconds of [-1, Number.NaN, MAX_ANCHOR_SECONDS + 1, Number.POSITIVE_INFINITY]) {
      const built = buildShareBody({ url: 'https://example.com/a', note: 'keep me', anchorSeconds: seconds })
      expect(built.ok && built.body.anchor).toBeUndefined()
      expect(built.ok && built.body.note).toBe('keep me')
      expect(built.ok && built.warnings).toHaveLength(1)
    }
  })

  it('refuses pages Scout cannot take', () => {
    expect(buildShareBody({ url: 'chrome://extensions' })).toMatchObject({ ok: false })
    expect(buildShareBody({ url: 'file:///a.pdf' })).toMatchObject({ ok: false })
  })

  it('ignores an invalid capturedAt', () => {
    const built = buildShareBody({ url: 'https://example.com/a', capturedAt: new Date('nope') })
    expect(built.ok && built.body.capturedAt).toBeUndefined()
  })
})

describe('boundContent', () => {
  it('keeps a transcript that fits and drops unusable content', () => {
    const { content } = boundContent({ kind: 'transcript', title: 'T', language: 'en', automatic: true, durationSeconds: 120.7, segments: [{ startMs: 0, text: 'hi' }] })
    expect(content).toEqual({ kind: 'transcript', title: 'T', durationSeconds: 120, language: 'en', automatic: true, segments: [{ startMs: 0, text: 'hi' }] })
    expect(boundContent({ kind: 'transcript', segments: [] }).content).toBeNull()
    expect(boundContent({ kind: 'article', markdown: '   ' }).content).toBeNull()
    expect(boundContent(null).content).toBeNull()
    expect(boundContent({ kind: 'bogus' } as never).content).toBeNull()
  })

  it('truncates a huge transcript to stay under the request limit', () => {
    const segments = Array.from({ length: 60_000 }, (_, i) => ({ startMs: i * 1000, text: `segment number ${i} with some words in it` }))
    const { content, truncated } = boundContent({ kind: 'transcript', segments })
    expect(truncated).toBe(true)
    const size = Buffer.byteLength(JSON.stringify({ url: 'https://example.com', content }))
    expect(size).toBeLessThan(MAX_BODY_BYTES)
    expect(content && content.kind === 'transcript' && content.segments?.length).toBeGreaterThan(1000)
  })

  it('counts bytes, not characters, for non-Latin text', () => {
    const segments = Array.from({ length: 40_000 }, (_, i) => ({ startMs: i, text: '日本語のテキストがここに入ります'.repeat(2) }))
    const { content } = boundContent({ kind: 'transcript', segments })
    expect(Buffer.byteLength(JSON.stringify({ content }))).toBeLessThan(MAX_BODY_BYTES)
  })

  it('caps article markdown', () => {
    const { content, truncated } = boundContent({ kind: 'article', title: 't', markdown: 'a'.repeat(500_000) })
    expect(truncated).toBe(true)
    expect(content && content.kind === 'article' && content.markdown?.length).toBe(400_000)
  })

  it('removes content for the fallback body', () => {
    const built = buildShareBody({ url: 'https://example.com/a', content: { kind: 'article', markdown: 'text' } })
    expect(built.ok && built.body.content).toBeDefined()
    expect(built.ok && 'content' in withoutContent(built.body)).toBe(false)
  })
})
