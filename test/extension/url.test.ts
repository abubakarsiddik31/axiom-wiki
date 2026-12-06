import { describe, it, expect } from 'vitest'

import { classifyUrl, cleanShareUrl, isLoopbackUrl, isPrivateHost, isYouTubeTimedTextUrl, parseTimeParam, parseYouTube, safeHttpUrl } from '../../apps/extension/src/lib/url.js'

describe('classifyUrl', () => {
  it('recognises every YouTube video shape', () => {
    const id = 'dQw4w9WgXcQ'
    for (const url of [
      `https://www.youtube.com/watch?v=${id}`,
      `https://youtube.com/watch?v=${id}&list=PL1&index=3`,
      `https://m.youtube.com/watch?v=${id}`,
      `https://music.youtube.com/watch?v=${id}`,
      `https://youtu.be/${id}?si=abc`,
      `https://www.youtube.com/live/${id}`,
      `https://www.youtube.com/embed/${id}`,
      `https://www.youtube-nocookie.com/embed/${id}`,
    ]) {
      expect(classifyUrl(url), url).toMatchObject({ kind: 'youtube', videoId: id, shorts: false })
    }
    expect(classifyUrl(`https://www.youtube.com/shorts/${id}`)).toMatchObject({ kind: 'youtube', videoId: id, shorts: true })
  })

  it('does not treat YouTube pages without a video as a video', () => {
    for (const url of ['https://www.youtube.com/', 'https://www.youtube.com/results?search_query=a', 'https://www.youtube.com/@someone', 'https://www.youtube.com/watch?v=short', 'https://www.youtube.com/playlist?list=PL1']) {
      expect(classifyUrl(url), url).toEqual({ kind: 'page' })
    }
  })

  it('rejects look-alike hosts', () => {
    expect(classifyUrl('https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ')).toEqual({ kind: 'page' })
    expect(classifyUrl('https://notyoutube.com/watch?v=dQw4w9WgXcQ')).toEqual({ kind: 'page' })
  })

  it('reads the start time from t, start, and the fragment', () => {
    expect(parseYouTube('https://youtu.be/dQw4w9WgXcQ?t=90')?.startSeconds).toBe(90)
    expect(parseYouTube('https://www.youtube.com/watch?v=dQw4w9WgXcQ&start=12')?.startSeconds).toBe(12)
    expect(parseYouTube('https://www.youtube.com/watch?v=dQw4w9WgXcQ#t=1m5s')?.startSeconds).toBe(65)
    expect(parseYouTube('https://www.youtube.com/watch?v=dQw4w9WgXcQ')?.startSeconds).toBeUndefined()
    expect(parseTimeParam('1h2m3s')).toBe(3723)
    expect(parseTimeParam('abc')).toBeUndefined()
  })

  it('marks non-web pages unsupported', () => {
    for (const url of ['chrome://extensions', 'file:///tmp/a.pdf', 'about:blank', 'chrome-extension://abc/popup.html', 'view-source:https://example.com', 'not a url', '', undefined, null]) {
      expect(classifyUrl(url as string).kind, String(url)).toBe('unsupported')
    }
    expect(classifyUrl('http://example.com/a.pdf')).toEqual({ kind: 'page' })
  })
})

describe('cleanShareUrl', () => {
  it('reduces YouTube links to the plain watch URL', () => {
    expect(cleanShareUrl('https://youtu.be/dQw4w9WgXcQ?si=abc&t=30')).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
    expect(cleanShareUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL1&index=2&pp=x')).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
    expect(cleanShareUrl('https://www.youtube.com/shorts/dQw4w9WgXcQ')).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
  })

  it('strips tracking parameters and the fragment from other pages, and keeps the rest', () => {
    expect(cleanShareUrl('https://example.com/post?id=7&utm_source=x&utm_medium=y&fbclid=z&gclid=q#comments')).toBe('https://example.com/post?id=7')
    expect(cleanShareUrl('https://example.com/docs/?page=2')).toBe('https://example.com/docs/?page=2')
  })

  it('drops credentials from the link', () => {
    expect(cleanShareUrl('https://user:pass@example.com/a')).toBe('https://example.com/a')
  })

  it('returns null for unsupported pages', () => {
    expect(cleanShareUrl('chrome://settings')).toBeNull()
    expect(cleanShareUrl('javascript:alert(1)')).toBeNull()
  })
})

describe('isPrivateHost', () => {
  it('flags local and private addresses', () => {
    for (const url of ['http://localhost:3000/', 'http://127.0.0.1/', 'http://10.1.2.3/', 'http://172.16.0.1/', 'http://172.31.255.1/', 'http://192.168.1.1/', 'http://169.254.1.1/', 'http://[::1]/', 'http://[fd00::1]/', 'http://router/', 'http://nas.local/', 'http://wiki.corp/', 'http://app.localhost/', 'http://100.64.0.1/']) {
      expect(isPrivateHost(url), url).toBe(true)
    }
  })

  it('does not flag public hosts', () => {
    for (const url of ['https://example.com/', 'https://172.32.0.1/', 'https://8.8.8.8/', 'https://docs.example.co.uk/a']) {
      expect(isPrivateHost(url), url).toBe(false)
    }
  })

  it('treats an unparseable address as private (the safe answer)', () => {
    expect(isPrivateHost('nonsense')).toBe(true)
  })
})

describe('other URL guards', () => {
  it('accepts only loopback for isLoopbackUrl', () => {
    expect(isLoopbackUrl('http://127.0.0.1:1719/share')).toBe(true)
    expect(isLoopbackUrl('http://localhost:1717')).toBe(true)
    expect(isLoopbackUrl('http://192.168.1.5:1719')).toBe(false)
    expect(isLoopbackUrl('http://127.0.0.1.evil.example')).toBe(false)
    expect(isLoopbackUrl('javascript:1')).toBe(false)
  })

  it('renders only http(s) links from the server', () => {
    expect(safeHttpUrl('http://localhost:1717/page/sources/a')).toBe('http://localhost:1717/page/sources/a')
    expect(safeHttpUrl('javascript:alert(1)')).toBeNull()
    expect(safeHttpUrl('data:text/html,<script>')).toBeNull()
    expect(safeHttpUrl(undefined)).toBeNull()
  })

  it('accepts only the YouTube timedtext endpoint for caption fetches', () => {
    expect(isYouTubeTimedTextUrl('https://www.youtube.com/api/timedtext?v=x&lang=en')).toBe(true)
    expect(isYouTubeTimedTextUrl('http://www.youtube.com/api/timedtext?v=x')).toBe(false)
    expect(isYouTubeTimedTextUrl('https://www.youtube.com.evil.example/api/timedtext')).toBe(false)
    expect(isYouTubeTimedTextUrl('https://www.youtube.com/watch?v=x')).toBe(false)
    expect(isYouTubeTimedTextUrl('https://evil.example/api/timedtext')).toBe(false)
  })
})
