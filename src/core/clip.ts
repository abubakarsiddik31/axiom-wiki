import dns from 'dns/promises'
import fs from 'fs'
import net from 'net'
import path from 'path'
import { JSDOM } from 'jsdom'
import { Readability } from '@mozilla/readability'
import { NodeHtmlMarkdown } from 'node-html-markdown'
import slugify from 'slugify'
import matter from 'gray-matter'
import { fetchYouTubeTranscript, parseYouTubeUrl, transcriptToMarkdown } from './youtube.js'

export interface ClipResult {
  filepath: string
  filename: string
  title: string
  type: 'article' | 'pdf' | 'image' | 'video'
  sizeBytes: number
  /** True when an identical source was already in raw/ and nothing was downloaded. */
  reused?: boolean
}

export interface ClipOptions {
  /** Preferred subtitle language for YouTube transcripts (default: en). */
  lang?: string
  /** Progress callback (transcript download, one-time yt-dlp install, retry waits). */
  onStatus?: (message: string) => void
  /**
   * Refuse hosts that resolve to loopback, private, or link-local addresses
   * (also re-checked on every redirect). Set for URLs that arrive over the
   * network (web UI, Scout, bulk import); the CLI clips whatever the user types.
   */
  restrictNetwork?: boolean
}

/** Largest response a clip will read into memory. */
export const MAX_CLIP_BYTES = 25 * 1024 * 1024
const MAX_REDIRECTS = 5

function isPrivateIPv4(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number) as [number, number]
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19))
  )
}

export function isPrivateAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, '').toLowerCase()
  if (net.isIPv4(ip)) return isPrivateIPv4(ip)
  if (net.isIPv6(ip)) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip)
    if (mapped) return isPrivateIPv4(mapped[1]!)
    return ip === '::' || ip === '::1' || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip)
  }
  return false
}

async function assertPublicHost(url: URL): Promise<void> {
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (host.toLowerCase() === 'localhost' || host.toLowerCase().endsWith('.localhost')) {
    throw new Error(`Refusing to fetch a local address: ${url.hostname}`)
  }
  const addresses = net.isIP(host)
    ? [host]
    : (await dns.lookup(host, { all: true })).map((entry) => entry.address)
  if (addresses.some(isPrivateAddress)) {
    throw new Error(`Refusing to fetch a private-network address: ${url.hostname}`)
  }
}

/** fetch() that follows redirects itself so every hop can be validated. */
async function guardedFetch(
  url: string,
  init: RequestInit,
  restrictNetwork: boolean,
): Promise<Response> {
  let current = url
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const parsed = new URL(current)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Unsupported URL scheme: ${parsed.protocol}`)
    }
    if (restrictNetwork) await assertPublicHost(parsed)
    const res = await fetch(current, { ...init, redirect: 'manual' })
    const location = res.headers.get('location')
    if (res.status >= 300 && res.status < 400 && location) {
      current = new URL(location, current).toString()
      continue
    }
    return res
  }
  throw new Error(`Too many redirects: ${url}`)
}

/** Reads a response body, failing instead of buffering past `limit` bytes. */
async function readCapped(res: Response, limit = MAX_CLIP_BYTES): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > limit) {
    throw new Error(`Response too large (${declared} bytes; limit ${limit}).`)
  }
  if (!res.body) return Buffer.alloc(0)
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength
    if (size > limit) throw new Error(`Response too large (limit ${limit} bytes).`)
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])
const PDF_MIME = 'application/pdf'
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

function today(): string {
  return new Date().toISOString().slice(0, 10)
}

export function makeFilename(title: string, date: string, ext: string): string {
  const slug = slugify(title, { lower: true, strict: true }).slice(0, 70)
  return `${slug}-${date}${ext}`
}

export function uniqueFilepath(dir: string, filename: string): string {
  const ext = path.extname(filename)
  const base = path.basename(filename, ext)
  let candidate = path.join(dir, filename)
  let counter = 2
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${base}-${counter}${ext}`)
    counter++
  }
  return candidate
}

function getUrlExt(url: string): string {
  try {
    const pathname = new URL(url).pathname
    return path.extname(pathname).toLowerCase()
  } catch {
    return ''
  }
}

