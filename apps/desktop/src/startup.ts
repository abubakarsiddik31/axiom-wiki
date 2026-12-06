import fs from 'node:fs'

import type { AxiomConfig } from 'axiom-wiki/config'

export interface DesktopArgs {
  /** Boot, verify the app answers, exit 0 (non-zero on failure). */
  smoke: boolean
  /** Directory to look for `axiom/config.json` from, instead of the cwd. */
  projectDir?: string
}

/**
 * Parses the flags the shell understands. Unknown arguments (Electron's own,
 * the app path) are ignored. Accepts `--project <dir>` and `--project=<dir>`.
 */
export function parseArgs(argv: readonly string[]): DesktopArgs {
  const args: DesktopArgs = { smoke: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--smoke') args.smoke = true
    else if (arg === '--project') {
      const next = argv[i + 1]
      if (next && !next.startsWith('--')) {
        args.projectDir = next
        i += 1
      }
    } else if (arg.startsWith('--project=')) {
      const value = arg.slice('--project='.length)
      if (value) args.projectDir = value
    }
  }
  return args
}

export type StartupState =
  | { kind: 'ready'; config: AxiomConfig }
  | { kind: 'needs-setup'; reason: string }

export interface StartupDeps {
  getConfig: () => AxiomConfig | null
  /** Why a local config exists but cannot be used, if it does. */
  getLocalConfigError: () => string | null
  dirExists?: (dir: string) => boolean
}

function isDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory()
  } catch {
    return false
  }
}

/**
 * Decides whether the shell can start the server or must show the setup page.
 * The wiki location itself always comes from `src/config` (a local
 * `axiom/config.json` found from the project directory, else the global
 * `conf` store); the shell never invents one.
 */
export function resolveStartup(deps: StartupDeps): StartupState {
  const dirExists = deps.dirExists ?? isDirectory
  const config = deps.getConfig()
  if (!config) {
    const broken = deps.getLocalConfigError()
    return {
      kind: 'needs-setup',
      reason: broken ?? 'No Axiom Wiki configuration was found.',
    }
  }
  if (!dirExists(config.wikiDir)) {
    return {
      kind: 'needs-setup',
      reason: `The configured wiki directory does not exist: ${config.wikiDir}`,
    }
  }
  return { kind: 'ready', config }
}
