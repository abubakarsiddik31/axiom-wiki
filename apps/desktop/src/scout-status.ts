import type { ScoutListenerState } from 'axiom-wiki/server'

/** The disabled "Scout: ..." line in the tray menu. */
export function formatScoutStatus(
  state: ScoutListenerState | null,
  pending: number | null,
): string {
  if (!state || state.state === 'starting') return 'Scout: starting…'
  if (state.state === 'unavailable') return 'Scout: listener unavailable'
  let host = state.url
  try {
    host = new URL(state.url).host
  } catch {
    /* keep the raw string */
  }
  const queue =
    pending == null ? '' : pending === 0 ? ' · queue empty' : ` · ${pending} queued`
  return `Scout: listening on ${host}${queue}`
}
