import { describe, expect, it } from 'vitest'

import { renderMarkdown } from '../../src/core/markdown.js'

describe('renderMarkdown sanitization', () => {
  it('strips script tags, event handlers, and javascript: links', () => {
    const html = renderMarkdown(
      [
        '<script>alert(1)</script>',
        '<img src=x onerror="alert(2)">',
        '[click](javascript:alert(3))',
        '<a href="JaVaScRiPt:alert(4)">x</a>',
        '<iframe src="https://evil.example"></iframe>',
        '<svg onload=alert(5)></svg>',
      ].join('\n\n'),
    )
    expect(html).not.toMatch(/<script|onerror|onload|javascript:|<iframe|<svg/i)
  })

  it('keeps ordinary Markdown, wiki links, citations, and heading ids', () => {
    const html = renderMarkdown(
      '# Title\n\nSee [[concepts/graph-theory|Graphs]] and [site](https://example.com).\n\n' +
        '- [x] done\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nClaim ^[paper.pdf|grade: A]\n\n```ts\nconst a = 1\n```\n',
    )
    expect(html).toContain('<h1 id="title">Title</h1>')
    expect(html).toContain('href="/page/concepts/graph-theory"')
    expect(html).toContain('href="https://example.com"')
    expect(html).toContain('rel="noopener noreferrer"')
    expect(html).toContain('<table>')
    expect(html).toContain('type="checkbox"')
    expect(html).toContain('class="citation"')
    expect(html).toContain('class="cite-grade"')
    expect(html).toContain('language-ts')
  })
})
