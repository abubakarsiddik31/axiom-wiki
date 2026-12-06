import type { AxiomConfig } from '../config/index.js'
import type { ServeOptions } from './index.js'

/**
 * Loosely typed `serve` flags. The CLI passes the raw option strings from
 * commander; embedders (the desktop shell) pass numbers. Both go through
 * `buildServeOptions`, so there is one place that turns flags into `ServeOptions`.
 */
export interface ServeFlags {
  port?: string | number
  host?: string
  open?: boolean
  allowWrite?: boolean
  maintainInterval?: string | number
  scout?: boolean
  scoutPort?: string | number
}

function toPort(value: string | number | undefined, label: string): number | undefined {
  if (value === undefined || value === '') return undefined
  const n = typeof value === 'number' ? value : Number(value)
  // 0 is valid: the OS picks a free port.
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new Error(`${label} must be an integer between 0 and 65535 (got "${value}").`)
  }
  return n
}

function toNonNegativeNumber(value: string | number | undefined, label: string): number | undefined {
  if (value === undefined || value === '') return undefined
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`${label} must be a non-negative number (got "${value}").`)
  }
  return n
}

/** Turns `serve` flags into `ServeOptions`. Throws a readable error on bad input. */
export function buildServeOptions(
  config: AxiomConfig,
  flags: ServeFlags = {},
  extra: Partial<ServeOptions> = {},
): ServeOptions {
  return {
    config,
    port: toPort(flags.port, '--port'),
    host: flags.host,
    open: flags.open,
    allowWrite: flags.allowWrite,
    maintainIntervalMinutes: toNonNegativeNumber(flags.maintainInterval, '--maintain-interval'),
    scout: flags.scout,
    scoutPort: toPort(flags.scoutPort, '--scout-port'),
    ...extra,
  }
}
