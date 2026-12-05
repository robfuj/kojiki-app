'use client'

import { decideOnInsight, requestInsightReview } from '@/app/actions/insights'
import { useLocale } from '@/components/i18n/locale-provider'
import { StatusPill, type PillTone } from '@/components/workspace/ui/primitives'
import { format } from '@/lib/i18n'
import {
  PROMOTION_PROJECTS_MIN,
  PROMOTION_RUNS_MIN,
  type InsightStatus,
  type InsightView,
  type OwnerDecision,
} from '@/lib/insights'
import { cn } from '@/lib/utils'
import { ChevronDown } from 'lucide-react'
import { useId, useState, type ReactNode } from 'react'

const STATUS_TONE: Record<InsightStatus, PillTone> = {
  ADOPTED: 'approved',
  CANDIDATE: 'progress',
  UNRESOLVED: 'review',
  NOT_NOW: 'idle',
  REJECTED: 'idle',
  WITHDRAWN: 'idle',
  SUPERSEDED: 'idle',
}

const CODE = 'rounded border border-border px-1.5 py-0.5 font-mono text-[13px]'

interface InsightCardProps {
  insight: InsightView
  projectId: string
  onChanged: () => void
}

/**
 * One insight, with the evidence the promotion rule counts and the decisions
 * open to the owner. Adopt appears only when the rule's bar is reached and
 * the second opinion on that evidence agrees.
 */
