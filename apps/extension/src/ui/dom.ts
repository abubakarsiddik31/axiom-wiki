/**
 * Tiny DOM helpers. Text always goes in through text nodes or `textContent`,
 * never by parsing a markup string, so a hostile page title, note, or server message
 * cannot become markup.
 */

type Attrs = Record<string, string | number | boolean | null | undefined>
type Child = Node | string | null | undefined | false

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue
    node.setAttribute(key, value === true ? '' : String(value))
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue
    node.append(typeof child === 'string' ? document.createTextNode(child) : child)
  }
  return node
}

export function clear(node: Element): void {
  node.replaceChildren()
}

/** The mark from the app icon, as inline SVG built from nodes (no markup strings). */
export function logo(size = 18): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 32 32')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(ns, 'path')
  path.setAttribute('d', 'M16 4l10 12-10 12L6 16z')
  path.setAttribute('fill', 'none')
  path.setAttribute('stroke', '#06b6d4')
  path.setAttribute('stroke-width', '2.4')
  path.setAttribute('stroke-linejoin', 'round')
  svg.append(path)
  return svg
}
