/**
 * Node.js version preflight. This module must stay dependency-free: the CLI
 * launcher imports it before any heavy module so an unsupported runtime gets a
 * readable message instead of a stack trace from a dependency.
 *
 * The floor is the strictest `engines.node` among the shipped runtime
 * dependencies (@mastra/core and its schema-compat need >=22.13.0). Keep it in
 * step with `engines.node` in package.json; a test enforces that.
 */

export const MIN_NODE_VERSION = '22.13.0'

type Triple = [number, number, number]

/** Parse `v22.13.1`, `22.13`, or `22` into [major, minor, patch]; null when unparseable. */
export function parseNodeVersion(input: string): Triple | null {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(input.trim())
  if (!match) return null
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)]
}

/** True when `current` is at least `minimum`. An unparseable `current` is treated as unsupported. */
export function isNodeVersionSupported(current: string, minimum: string = MIN_NODE_VERSION): boolean {
  const have = parseNodeVersion(current)
  const need = parseNodeVersion(minimum)
  if (!have || !need) return false
  for (let i = 0; i < 3; i++) {
    if (have[i] !== need[i]) return have[i] > need[i]
  }
  return true
}

/** Plain-English explanation for an unsupported runtime. */
export function unsupportedNodeMessage(current: string, minimum: string = MIN_NODE_VERSION): string {
  const have = current.replace(/^v/, '')
  return [
    `Axiom Wiki needs Node.js ${minimum} or newer, but you are running Node.js ${have}.`,
    '',
    'Install a current Node.js LTS release from https://nodejs.org (or with a version',
    'manager such as nvm, fnm, or Volta), then run axiom-wiki again.',
  ].join('\n')
}

/**
 * Returns true when the running Node.js is supported. Otherwise prints the
 * explanation to stderr and returns false so the caller can exit non-zero.
 */
export function checkNodeVersion(
  current: string = process.versions.node,
  write: (line: string) => void = (line) => console.error(line),
): boolean {
  if (isNodeVersionSupported(current)) return true
  write(unsupportedNodeMessage(current))
  return false
}