export function InsightCard({ insight, projectId, onChanged }: InsightCardProps) {
  const { t } = useLocale()
  const labels = t.tabs.learning.insight
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const detailsId = useId()

  const { evaluation, review, status } = insight
  const openContradictions = evaluation.contradictions.filter((item) => item.open).length
  const underConsideration = status === 'CANDIDATE' || status === 'UNRESOLVED'

  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError(null)
    try {
      await action()
      onChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : labels.failed)
    } finally {
      setBusy(false)
    }
  }

  const decide = (decision: OwnerDecision) =>
    run(() => decideOnInsight({ projectId, insightId: insight.id, decision }))

  const dateOf = (date: Date) =>
    new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' }).format(
      new Date(date),
    )

  return (
    <li className="px-4 py-4">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-pretty text-foreground">
            {insight.shortForm || insight.payload}
          </p>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {format(labels.proposedBy, { agent: insight.proposedByTitle })} ·{' '}
            {dateOf(insight.createdAt)}
            {insight.projectId !== projectId && ` · ${labels.otherProject}`}
          </p>
        </div>
        <StatusPill tone={STATUS_TONE[status]} className="shrink-0">
          {labels.status[status]}
        </StatusPill>
      </div>

      <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm tabular-nums text-muted-foreground">
        <span>
          {format(labels.runs, { count: evaluation.runs.length, min: PROMOTION_RUNS_MIN })}
        </span>
        <span>
          {format(labels.projects, {
            count: evaluation.projects.length,
            min: PROMOTION_PROJECTS_MIN,
          })}
        </span>
        {openContradictions > 0 && (
          <span className="text-seal">
            {format(labels.openContradictions, { count: openContradictions })}
          </span>
        )}
        {evaluation.untested.length > 0 && (
          <span>{format(labels.notCounted, { count: evaluation.untested.length })}</span>
        )}
        {review && (
          <span className={cn(review.verdict !== 'AGREES' && 'text-seal')}>
            {labels.review[review.verdict]}
            {review.modelId && ` ${format(labels.review.by, { model: review.modelId })}`}
          </span>
        )}
      </p>

      {evaluation.gaps.length > 0 && underConsideration && (
        <p className="mt-2 text-sm leading-relaxed text-seal">
          {labels.gapsLead} {evaluation.gaps.map((gap) => labels.gaps[gap]).join(' ')}
        </p>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {insight.canReview && (
          <ActionButton
            primary
            busy={busy}
            working={labels.actions.working}
            onClick={() =>
              run(() => requestInsightReview({ projectId, insightId: insight.id }))
            }
          >
            {labels.actions.review}
          </ActionButton>
        )}
        {insight.canAdopt && (
          <ActionButton
            primary
            busy={busy}
            working={labels.actions.working}
            onClick={() => decide('ADOPT')}
          >
            {labels.actions.adopt}
          </ActionButton>
        )}
        {underConsideration && (
          <ActionButton
            busy={busy}
            working={labels.actions.working}
            onClick={() => decide('NOT_NOW')}
          >
            {labels.actions.notNow}
          </ActionButton>
        )}
        {(underConsideration || status === 'NOT_NOW') && (
          <ActionButton
            busy={busy}
            working={labels.actions.working}
            onClick={() => decide('REJECT')}
          >
            {labels.actions.reject}
          </ActionButton>
        )}
        {status === 'ADOPTED' && (
          <ActionButton
            busy={busy}
            working={labels.actions.working}
            onClick={() => decide('WITHDRAW')}
          >
            {labels.actions.withdraw}
          </ActionButton>
        )}

        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          aria-controls={detailsId}
          className="ml-auto inline-flex items-center gap-1 rounded-full px-2.5 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          {open ? labels.actions.hide : labels.actions.show}
          <ChevronDown
            className={cn('size-4 transition-transform', open && 'rotate-180')}
            aria-hidden="true"
          />
        </button>
      </div>

      {error && (
        <p role="alert" className="mt-2 text-sm leading-relaxed text-seal">
          {error}
        </p>
      )}

      {open && (
        <div id={detailsId} className="mt-4 flex flex-col gap-4 border-t border-border pt-4">
          <dl className="flex flex-col gap-2.5 text-sm leading-relaxed">
            <Field term={labels.fields.practice}>{insight.payload}</Field>
            <Field term={labels.fields.trigger}>{insight.trigger}</Field>
            <Field term={labels.fields.scope}>{insight.scope}</Field>
            {insight.untestedScopes.length > 0 && (
              <Field term={labels.fields.untested}>{insight.untestedScopes.join('; ')}</Field>
            )}
            {insight.remainingUncertainty.length > 0 && (
              <Field term={labels.fields.uncertainty}>
                {insight.remainingUncertainty.join('; ')}
              </Field>
            )}
            {insight.narrows && <Field term={labels.fields.narrows}>{insight.narrows}</Field>}
            {insight.supersedes && (
              <Field term={labels.fields.supersedes}>{insight.supersedes}</Field>
            )}
          </dl>

          {review && (review.reason || review.failures.length > 0) && (
            <div className="text-sm leading-relaxed">
              <p className="font-medium text-muted-foreground">{labels.review[review.verdict]}</p>
              {review.reason && <p className="mt-1 text-foreground">{review.reason}</p>}
              {review.failures.length > 0 && (
                <ul className="mt-1 flex list-disc flex-col gap-1 pl-5 text-seal">
                  {review.failures.map((failure) => (
                    <li key={failure}>{failure}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <div>
            <p className="text-sm font-medium text-muted-foreground">{labels.fields.evidence}</p>
            {insight.assessments.length === 0 ? (
              <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
                {labels.fields.noEvidence}
              </p>
            ) : (
              <ul className="mt-1 flex flex-col gap-3">
                {insight.assessments.map((item) => (
                  <li key={item.id} className="text-sm leading-relaxed text-foreground">
                    <span className={cn(CODE, 'mr-2')}>{item.verdict}</span>
                    {item.evidence !== 'NEITHER' && (
                      <span
                        className={cn(
                          CODE,
                          'mr-2',
                          item.evidence === 'CONTRADICTING' && 'text-seal',
                        )}
                      >
                        {item.evidence}
                      </span>
                    )}
                    {item.taskTitle}
                    <span className="block text-muted-foreground">
                      {item.recordedBy} · {dateOf(item.recordedAt)}
                      {item.evidence === 'SUPPORTING' &&
                        ` · ${item.counted ? labels.evidence.counted : labels.evidence.notCounted}`}
                    </span>
                    {item.why && <span className="block">{item.why}</span>}
                    {item.wouldContradict && (
                      <span className="block text-muted-foreground">
                        {labels.evidence.wouldContradict}: {item.wouldContradict}
                      </span>
                    )}
                    {item.looked ? (
                      <>
                        {item.how && (
                          <span className="block text-muted-foreground">
                            {labels.evidence.how}: {item.how}
                          </span>
                        )}
                        {item.found && (
                          <span className="block text-muted-foreground">
                            {labels.evidence.found}: {item.found}
                          </span>
                        )}
                      </>
                    ) : (
                      <span className="block text-muted-foreground">
                        {labels.evidence.didNotLook}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>

          {underConsideration && !insight.canAdopt && (
            <p className="text-sm leading-relaxed text-muted-foreground">
              {format(labels.adoptHint, {
                runs: PROMOTION_RUNS_MIN,
                projects: PROMOTION_PROJECTS_MIN,
              })}
            </p>
          )}
        </div>
      )}
    </li>
  )
}

function Field({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-muted-foreground">{term}</dt>
      <dd className="text-foreground">{children}</dd>
    </div>
  )
}

function ActionButton({
  primary = false,
  busy,
  working,
  onClick,
  children,
}: {
  primary?: boolean
  busy: boolean
  working: string
  onClick: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      className={cn(
        'rounded-full px-3.5 py-1.5 text-sm font-medium transition-colors disabled:opacity-50',
        primary
          ? 'bg-primary text-primary-foreground hover:opacity-90'
          : 'border border-border text-foreground hover:bg-muted',
      )}
    >
      {busy && primary ? working : children}
    </button>
  )
}