async function checkRobots(url: string, restrictNetwork: boolean): Promise<void> {
  const { origin, pathname } = new URL(url)
  try {
    const res = await guardedFetch(
      `${origin}/robots.txt`,
      { headers: { 'User-Agent': 'axiom-wiki/1.0' }, signal: AbortSignal.timeout(5000) },
      restrictNetwork,
    )
    if (!res.ok) return

    const text = (await readCapped(res, 512 * 1024)).toString('utf-8')
    const lines = text.split('\n').map((l) => l.trim())
    let applicable = false

    for (const line of lines) {
      if (line.toLowerCase().startsWith('user-agent:')) {
        const agent = line.split(':')[1]?.trim() ?? ''
        applicable = agent === '*' || agent.toLowerCase().includes('axiom')
      }
      if (applicable && line.toLowerCase().startsWith('disallow:')) {
        const disallowed = line.split(':')[1]?.trim() ?? ''
        if (disallowed && pathname.startsWith(disallowed)) {
          throw new Error(`Blocked by robots.txt: ${url}`)
        }
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Blocked by robots.txt')) throw err
    // Ignore robots.txt fetch failures — proceed with clip
  }
}

/** Finds an existing transcript for this video so repeat clips cost nothing. */
export function findExistingTranscript(
  rawDir: string,
  videoId: string,
): { filepath: string; title: string; sizeBytes: number } | null {
  if (!fs.existsSync(rawDir)) return null

  for (const entry of fs.readdirSync(rawDir)) {
    if (!entry.endsWith('.md')) continue
    const filepath = path.join(rawDir, entry)
    try {
      if (!fs.statSync(filepath).isFile()) continue
      const raw = fs.readFileSync(filepath, 'utf-8')
      if (!raw.startsWith('---')) continue
      if (!new RegExp(`^video_id:\\s*${videoId}\\s*$`, 'm').test(raw.slice(0, 2000))) continue
      const { data } = matter(raw)
      return {
        filepath,
        title: String(data['title'] ?? entry),
        sizeBytes: Buffer.byteLength(raw, 'utf-8'),
      }
    } catch {
      // unreadable file — keep looking
    }
  }
  return null
}

async function clipYouTube(
  url: string,
  rawDir: string,
  options: ClipOptions,
): Promise<ClipResult> {
  const ref = parseYouTubeUrl(url)
  if (!ref) throw new Error(`Not a YouTube URL: ${url}`)

  const existing = findExistingTranscript(rawDir, ref.id)
  if (existing) {
    options.onStatus?.(`Transcript already in raw/ — reusing ${path.basename(existing.filepath)}`)
    return {
      filepath: existing.filepath,
      filename: path.basename(existing.filepath),
      title: existing.title,
      type: 'video',
      sizeBytes: existing.sizeBytes,
      reused: true,
    }
  }

  const transcript = await fetchYouTubeTranscript(url, {
    lang: options.lang,
    onStatus: options.onStatus,
  })
  const content = transcriptToMarkdown(transcript)

  const date = today()
  const filename = makeFilename(transcript.title, date, '.md')
  const filepath = uniqueFilepath(rawDir, filename)
  fs.mkdirSync(rawDir, { recursive: true })
  fs.writeFileSync(filepath, content, 'utf-8')

  return {
    filepath,
    filename: path.basename(filepath),
    title: transcript.title,
    type: 'video',
    sizeBytes: Buffer.byteLength(content, 'utf-8'),
  }
}

export async function clipUrl(url: string, rawDir: string, options: ClipOptions = {}): Promise<ClipResult> {
  // YouTube is handled before robots/HTML: the payload is a transcript, not a page.
  if (parseYouTubeUrl(url)) {
    return clipYouTube(url, rawDir, options)
  }

  const restrictNetwork = Boolean(options.restrictNetwork)
  await checkRobots(url, restrictNetwork)

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 10000)

  let res: Response
  try {
    res = await guardedFetch(
      url,
      {
        headers: { 'User-Agent': 'axiom-wiki/1.0 (personal knowledge base)' },
        signal: controller.signal,
      },
      restrictNetwork,
    )
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`Request timed out: ${url}`)
    }
    throw err
  } finally {
    clearTimeout(timeout)
  }

  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText}: ${url}`)
  }

  const contentType = res.headers.get('content-type') ?? ''
  const urlExt = getUrlExt(url)
  const date = today()

  // ── PDF ──────────────────────────────────────────────────────────────────
  if (contentType.includes(PDF_MIME) || urlExt === '.pdf') {
    const hostname = new URL(url).hostname
    const filename = makeFilename(hostname + '-document', date, '.pdf')
    const filepath = uniqueFilepath(rawDir, filename)
    fs.mkdirSync(rawDir, { recursive: true })

    const buffer = await readCapped(res)
    fs.writeFileSync(filepath, buffer)

    return { filepath, filename: path.basename(filepath), title: hostname, type: 'pdf', sizeBytes: buffer.length }
  }

  // ── Image ────────────────────────────────────────────────────────────────
  if ([...IMAGE_MIMES].some((m) => contentType.includes(m)) || IMAGE_EXTS.has(urlExt)) {
    const ext = urlExt || '.jpg'
    const hostname = new URL(url).hostname
    const filename = makeFilename(hostname + '-image', date, ext)
    const filepath = uniqueFilepath(rawDir, filename)
    fs.mkdirSync(rawDir, { recursive: true })

    const buffer = await readCapped(res)
    fs.writeFileSync(filepath, buffer)

    return { filepath, filename: path.basename(filepath), title: hostname, type: 'image', sizeBytes: buffer.length }
  }

  // ── HTML article ─────────────────────────────────────────────────────────
  const html = (await readCapped(res)).toString('utf-8')
  let markdown: string
  let articleTitle: string

  try {
    const dom = new JSDOM(html, { url })
    const reader = new Readability(dom.window.document)
    const article = reader.parse()

    if (!article) throw new Error('Readability returned null')

    articleTitle = article.title || new URL(url).hostname
    markdown = NodeHtmlMarkdown.translate(article.content ?? '')
  } catch {
    process.stderr.write(`[axiom clip] Readability failed — saving raw HTML\n`)
    articleTitle = new URL(url).hostname
    markdown = NodeHtmlMarkdown.translate(html)
  }

  const frontmatter = [
    '---',
    `source_url: ${url}`,
    `clipped_at: ${date}`,
    `title: "${articleTitle.replace(/"/g, '\\"')}"`,
    '---',
    '',
  ].join('\n')

  const content = frontmatter + markdown
  const filename = makeFilename(articleTitle, date, '.md')
  const filepath = uniqueFilepath(rawDir, filename)
  fs.mkdirSync(rawDir, { recursive: true })
  fs.writeFileSync(filepath, content, 'utf-8')

  return {
    filepath,
    filename: path.basename(filepath),
    title: articleTitle,
    type: 'article',
    sizeBytes: Buffer.byteLength(content, 'utf-8'),
  }
}
