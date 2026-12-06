import { describe, it, expect } from 'vitest'

import { capSegments, captionUrl, extractCaptionTracks, parseJson3, parseTranscript, parseVtt, pickCaptionTrack, type CaptionTrack } from '../../apps/extension/src/lib/transcript.js'

const json3 = JSON.stringify({
  wireMagic: 'pb3',
  events: [
    { tStartMs: 0, dDurationMs: 1000 },
    { tStartMs: 1000, dDurationMs: 2000, segs: [{ utf8: 'Hello' }, { utf8: ' world', tOffsetMs: 400 }] },
    { tStartMs: 3000, dDurationMs: 500, segs: [{ utf8: '\n' }] },
    { tStartMs: 4500.9, segs: [{ utf8: "it's  a\ntest" }] },
    { segs: [{ utf8: 'no start' }] },
    null,
  ],
})

describe('parseJson3', () => {
  it('turns events into segments, skipping window events, blanks, and malformed entries', () => {
    expect(parseJson3(json3)).toEqual([
      { startMs: 1000, text: 'Hello world' },
      { startMs: 4500, text: "it's a test" },
    ])
  })

  it('accepts an already-parsed object', () => {
    expect(parseJson3({ events: [{ tStartMs: 5, segs: [{ utf8: 'x' }] }] })).toEqual([{ startMs: 5, text: 'x' }])
  })

  it('returns [] for garbage', () => {
    for (const bad of ['', 'not json', '{}', '{"events":3}', 'null', '[]']) expect(parseJson3(bad), bad).toEqual([])
  })
})

const vtt = `WEBVTT
Kind: captions
Language: en

NOTE this is a comment
spanning lines

STYLE
::cue { color: red }

1
00:00:01.000 --> 00:00:03.000 align:start position:0%
Hello <c.colorE5E5E5>wor</c><00:00:02.000><c>ld</c>

00:00:03.000 --> 00:00:05.500
Hello world
&amp; friends &lt;3 &#39;quoted&#39;

00:01:02,250 --> 00:01:04.000
minutes only

01:00:00.000 --> 01:00:02.000
an hour in

bad cue --> nonsense
text
`

describe('parseVtt', () => {
  it('parses cues, strips tags, decodes entities, and collapses repeated roll-up lines', () => {
    expect(parseVtt(vtt)).toEqual([
      { startMs: 1000, text: 'Hello world' },
      { startMs: 3000, text: "& friends <3 'quoted'" },
      { startMs: 62_250, text: 'minutes only' },
      { startMs: 3_600_000, text: 'an hour in' },
    ])
  })

  it('handles CRLF and an empty file', () => {
    expect(parseVtt('WEBVTT\r\n\r\n00:00:01.000 --> 00:00:02.000\r\nhi\r\n')).toEqual([{ startMs: 1000, text: 'hi' }])
    expect(parseVtt('')).toEqual([])
  })

  it('dispatches by format', () => {
    expect(parseTranscript(json3, 'json3')).toHaveLength(2)
    expect(parseTranscript(vtt, 'vtt')).toHaveLength(4)
  })
})

const tracks: CaptionTrack[] = [
  { baseUrl: 'https://www.youtube.com/api/timedtext?v=a&lang=en&kind=asr', languageCode: 'en', kind: 'asr' },
  { baseUrl: 'https://www.youtube.com/api/timedtext?v=a&lang=de', languageCode: 'de' },
  { baseUrl: 'https://www.youtube.com/api/timedtext?v=a&lang=pt-BR', languageCode: 'pt-BR' },
  { baseUrl: 'https://www.youtube.com/api/timedtext?v=a&lang=en-GB', languageCode: 'en-GB' },
]

describe('pickCaptionTrack', () => {
  it('prefers the first language the person reads, and a manual track over ASR', () => {
    expect(pickCaptionTrack(tracks, ['de', 'en'])?.languageCode).toBe('de')
    expect(pickCaptionTrack(tracks, ['en-US'])?.languageCode).toBe('en-GB')
  })

  it('uses ASR in the preferred language when no manual one exists', () => {
    expect(
      pickCaptionTrack(
        tracks.filter((t) => t.languageCode !== 'en-GB'),
        ['en'],
      ),
    ).toMatchObject({ languageCode: 'en', kind: 'asr' })
  })

  it('matches by primary subtag', () => {
    expect(pickCaptionTrack(tracks, ['pt'])?.languageCode).toBe('pt-BR')
  })

  it('falls back to a manual track, then to anything', () => {
    expect(pickCaptionTrack(tracks, ['ja'])?.languageCode).toBe('de')
    expect(pickCaptionTrack([tracks[0] as CaptionTrack], ['ja'])?.languageCode).toBe('en')
    expect(pickCaptionTrack([], ['en'])).toBeNull()
  })
})

describe('extractCaptionTracks', () => {
  const response = {
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: [
          { baseUrl: 'https://www.youtube.com/api/timedtext?v=a&lang=en', languageCode: 'en', kind: 'asr', name: { simpleText: 'English (auto-generated)' } },
          { baseUrl: 'https://evil.example/api/timedtext?v=a', languageCode: 'en' },
          { baseUrl: 'https://www.youtube.com/watch?v=a', languageCode: 'en' },
          { baseUrl: 'https://www.youtube.com/api/timedtext?v=a', languageCode: '<script>' },
          { baseUrl: 'https://www.youtube.com/api/timedtext?v=a&lang=fr', languageCode: 'fr', name: { runs: [{ text: 'Français' }] } },
          null,
          'x',
        ],
      },
    },
  }

  it("keeps only valid tracks on YouTube's own timedtext endpoint", () => {
    expect(extractCaptionTracks(response)).toEqual([
      { baseUrl: 'https://www.youtube.com/api/timedtext?v=a&lang=en', languageCode: 'en', kind: 'asr', name: 'English (auto-generated)' },
      { baseUrl: 'https://www.youtube.com/api/timedtext?v=a&lang=fr', languageCode: 'fr', name: 'Français' },
    ])
  })

  it('returns [] for anything unexpected', () => {
    for (const bad of [null, undefined, {}, { captions: {} }, 'x', 3]) expect(extractCaptionTracks(bad)).toEqual([])
  })
})

describe('captionUrl', () => {
  it('sets the format and refuses a foreign address', () => {
    const url = captionUrl({ baseUrl: 'https://www.youtube.com/api/timedtext?v=a&fmt=srv3&lang=en', languageCode: 'en' }, 'json3')
    expect(new URL(url as string).searchParams.get('fmt')).toBe('json3')
    expect(captionUrl({ baseUrl: 'https://evil.example/api/timedtext', languageCode: 'en' }, 'vtt')).toBeNull()
  })
})

describe('capSegments', () => {
  it('keeps everything that fits', () => {
    const segments = [
      { startMs: 0, text: 'a' },
      { startMs: 1, text: 'b' },
    ]
    expect(capSegments(segments, 10_000)).toEqual({ segments, truncated: false })
  })

  it('stops at the byte budget and says so', () => {
    const segments = Array.from({ length: 1000 }, (_, i) => ({ startMs: i, text: 'word '.repeat(20) }))
    const capped = capSegments(segments, 5000)
    expect(capped.truncated).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(capped.segments))).toBeLessThanOrEqual(5000)
    expect(capped.segments.length).toBeGreaterThan(0)
  })
})
