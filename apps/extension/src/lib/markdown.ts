/**
 * A small DOM to Markdown converter for the article text the extension can
 * send. It reads the structure Readability returns (headings, paragraphs,
 * lists, links, code, quotes) and drops everything else. It works on any DOM
 * `Node`, so it runs in the page and under jsdom in tests.
 */

const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'IFRAME', 'OBJECT', 'EMBED', 'SVG', 'CANVAS', 'BUTTON', 'FORM', 'INPUT', 'SELECT', 'TEXTAREA', 'NAV', 'ASIDE'])
const TEXT_NODE = 3
const ELEMENT_NODE = 1

function inline(node: Node): string {
  if (node.nodeType === TEXT_NODE) return (node.textContent ?? '').replace(/\s+/g, ' ')
  if (node.nodeType !== ELEMENT_NODE) return ''
  const el = node as Element
  const tag = el.tagName.toUpperCase()
  if (SKIP.has(tag)) return ''
  const children = () => Array.from(el.childNodes).map(inline).join('')

  switch (tag) {
    case 'BR':
      return '  \n'
    case 'STRONG':
    case 'B': {
      const text = children().trim()
      return text ? `**${text}**` : ''
    }
    case 'EM':
    case 'I': {
      const text = children().trim()
      return text ? `*${text}*` : ''
    }
    case 'CODE': {
      const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim()
      return text ? `\`${text.replace(/`/g, "'")}\`` : ''
    }
    case 'A': {
      const text = children().trim()
      const href = el.getAttribute('href') ?? ''
      return text && /^https?:\/\//i.test(href) ? `[${text.replace(/[[\]]/g, '')}](${href.replace(/[()\s]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`)})` : text
    }
    case 'IMG': {
      const alt = (el.getAttribute('alt') ?? '').trim()
      return alt ? `[image: ${alt.replace(/[[\]]/g, '')}]` : ''
    }
    default:
      return children()
  }
}

function block(node: Node, out: string[], depth = 0, ordered: number | null = null): void {
  if (node.nodeType === TEXT_NODE) {
    const text = (node.textContent ?? '').replace(/\s+/g, ' ').trim()
    if (text) out.push(`${text}\n\n`)
    return
  }
  if (node.nodeType !== ELEMENT_NODE) return
  const el = node as Element
  const tag = el.tagName.toUpperCase()
  if (SKIP.has(tag)) return

  if (/^H[1-6]$/.test(tag)) {
    const text = inline(el).replace(/\s+/g, ' ').trim()
    if (text) out.push(`${'#'.repeat(Number(tag[1]))} ${text}\n\n`)
    return
  }

  switch (tag) {
    case 'P': {
      const text = inline(el).trim()
      if (text) out.push(`${text}\n\n`)
      return
    }
    case 'PRE': {
      const code = (el.textContent ?? '').replace(/\n+$/, '')
      if (code.trim()) out.push(`\`\`\`\n${code.replace(/```/g, "''' ")}\n\`\`\`\n\n`)
      return
    }
    case 'BLOCKQUOTE': {
      const inner: string[] = []
      for (const child of Array.from(el.childNodes)) block(child, inner, depth)
      const text = inner.join('').trim()
      if (text) out.push(`${text.split('\n').map((line) => (line ? `> ${line}` : '>')).join('\n')}\n\n`)
      return
    }
    case 'UL':
    case 'OL': {
      let index = 1
      for (const child of Array.from(el.childNodes)) {
        if (child.nodeType === ELEMENT_NODE && (child as Element).tagName.toUpperCase() === 'LI') {
          block(child, out, depth, tag === 'OL' ? index++ : null)
        }
      }
      if (depth === 0) out.push('\n')
      return
    }
    case 'LI': {
      const nested: Node[] = []
      const own: Node[] = []
      for (const child of Array.from(el.childNodes)) {
        const childTag = child.nodeType === ELEMENT_NODE ? (child as Element).tagName.toUpperCase() : ''
        ;(childTag === 'UL' || childTag === 'OL' ? nested : own).push(child)
      }
      const text = own.map(inline).join('').replace(/\s+/g, ' ').trim()
      const marker = ordered === null ? '-' : `${ordered}.`
      if (text) out.push(`${'  '.repeat(depth)}${marker} ${text}\n`)
      for (const child of nested) block(child, out, depth + 1)
      return
    }
    case 'HR':
      out.push('---\n\n')
      return
    case 'TABLE': {
      for (const row of Array.from(el.querySelectorAll('tr'))) {
        const cells = Array.from(row.querySelectorAll('th,td')).map((cell) => (cell.textContent ?? '').replace(/\s+/g, ' ').trim())
        if (cells.some(Boolean)) out.push(`${cells.join(' | ')}\n`)
      }
      out.push('\n')
      return
    }
    default: {
      const hasBlockChild = Array.from(el.children).some((child) => /^(P|DIV|H[1-6]|UL|OL|PRE|BLOCKQUOTE|TABLE|SECTION|ARTICLE|FIGURE|HR)$/i.test(child.tagName))
      if (hasBlockChild) {
        for (const child of Array.from(el.childNodes)) block(child, out, depth)
      } else {
        const text = inline(el).trim()
        if (text) out.push(`${text}\n\n`)
      }
    }
  }
}

/** Converts a DOM subtree to Markdown, bounded to `maxChars`. */
export function domToMarkdown(root: Node, maxChars = 400_000): string {
  const out: string[] = []
  for (const child of Array.from(root.childNodes)) block(child, out)
  return out
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, maxChars)
}
