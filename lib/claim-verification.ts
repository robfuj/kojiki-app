import type { Claim, ClaimLabel, ClaimVerification, EvidenceItem } from '@/lib/contract'

const ASSERTED: readonly ClaimLabel[] = ['OBSERVED', 'INFERRED', 'ESTIMATE']

const ACCESS_DENIED = /permission denied|access denied|forbidden|unauthori[sz]ed|not permitted/i

function wasSearched(item: EvidenceItem): boolean {
  if (item.retrievalState === 'NOT_ATTEMPTED') return false
  // A search that was refused looked at nothing, so it cannot show absence.
  return !ACCESS_DENIED.test(`${item.answer} ${item.source}`)
}

function unsupported(reason: string): ClaimVerification {
  return { status: 'UNSUPPORTED', reason }
}

/**
 * Checks one claim against the evidence recorded for its task.
 *
 * The claim is never edited: the result is stored beside it, so the record
 * keeps both what the sub-agent said and whether it could be backed.
 */
export function verifyClaim(claim: Claim, evidence: EvidenceItem[]): ClaimVerification {
  if (!ASSERTED.includes(claim.label)) {
    return {
      status: 'NOT_CHECKED',
      reason: `${claim.label} is not asserted as established, so there is nothing to verify.`,
    }
  }

  if (!claim.basis?.trim()) return unsupported('No basis is given.')

  const refs = claim.evidenceRefs ?? []
  const missing = refs.filter((ref) => !evidence[ref - 1])
  if (missing.length > 0) {
    return unsupported(`Cites evidence ${missing.join(', ')}, which this task did not record.`)
  }
  const cited = refs.map((ref) => evidence[ref - 1])
  const kind = claim.kind ?? 'OTHER'

  if (kind === 'ABSENCE' && !cited.some(wasSearched)) {
    return unsupported(
      cited.length > 0
        ? 'An absence needs a search that was attempted. The cited search was not attempted, or access was denied.'
        : 'An absence needs a cited search that was attempted in this task.',
    )
  }
  if (kind === 'QUANTITY' && !(claim.inputs?.trim() && claim.method?.trim())) {
    return unsupported('A quantity needs its inputs and its method stated.')
  }
  if (kind === 'COMPLETION' && !claim.observedEffect?.trim()) {
    return unsupported('A completion needs the effect that was observed, not the action taken.')
  }

  if (claim.label === 'OBSERVED') {
    if (!cited.some((item) => item.retrievalState === 'RETRIEVED_AND_READ')) {
      return unsupported(
        cited.length > 0
          ? 'Labelled OBSERVED, but none of the cited evidence was retrieved and read.'
          : 'Labelled OBSERVED, but cites no evidence retrieved and read in this task.',
      )
    }
    return { status: 'VERIFIED', reason: 'Rests on evidence retrieved and read in this task.' }
  }

  return { status: 'VERIFIED', reason: 'States the basis its label and kind require.' }
}

/**
 * One verification per claim, in the same order as the claims.
 *
 * `superseded` holds the positions in `claims`, counted from 0, of claims whose
 * value the system read itself, each with the reason. The system names them;
 * nothing in a report can.
 */
export function verifyClaims(
  claims: Claim[],
  evidence: EvidenceItem[],
  superseded: Record<number, string> = {},
): ClaimVerification[] {
  return claims.map((claim, index) => {
    const reason = superseded[index]
    return reason ? { status: 'SUPERSEDED', reason } : verifyClaim(claim, evidence)
  })
}
