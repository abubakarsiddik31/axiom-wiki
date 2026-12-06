import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'

import { api } from '../api'
import { useAsync, useTitle } from '../hooks'
import { formatDay, formatDays, pluralize } from '../format'
import { Markdown } from '../components/Markdown'
import {
  Badge,
  EmptyState,
  ErrorPanel,
  LoadingPage,
  PageHeading,
  SectionLabel,
} from '../components/ui'
import { ArrowRightIcon, ArrowUpRightIcon } from '../components/Icons'
import type { RevisitItem, RevisitRating } from '../types'

const SNOOZE_CHOICES = [1, 3, 7, 14, 30] as const

const RATINGS: Array<{ rating: RevisitRating; label: string; key: string; hint: string }> = [
  { rating: 'again', label: 'Again', key: '1', hint: 'Forgot it' },
  { rating: 'good', label: 'Good', key: '2', hint: 'Remembered' },
  { rating: 'easy', label: 'Easy', key: '3', hint: 'Obvious' },
]

function dueLabel(item: RevisitItem): string {
  if (item.status === 'overdue') return `${pluralize(item.daysOverdue, 'day')} overdue`
  return 'due today'
}

function inDays(days: number): string {
  return days === 1 ? 'tomorrow' : `in ${days} days`
}

export function Revisit() {
  const { data, error, loading, reload } = useAsync((signal) => api.revisit(signal), [])
  const config = useAsync((signal) => api.config(signal), [])
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [reviewed, setReviewed] = useState(0)
  const [snoozeDays, setSnoozeDays] = useState<number>(1)
  useTitle('Revisit')

  const writeMode = config.data?.writeMode ?? false
  const current = data?.due[0] ?? null

  const run = useCallback(
    async (work: () => Promise<unknown>, done: string, counts = false) => {
      // Also wait while the queue refetches: until it lands, `current` is still
      // the card that was just handled and a quick second key would act on it again.
      if (busy || loading) return
      setBusy(true)
      setActionError(null)
      try {
        await work()
        setNotice(done)
        if (counts) setReviewed((value) => value + 1)
        reload()
      } catch (err) {
        setNotice(null)
        setActionError(err instanceof Error ? err.message : String(err))
      } finally {
        setBusy(false)
      }
    },
    [busy, loading, reload],
  )

  const rate = useCallback(
    (item: RevisitItem, rating: RevisitRating) => {
      const days = item.intervals?.[rating]
      return run(
        () => api.revisitRate(item.id, rating),
        `${item.title}: back ${days ? inDays(days) : 'later'}.`,
        true,
      )
    },
    [run],
  )

  const snooze = useCallback(
    (item: RevisitItem, days: number) =>
      run(() => api.revisitSnooze(item.id, days), `${item.title}: snoozed ${inDays(days)}.`),
    [run],
  )

  // 1, 2, 3 rate the card; S snoozes it. Ignored while typing or when writes are off.
  useEffect(() => {
    if (!current || !writeMode) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return
      const target = event.target as HTMLElement | null
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return
      const match = RATINGS.find((entry) => entry.key === event.key)
      if (match) {
        event.preventDefault()
        void rate(current, match.rating)
      } else if (event.key === 's' || event.key === 'S') {
        event.preventDefault()
        void snooze(current, snoozeDays)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [current, writeMode, rate, snooze, snoozeDays])

  if (loading && !data) return <LoadingPage rows={4} />
  if (error && !data) return <ErrorPanel message={error} onRetry={reload} />
  if (!data) return null

  const nextUp = data.upcoming[0]

  return (
    <div className="fade-up">
      <PageHeading
        eyebrow="Spaced revisiting"
        title="Revisit"
        description="Pages you captured, resurfaced on a widening schedule so they are not forgotten. One card at a time, most overdue first."
        actions={
          <Badge tone={data.dueCount > 0 ? 'cyan' : 'default'}>
            {data.dueCount > 0 ? `${data.dueCount} due` : 'all clear'}
          </Badge>
        }
      />

      {!writeMode && config.data ? (
        <div className="mb-5 border border-amber/30 bg-amber/5 px-4 py-3 text-[0.82rem] leading-relaxed text-graphite">
          Rating is disabled. Restart the server with{' '}
          <code className="font-mono text-cyan">axiom-wiki serve --allow-write</code>.
        </div>
      ) : null}

      {notice ? (
        <div className="mb-5 border border-cyan/30 bg-cyan/5 px-4 py-3 font-mono text-[0.72rem] text-cyan" role="status">
          {notice}
        </div>
      ) : null}
      {actionError ? (
        <div className="mb-5 border border-danger/30 bg-danger/5 px-4 py-3 font-mono text-[0.72rem] text-danger" role="alert">
          {actionError}
        </div>
      ) : null}

      {data.scheduled === 0 ? (
        <EmptyState
          title="Nothing is scheduled yet"
          action={
            <Link
              to="/scout"
              className="inline-flex items-center gap-1.5 border border-line bg-surface px-2.5 py-1 font-mono text-[0.68rem] uppercase tracking-[0.1em] text-ghost hover:border-cyan hover:text-cyan"
            >
              Open Scout <ArrowRightIcon size={12} />
            </Link>
          }
        >
          {data.autoEnroll
            ? 'Pages captured from a link are scheduled automatically. You can also turn one on from its page.'
            : 'Automatic scheduling is off in Settings. Turn it on, or schedule a page from its own page.'}
        </EmptyState>
      ) : current ? (
        <article
          className="border border-line bg-surface/30"
          aria-labelledby="revisit-card-title"
          aria-busy={busy}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-5 py-2.5 font-mono text-[0.62rem] uppercase tracking-[0.14em] text-graphite">
            <span>
              {reviewed > 0 ? `${reviewed} reviewed this session · ` : ''}
              {pluralize(data.dueCount, 'card')} left
            </span>
            {data.hidden > 0 ? (
              <span title={`The queue shows ${data.dailyLimit} cards at a time`}>
                {data.hidden} more held back
              </span>
            ) : null}
          </div>

          <div className="px-5 py-5">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge tone={current.status === 'overdue' ? 'amber' : 'cyan'}>{dueLabel(current)}</Badge>
              <Badge>{current.count === 0 ? 'first look' : `reviewed ${current.count}×`}</Badge>
              {current.tags.slice(0, 4).map((tag) => (
                <Badge key={tag}>{tag}</Badge>
              ))}
            </div>

            <h2
              id="revisit-card-title"
              className="mt-3 font-display text-[1.45rem] font-semibold leading-tight tracking-[-0.02em] text-ghost"
            >
              {current.title}
            </h2>
            {current.summary ? (
              <p className="mt-2 max-w-[68ch] text-[0.92rem] leading-relaxed text-graphite">{current.summary}</p>
            ) : null}

            {current.notesHtml ? (
              <section className="mt-5 border-l-2 border-cyan/50 pl-4" aria-labelledby="revisit-notes-heading">
                <SectionLabel>
                  <span id="revisit-notes-heading">Your notes</span>
                </SectionLabel>
                <Markdown html={current.notesHtml} />
              </section>
            ) : null}

            <div className="mt-5 flex flex-wrap items-center gap-2">
              <Link
                to={`/page/${current.id}`}
                className="inline-flex items-center gap-1.5 border border-line bg-surface px-2.5 py-1.5 font-mono text-[0.66rem] uppercase tracking-[0.1em] text-ghost hover:border-cyan hover:text-cyan"
              >
                Open page <ArrowRightIcon size={12} />
              </Link>
              {current.source ? (
                <a
                  href={current.source.jumpUrl ?? current.source.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 border border-line px-2.5 py-1.5 font-mono text-[0.66rem] uppercase tracking-[0.1em] text-graphite hover:border-cyan hover:text-cyan"
                >
                  {current.source.kind === 'youtube'
                    ? current.source.jumpLabel
                      ? `Watch from ${current.source.jumpLabel}`
                      : 'Watch the video'
                    : 'Open the original'}
                  <ArrowUpRightIcon size={12} />
                </a>
              ) : null}
            </div>
          </div>

          <div className="border-t border-line px-5 py-4">
            <SectionLabel>How well did you remember it?</SectionLabel>
            <div className="grid grid-cols-3 gap-2">
              {RATINGS.map(({ rating, label, key, hint }) => {
                const days = current.intervals?.[rating]
                return (
                  <button
                    key={rating}
                    type="button"
                    onClick={() => void rate(current, rating)}
                    disabled={!writeMode || busy}
                    className={`group flex flex-col items-start gap-0.5 border px-3 py-2.5 text-left transition-transform active:translate-y-px disabled:cursor-not-allowed disabled:opacity-40 ${
                      rating === 'good'
                        ? 'border-cyan/40 bg-cyan/10 text-cyan'
                        : 'border-line bg-surface text-ghost hover:border-cyan hover:text-cyan'
                    }`}
                  >
                    <span className="flex w-full items-center justify-between font-mono text-[0.72rem] uppercase tracking-[0.1em]">
                      {label}
                      <kbd className="border border-line px-1 text-[0.58rem] text-graphite">{key}</kbd>
                    </span>
                    <span className="font-mono text-[0.62rem] text-graphite">
                      {hint}
                      {days ? ` · ${inDays(days)}` : ''}
                    </span>
                  </button>
                )
              })}
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-line-soft pt-3">
              <button
                type="button"
                onClick={() => void snooze(current, snoozeDays)}
                disabled={!writeMode || busy}
                className="inline-flex items-center gap-1.5 border border-line px-2.5 py-1.5 font-mono text-[0.64rem] uppercase tracking-[0.1em] text-graphite hover:border-cyan hover:text-cyan disabled:cursor-not-allowed disabled:opacity-40"
              >
                Snooze <kbd className="border border-line px-1 text-[0.56rem]">S</kbd>
              </button>
              <label className="sr-only" htmlFor="snooze-days">
                Snooze for
              </label>
              <select
                id="snooze-days"
                value={snoozeDays}
                onChange={(event) => setSnoozeDays(Number(event.target.value))}
                disabled={!writeMode || busy}
                className="field w-auto py-1.5 text-[0.7rem] disabled:opacity-40"
              >
                {SNOOZE_CHOICES.map((days) => (
                  <option key={days} value={days}>
                    {days === 1 ? '1 day' : `${days} days`}
                  </option>
                ))}
              </select>
              <span className="mx-1 hidden h-4 w-px bg-line sm:block" aria-hidden="true" />
              <button
                type="button"
                onClick={() =>
                  void run(() => api.revisitPause(current.id), `${current.title}: paused. Resume it below.`)
                }
                disabled={!writeMode || busy}
                className="inline-flex items-center gap-1.5 border border-line px-2.5 py-1.5 font-mono text-[0.64rem] uppercase tracking-[0.1em] text-graphite hover:border-amber hover:text-amber disabled:cursor-not-allowed disabled:opacity-40"
              >
                Pause
              </button>
            </div>
          </div>
        </article>
      ) : (
        <EmptyState title="Nothing to revisit today">
          {nextUp
            ? `Next up is “${nextUp.title}” ${formatDays(nextUp.daysUntil)}, on ${formatDay(nextUp.next)}.`
            : 'Everything scheduled is paused.'}
          {reviewed > 0 ? ` You reviewed ${pluralize(reviewed, 'card')} this session.` : ''}
        </EmptyState>
      )}

      {data.upcoming.length > 0 ? (
        <section className="mt-7 border border-line bg-surface/30" aria-labelledby="upcoming-heading">
          <div className="flex items-center justify-between border-b border-line px-4 py-3">
            <h2 id="upcoming-heading" className="font-display text-sm font-semibold text-ghost">
              Coming up
            </h2>
            <span className="font-mono text-[0.6rem] uppercase tracking-[0.12em] text-graphite">
              {data.upcomingCount} scheduled
            </span>
          </div>
          <ol className="divide-y divide-line-soft">
            {data.upcoming.map((item) => (
              <li key={item.id}>
                <Link
                  to={`/page/${item.id}`}
                  className="group grid grid-cols-[110px_minmax(0,1fr)_auto] items-center gap-3 px-4 py-2.5 hover:bg-surface/60"
                >
                  <span className="font-mono text-[0.68rem] text-graphite">
                    {formatDay(item.next)}
                  </span>
                  <span className="truncate text-[0.82rem] text-ghost group-hover:text-cyan">{item.title}</span>
                  <span className="font-mono text-[0.6rem] text-graphite">
                    {formatDays(item.daysUntil)} · every {item.interval}d
                  </span>
                </Link>
              </li>
            ))}
          </ol>
        </section>
      ) : null}

      {data.paused.length > 0 ? (
        <section className="mt-4 border border-line bg-surface/30" aria-labelledby="paused-heading">
          <div className="flex items-center justify-between border-b border-line px-4 py-3">
            <h2 id="paused-heading" className="font-display text-sm font-semibold text-ghost">
              Paused
            </h2>
            <span className="font-mono text-[0.6rem] uppercase tracking-[0.12em] text-graphite">
              {data.pausedCount}
            </span>
          </div>
          <ul className="divide-y divide-line-soft">
            {data.paused.map((item) => (
              <li key={item.id} className="flex items-center justify-between gap-3 px-4 py-2.5">
                <Link to={`/page/${item.id}`} className="truncate text-[0.82rem] text-ghost hover:text-cyan">
                  {item.title}
                </Link>
                <button
                  type="button"
                  onClick={() => void run(() => api.revisitResume(item.id), `${item.title}: resumed.`)}
                  disabled={!writeMode || busy}
                  aria-label={`Resume ${item.title}`}
                  className="shrink-0 border border-line px-2 py-1 font-mono text-[0.6rem] uppercase tracking-[0.08em] text-graphite hover:border-cyan hover:text-cyan disabled:cursor-not-allowed disabled:opacity-40"
                >
                  Resume
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  )
}
