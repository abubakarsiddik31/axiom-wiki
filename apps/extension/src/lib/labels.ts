/** Words for item states, shared by the popup and tests. */
import { safeHttpUrl } from './url.js'
import type { TrackedItem } from './status.js'

const PHASES: Record<string, string> = {
  fetching: 'Fetching the page',
  transcribing: 'Fetching the transcript',
  compiling: 'Writing wiki pages',
  indexing: 'Indexing',
  waiting: 'Waiting for another job',
}

export interface ItemLabel {
  /** One word for the status chip. */
  label: string
  /** The current step or the failure reason. */
  detail: string
  /** A safe http(s) link to the result, when there is one. */
  openUrl: string | null
  canRetry: boolean
  /** For styling: working states pulse. */
  tone: 'working' | 'done' | 'attention'
}

export function describeItem(item: TrackedItem): ItemLabel {
  const phase = item.phase ? (PHASES[item.phase] ?? '') : ''
  switch (item.status) {
    case 'queued':
      return { label: 'Saved', detail: item.message ?? (phase || 'Waiting for its turn'), openUrl: null, canRetry: false, tone: 'working' }
    case 'running':
      return { label: 'Processing', detail: item.message ?? (phase || 'Working on it'), openUrl: null, canRetry: false, tone: 'working' }
    case 'done':
      return { label: 'Ready', detail: '', openUrl: safeHttpUrl(item.webUrl), canRetry: false, tone: 'done' }
    case 'failed':
      return { label: 'Failed', detail: item.message ?? 'Axiom could not process this page.', openUrl: null, canRetry: true, tone: 'attention' }
    case 'skipped':
      return { label: 'Skipped', detail: item.message ?? 'Axiom skipped this item.', openUrl: null, canRetry: true, tone: 'attention' }
    case 'missing':
      return { label: 'Gone', detail: item.message ?? 'Axiom no longer has this item.', openUrl: null, canRetry: false, tone: 'attention' }
  }
}
