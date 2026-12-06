/**
 * Recent saves and their live status: the reducer, the badge, and the poll
 * schedule. Pure, so the service worker only has to wire it to storage and timers.
 */
import type { ItemStatus, ItemView, QueueResult } from './client.js'

/** `missing` means the listener no longer knows the id (queue cleared or a different wiki). */
export type TrackedStatus = ItemStatus | 'missing'

export interface TrackedItem {
  id: string
  /** The link that was saved. */
  url: string
  title: string
  savedAt: string
  status: TrackedStatus
  phase?: string
  message?: string
  webUrl?: string
  /** Set once the popup has shown the final state, so the badge can clear. */
  seen: boolean
}

export const MAX_TRACKED = 20

export const TERMINAL: readonly TrackedStatus[] = ['done', 'failed', 'skipped', 'missing']

export function isTerminal(status: TrackedStatus): boolean {
  return TERMINAL.includes(status)
}

export function inFlight(items: readonly TrackedItem[]): TrackedItem[] {
  return items.filter((item) => !isTerminal(item.status))
}

function fromView(view: ItemView): Pick<TrackedItem, 'status' | 'phase' | 'message' | 'webUrl'> {
  const terminal = isTerminal(view.status)
  const message = view.status === 'failed' ? (view.lastError ?? view.message) : view.message
  return {
    status: view.status,
    ...(!terminal && view.phase ? { phase: view.phase } : {}),
    ...(message ? { message } : {}),
    ...(view.webUrl ? { webUrl: view.webUrl } : {}),
  }
}

/**
 * Records the items a share returned. A duplicate of something already tracked
 * keeps its place but moves to the front and resets `seen`, so the new save
 * shows up again.
 */
export function trackShare(
  items: readonly TrackedItem[],
  views: readonly ItemView[],
  context: { url: string; title: string; now: Date },
): TrackedItem[] {
  let next = [...items]
  for (const view of views) {
    const previous = next.find((item) => item.id === view.id)
    next = next.filter((item) => item.id !== view.id)
    next.unshift({
      id: view.id,
      url: view.url ?? previous?.url ?? context.url,
      title: view.title ?? (context.title || previous?.title || view.url || context.url),
      savedAt: context.now.toISOString(),
      seen: false,
      ...fromView(view),
    })
  }
  return next.slice(0, MAX_TRACKED)
}

/** Applies a `/queue?ids=` reply. Items the listener does not know become `missing`. */
export function applyQueue(items: readonly TrackedItem[], queue: QueueResult): TrackedItem[] {
  const byId = new Map(queue.items.map((view) => [view.id, view]))
  const missing = new Set(queue.missing)
  return items.map((item) => {
    if (isTerminal(item.status) && item.status !== 'failed') return item
    const view = byId.get(item.id)
    if (view) {
      const { phase: _phase, message: _message, ...rest } = item
      const updated: TrackedItem = { ...rest, ...fromView(view) }
      // A state change after the person saw the old one deserves attention again.
      updated.seen = item.seen && item.status === updated.status
      return updated
    }
    if (missing.has(item.id) && !isTerminal(item.status)) {
      const { phase: _phase, ...rest } = item
      return { ...rest, status: 'missing', message: 'Axiom no longer has this item.', seen: false }
    }
    return item
  })
}

/** Folds in one fresh view, for example the item a retry returns. */
export function applyView(items: readonly TrackedItem[], view: ItemView): TrackedItem[] {
  return applyQueue(items, { items: [view], missing: [] })
}

export function markSeen(items: readonly TrackedItem[]): TrackedItem[] {
  return items.map((item) => (isTerminal(item.status) && !item.seen ? { ...item, seen: true } : item))
}

export type BadgeKind = 'none' | 'working' | 'done' | 'attention'

export interface Badge {
  text: string
  kind: BadgeKind
  /** Accessible description for the toolbar button. */
  title: string
}

/**
 * Toolbar badge: the count while anything is in flight, then a check or "!"
 * for results nobody has looked at yet. Failures win over successes.
 */
export function badgeFor(items: readonly TrackedItem[], lastError?: string | null): Badge {
  const working = inFlight(items).length
  if (working > 0) {
    return { text: String(Math.min(working, 99)), kind: 'working', title: `Axiom: ${working} ${working === 1 ? 'save' : 'saves'} in progress` }
  }
  const unseen = items.filter((item) => isTerminal(item.status) && !item.seen)
  const failed = unseen.filter((item) => item.status === 'failed' || item.status === 'missing' || item.status === 'skipped')
  if (failed.length > 0) {
    return { text: '!', kind: 'attention', title: `Axiom: ${failed.length} ${failed.length === 1 ? 'save needs' : 'saves need'} attention` }
  }
  if (lastError) return { text: '!', kind: 'attention', title: `Axiom: ${lastError}` }
  if (unseen.length > 0) {
    return { text: '✓', kind: 'done', title: `Axiom: ${unseen.length} ${unseen.length === 1 ? 'save is' : 'saves are'} ready` }
  }
  return { text: '', kind: 'none', title: 'Save this page to Axiom' }
}

/** Polling cadence. */
export const POLL_BASE_MS = 2000
export const POLL_MAX_MS = 30_000

/**
 * Milliseconds until the next poll, or null when nothing needs polling.
 * Steady 2 s while the listener answers; exponential backoff (up to 30 s) while
 * it does not, so a stopped listener is not hammered.
 */
export function nextPollDelay(options: { inFlight: number; consecutiveFailures: number }): number | null {
  if (options.inFlight <= 0) return null
  if (options.consecutiveFailures <= 0) return POLL_BASE_MS
  return Math.min(POLL_BASE_MS * 2 ** options.consecutiveFailures, POLL_MAX_MS)
}

export interface PollerDeps {
  /** Runs one poll. Resolves with how many items are still in flight; throws when the listener is down. */
  tick: () => Promise<number>
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  onDelay?: (ms: number | null) => void
}

/**
 * A self-rescheduling poll loop. `kick()` starts it (idempotent). It stops by
 * itself when nothing is in flight, and backs off while ticks throw.
 */
export function createPoller(deps: PollerDeps) {
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  let handle: unknown = null
  let running = false
  let failures = 0

  const schedule = (inFlightCount: number) => {
    const delay = nextPollDelay({ inFlight: inFlightCount, consecutiveFailures: failures })
    deps.onDelay?.(delay)
    handle = delay === null ? null : setTimer(run, delay)
  }

  async function run(): Promise<void> {
    handle = null
    if (running) return
    running = true
    let remaining = 1
    try {
      remaining = await deps.tick()
      failures = 0
    } catch {
      failures += 1
    } finally {
      running = false
    }
    schedule(remaining)
  }

  return {
    /**
     * Starts polling. If a poll is already scheduled it is left alone, unless
     * `now` is set, which polls immediately (after a new save or a manual check).
     */
    kick(now = false): void {
      if (running) return
      if (handle !== null) {
        if (!now) return
        clearTimer(handle)
        handle = null
      }
      void run()
    },
    stop(): void {
      if (handle !== null) clearTimer(handle)
      handle = null
    },
    get failures(): number {
      return failures
    },
  }
}
