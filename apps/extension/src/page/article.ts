/**
 * Injected on demand (never declared as a static content script) when the
 * person has turned on "send page text". It runs in the extension's isolated
 * world, so the page's own scripts cannot call or alter it, and it only
 * registers a function; the service worker calls it and reads the result.
 */
import { Readability, isProbablyReaderable } from '@mozilla/readability'
import { domToMarkdown } from '../lib/markdown.js'

export interface ArticleSnapshot {
  title: string
  markdown: string
}

function extractArticle(): ArticleSnapshot | null {
  try {
    if (!isProbablyReaderable(document)) return null
    // Readability edits the tree it is given, so it gets a copy.
    const article = new Readability(document.cloneNode(true) as Document).parse()
    if (!article?.content) return null
    const parsed = new DOMParser().parseFromString(article.content, 'text/html')
    const markdown = domToMarkdown(parsed.body)
    return markdown ? { title: article.title ?? '', markdown } : null
  } catch {
    return null
  }
}

;(globalThis as unknown as { __axiomExtractArticle?: () => ArticleSnapshot | null }).__axiomExtractArticle = extractArticle
