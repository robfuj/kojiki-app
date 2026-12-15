import type {
  Claim,
  ClaimVerification,
  EvidenceItem,
  PremiseCheck,
  TaskFrame,
} from '@/lib/contract'
import type { InsightProposal, InsightVerdictReport, TaskInsightRecord } from '@/lib/insights'
import { cn } from '@/lib/utils'

const HEADING = 'text-sm font-medium text-muted-foreground'
const CODE = 'rounded border border-border px-1.5 py-0.5 font-mono text-sm'

function ItemList({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null
  return (
    <div className="mt-2.5">
      <p className={HEADING}>{title}</p>
      <ul className="mt-1 flex list-disc flex-col gap-1 pl-5 text-sm leading-relaxed text-foreground">
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </div>
  )
}

export function TaskFrameSection({ frame }: { frame: TaskFrame }) {
  const rows = [
    { term: 'Objective as read', value: frame.objectiveAsRead },
    { term: 'Premise', value: frame.premise },
    { term: 'Cheapest test of the premise', value: frame.cheapestTest },
  ]

  return (
    <section className="border-t border-border pt-4">
      <p className={HEADING}>Frame · fixed before the work</p>
      <dl className="mt-2 flex flex-col gap-2.5 text-sm leading-relaxed">
        {rows.map((row) => (
          <div key={row.term}>
            <dt className="text-muted-foreground">{row.term}</dt>
            <dd className="text-foreground">{row.value}</dd>
          </div>
        ))}
      </dl>
      <ItemList title="Unknowns at the start" items={frame.unknowns} />
      <ItemList title="Assumptions" items={frame.assumptions} />
    </section>
  )
}

/**
 * What the sub-agent reported about insights: a verdict on each one its brief
 * listed, and the insight it proposed, if any.
 */
export function TaskInsightsSection({
  verdicts,
  proposal,
  record,
}: {
  verdicts: InsightVerdictReport[]
  proposal: InsightProposal | null
  /** Set once the task is checked, which is when insights are recorded. */
  record: TaskInsightRecord | null
}) {
  if (verdicts.length === 0 && !proposal) return null

  return (
    <div className="mt-4 flex flex-col gap-2.5">
      {verdicts.length > 0 && (
        <div>
          <p className={HEADING}>Insights assessed</p>
          <ul className="mt-1 flex flex-col gap-2">
            {verdicts.map((item) => (
              <li key={item.insightId} className="text-sm leading-relaxed text-foreground">
                <span className={cn(CODE, 'mr-2')}>{item.verdict}</span>
                <span className="font-mono text-muted-foreground">{item.insightId}</span>
                <span className="block">{item.why}</span>
                {item.wouldContradict && (
                  <span className="block text-muted-foreground">
                    Would have contradicted it: {item.wouldContradict}
                    {item.looked
                      ? ` · Looked${item.found ? `, found: ${item.found}` : ''}`
                      : ' · Did not look'}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {proposal && (
        <div>
          <p className={HEADING}>Insight proposed</p>
          <p className="mt-1 text-sm leading-relaxed text-foreground">{proposal.payload}</p>
          <p className="text-sm leading-relaxed text-muted-foreground">
            When: {proposal.trigger} · Scope: {proposal.scope}
          </p>
          <p className="text-sm leading-relaxed text-muted-foreground">
            {record?.proposedInsightId
              ? `Recorded as ${record.proposedInsightId}, a candidate. Only you can adopt it, from the Learning tab.`
              : record?.duplicateOf
                ? `Not recorded: it repeats ${record.duplicateOf}.`
                : 'It is recorded as a candidate when the task is checked.'}
          </p>
        </div>
      )}
    </div>
  )
}

export function TaskCloseSection({
  status,
  reason,
  premiseCheck,
  claims,
  verifications,
  evidence,
  unknowns,
}: {
  status: string | null
  reason: string | null
  premiseCheck: PremiseCheck | null
  claims: Claim[]
  /** One per claim, in the same order. Empty until the task is checked. */
  verifications: ClaimVerification[]
  evidence: EvidenceItem[]
  unknowns: string[]
}) {
  if (
    !status &&
    !premiseCheck &&
    claims.length === 0 &&
    evidence.length === 0 &&
    unknowns.length === 0
  ) {
    return null
  }

  return (
    <div className="mt-4 flex flex-col gap-2.5">
      {status && (
        <p className="flex flex-wrap items-baseline gap-2 text-sm leading-relaxed text-foreground">
          <span className={cn(CODE, status !== 'CLOSED_COMPLETE' && 'text-seal')}>{status}</span>
          {reason}
        </p>
      )}

      {premiseCheck && (
        <p className="flex flex-wrap items-baseline gap-2 text-sm leading-relaxed text-foreground">
          <span className="text-muted-foreground">Premise test</span>
          <span className={cn(CODE, premiseCheck.state !== 'HELD' && 'text-seal')}>
            {premiseCheck.state}
          </span>
          {premiseCheck.finding}
        </p>
      )}

      {claims.length > 0 && (
        <div>
          <p className={HEADING}>Claims</p>
          <ul className="mt-1 flex flex-col gap-2">
            {claims.map((claim, index) => {
              const verification = verifications[index]
              const refs = claim.evidenceRefs ?? []
              return (
                <li
                  key={`${index}-${claim.statement}`}
                  className="text-sm leading-relaxed text-foreground"
                >
                  <span className={cn(CODE, 'mr-2', claim.label !== 'OBSERVED' && 'text-seal')}>
                    {claim.label}
                  </span>
                  {claim.statement}
                  <span className="block text-muted-foreground">
                    Basis: {claim.basis}
                    {refs.length > 0 && ` · Cites evidence ${refs.join(', ')}`}
                  </span>
                  {verification?.status === 'UNSUPPORTED' && (
                    <span className="block text-seal">Unsupported: {verification.reason}</span>
                  )}
                  {verification?.status === 'SUPERSEDED' && (
                    <span className="block text-muted-foreground">
                      Superseded: {verification.reason}
                    </span>
                  )}
                </li>
              )
            })}
          </ul>
        </div>
      )}

      {evidence.length > 0 && (
        <div>
          <p className={HEADING}>Evidence</p>
          <ol className="mt-1 flex flex-col gap-2">
            {evidence.map((item, index) => (
              <li
                key={`${index}-${item.question}`}
                className="text-sm leading-relaxed text-foreground"
              >
                <span
                  className={cn(
                    CODE,
                    'mr-2',
                    item.retrievalState !== 'RETRIEVED_AND_READ' && 'text-seal',
                  )}
                >
                  {item.retrievalState}
                </span>
                <span className="text-muted-foreground">{index + 1}. </span>
                {item.question}
                <span className="block">{item.answer}</span>
                <span className="block text-muted-foreground">Source: {item.source}</span>
              </li>
            ))}
          </ol>
        </div>
      )}

      <ItemList title="Still unknown" items={unknowns} />
    </div>
  )
}
