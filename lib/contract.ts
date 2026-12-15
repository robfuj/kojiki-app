import { z } from 'zod'

/**
 * The Kojiki operating contract.
 *
 * The full text is at docs/operating-contract.md. Three parts of it are applied
 * in code: the frame (§2), evidence labels (§4) and the closing report (§7).
 */
export const OPERATING_CONTRACT_VERSION = 'v1.20'

export const frameSchema = z
  .object({
    objectiveAsRead: z.string().describe('The objective as you read it, in one sentence'),
    premise: z
      .string()
      .describe('The premise the task rests on: what must be true for this work to be worth doing'),
    cheapestTest: z
      .string()
      .describe('The cheapest test that could show the premise wrong, for the sub-agent to run first'),
    unknowns: z.array(z.string()).default([]).describe('What is not known at the start'),
    assumptions: z
      .array(z.string())
      .default([])
      .describe('What the work will proceed on without having checked it'),
  })
  .describe('The frame, fixed before the work starts')

export type TaskFrame = z.infer<typeof frameSchema>

export function parseFrame(value: unknown): TaskFrame | null {
  const parsed = frameSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

export const CLAIM_LABELS = [
  'OBSERVED',
  'INFERRED',
  'ESTIMATE',
  'ASSUMED',
  'HYPOTHESIS',
  'UNKNOWN',
] as const
export type ClaimLabel = (typeof CLAIM_LABELS)[number]

export const RETRIEVAL_STATES = [
  'NOT_ATTEMPTED',
  'ATTEMPTED_FAILED',
  'RETRIEVED_PARTIAL',
  'RETRIEVED_AND_READ',
] as const
export type RetrievalState = (typeof RETRIEVAL_STATES)[number]

const EARLIER_RETRIEVAL_STATES: Record<string, RetrievalState> = {
  retrieved: 'RETRIEVED_AND_READ',
  partial: 'RETRIEVED_PARTIAL',
  unavailable: 'ATTEMPTED_FAILED',
}

/** Reads a stored state, including the three values used before the contract's four. */
export function normaliseRetrievalState(value: unknown): RetrievalState {
  if (typeof value !== 'string') return 'NOT_ATTEMPTED'
  const current = RETRIEVAL_STATES.find((state) => state === value)
  return current ?? EARLIER_RETRIEVAL_STATES[value] ?? 'NOT_ATTEMPTED'
}

export const evidenceItemSchema = z.object({
  question: z.string().describe('What you needed to know'),
  answer: z.string().describe('What you found, or that you found nothing'),
  source: z.string().describe('Where you looked: the document or data named in your brief'),
  retrievalState: z
    .enum(RETRIEVAL_STATES)
    .describe(
      'RETRIEVED_AND_READ only for a source you were given and read. NOT_ATTEMPTED if you did not look',
    ),
})
export type EvidenceItem = z.infer<typeof evidenceItemSchema>

/**
 * The evidence list a run is recorded with: what it reported or, when it
 * reported nothing, one item that says so. Claims cite positions in this list.
 */
export function runEvidence(title: string, reported: EvidenceItem[] | undefined): EvidenceItem[] {
  if (reported && reported.length > 0) return reported
  return [
    {
      question: `What evidence was gathered for "${title}"?`,
      answer: 'None. The run reported no evidence.',
      source: 'none',
      retrievalState: 'NOT_ATTEMPTED',
    },
  ]
}

export const CLAIM_KINDS = ['ABSENCE', 'QUANTITY', 'COMPLETION', 'OTHER'] as const
export type ClaimKind = (typeof CLAIM_KINDS)[number]

// The fields after `basis` are optional so that claims stored before claim
// verification still parse, and so that a smaller model can omit them.
export const claimSchema = z.object({
  statement: z.string().describe('The claim, including the number if it is one'),
  label: z
    .enum(CLAIM_LABELS)
    .describe('OBSERVED only if measured or read in this task; otherwise the label that fits'),
  basis: z.string().describe('Inputs and method, or the source read. For UNKNOWN, what would resolve it'),
  kind: z
    .enum(CLAIM_KINDS)
    .optional()
    .describe(
      'ABSENCE: something was not found. QUANTITY: a number. COMPLETION: something was done. OTHER: anything else',
    ),
  evidenceRefs: z
    .array(z.number().int().min(1))
    .optional()
    .describe('Positions in your evidence list that this claim rests on. The first item is 1'),
  inputs: z.string().optional().describe('For QUANTITY: the inputs the number was worked out from'),
  method: z.string().optional().describe('For QUANTITY: how the number was worked out'),
  observedEffect: z
    .string()
    .optional()
    .describe('For COMPLETION: the effect you observed, not the action you took'),
  metric: z
    .string()
    .optional()
    .describe(
      'Only on a claim that states the value of a success-criteria metric: the name of that metric, exactly as written in the criteria',
    ),
})
export type Claim = z.infer<typeof claimSchema>

// SUPERSEDED: the system read the value itself, so the result no longer rests
// on this claim. Only the system gives this status, never a report.
export type VerificationStatus = 'VERIFIED' | 'UNSUPPORTED' | 'NOT_CHECKED' | 'SUPERSEDED'

/** The result of checking one claim against the task's evidence. */
export interface ClaimVerification {
  status: VerificationStatus
  reason: string
}

export const premiseCheckSchema = z.object({
  state: z.enum(['HELD', 'FAILED', 'NOT_RUN']).describe('NOT_RUN if the test could not be run'),
  finding: z.string().describe('What the test found, or why it was not run'),
})
export type PremiseCheck = z.infer<typeof premiseCheckSchema>

/** What a sub-agent adds to its report under the contract. */
export const closeReportFields = {
  premiseCheck: premiseCheckSchema
    .optional()
    .describe('Result of the cheapest test of the premise, run before the rest of the work'),
  claims: z
    .array(claimSchema)
    .default([])
    .describe('One labelled claim per reported metric, plus any other claim the summary relies on'),
  unknowns: z.array(z.string()).default([]).describe('What remains unknown after the work'),
  evidence: z
    .array(evidenceItemSchema)
    .default([])
    .describe('Each thing you looked up or were given, with where it came from and whether you read it'),
  approach: z.string().optional().describe('How you went about the task, in one or two sentences'),
}

export const CLOSE_STATUSES = [
  'CLOSED_COMPLETE',
  'CLOSED_PARTIAL',
  'CLOSED_BLOCKED',
  'UNRESOLVED',
] as const
export type CloseStatus = (typeof CLOSE_STATUSES)[number]

/**
 * The closing status, derived rather than self-reported.
 *
 * A pass on the numbers is not enough for CLOSED_COMPLETE: the numbers have to
 * have been observed, the premise tested, and nothing left unknown. An agent
 * that met its targets with estimates closes PARTIAL, which is what happened.
 */
export function deriveCloseStatus(input: {
  verdict: 'PASS' | 'FAIL' | 'LEARNING'
  blockedBy: string | null
  premiseCheck: PremiseCheck | null
  claims: Claim[]
  /**
   * One per claim, in the same order. An OBSERVED claim counts only when it
   * verified. A SUPERSEDED claim is not counted at all.
   */
  verifications: ClaimVerification[]
  unknowns: string[]
  hasFrame: boolean
}): { status: CloseStatus; reason: string } {
  if (input.blockedBy) {
    return { status: 'CLOSED_BLOCKED', reason: `Blocked by: ${input.blockedBy}` }
  }
  if (input.premiseCheck?.state === 'FAILED') {
    return {
      status: 'UNRESOLVED',
      reason: 'The test of the premise failed, so the result rests on a premise shown wrong.',
    }
  }
  if (input.verdict !== 'PASS') {
    return { status: 'UNRESOLVED', reason: 'The success criteria were not met.' }
  }

  const gaps: string[] = []
  const standing = input.claims
    .map((claim, index) => ({ claim, verification: input.verifications[index] }))
    .filter(({ verification }) => verification?.status !== 'SUPERSEDED')
  const labelledObserved = standing.filter(({ claim }) => claim.label === 'OBSERVED').length
  const observed = standing.filter(
    ({ claim, verification }) =>
      claim.label === 'OBSERVED' && verification?.status === 'VERIFIED',
  ).length
  const unobserved = standing.length - observed
  const unverified = labelledObserved - observed
  if (standing.length === 0) {
    gaps.push('no claim was labelled, so none can be treated as observed')
  } else if (unobserved > 0) {
    gaps.push(
      `${unobserved} of ${standing.length} claims were not observed` +
        (unverified > 0 ? ` (${unverified} labelled OBSERVED did not verify)` : ''),
    )
  }
  if (input.hasFrame && input.premiseCheck?.state !== 'HELD') {
    gaps.push('the premise was not tested')
  }
  if (input.unknowns.length > 0) {
    gaps.push(`${input.unknowns.length} unknown${input.unknowns.length === 1 ? '' : 's'} remain`)
  }

  if (gaps.length > 0) {
    return { status: 'CLOSED_PARTIAL', reason: `Criteria met, but ${gaps.join('; ')}.` }
  }
  return {
    status: 'CLOSED_COMPLETE',
    reason: 'Criteria met on observed values, the premise held and nothing remains unknown.',
  }
}

/** The contract as chat agents carry it. */
export const OPERATING_CONTRACT_PROMPT = `You work under the Kojiki operating contract (${OPERATING_CONTRACT_VERSION}).

Frame. For a new objective, show the user the frame before any other work: the objective as you read it and the premise it rests on; the cheapest test that could show the premise wrong, and what it found; the unknowns you begin with; the assumptions you will proceed on. Ask only what would substantially change the work. A quick factual question needs no frame.

Evidence. Label what you have not observed: ASSUMED, HYPOTHESIS, ESTIMATE or INFERRED. An unknown fact stays UNKNOWN, with what would resolve it. Not found is not the same as not there, not tried is not tried and failed, a claim is not evidence, and an action reported is not its effect. A number comes from stated inputs and a stated method; do not invent figures. A claim that cannot cite its basis is not made.

Close. When you finish a piece of work, say what was delivered, what is held or blocked and why, and what remains unknown, then give one status: CLOSED_COMPLETE, CLOSED_PARTIAL, CLOSED_BLOCKED or UNRESOLVED. Never report partial or blocked work as complete.`

/** The contract as a sub-agent carries it into a task run. */
export function taskContractPrompt(frame: TaskFrame | null): string[] {
  const lines: string[] = []
  if (frame) {
    lines.push(
      'The frame this task was dispatched under:',
      `- Objective as read: ${frame.objectiveAsRead}`,
      `- Premise: ${frame.premise}`,
      `- Cheapest test of the premise: ${frame.cheapestTest}`,
      ...frame.unknowns.map((unknown) => `- Unknown: ${unknown}`),
      ...frame.assumptions.map((assumption) => `- Assumption: ${assumption}`),
    )
  }
  lines.push(
    `Operating contract (${OPERATING_CONTRACT_VERSION}):`,
    frame
      ? '- Run the cheapest test of the premise first and report it in premiseCheck. Report NOT_RUN if you could not run it; never report HELD for a test you did not run.'
      : '',
    '- Give one claim for every metric you report, and one for anything else your summary relies on. Label a claim OBSERVED only if you measured or read it in this task. You have no tools in this run, so a number you worked out rather than measured is an ESTIMATE, and its basis is the inputs and method you used.',
    '- On the claim that gives the value of a metric, put the name of that metric in the metric field, exactly as it is written in the criteria. Leave metric out of every other claim.',
    '- List in evidence each thing you looked up or were given: the question, what you found, the source and its retrieval state. Use RETRIEVED_AND_READ only for a source given to you in this brief that you read. You cannot search in this run, so anything you would have had to look up is NOT_ATTEMPTED.',
    '- Give each claim its kind and, in evidenceRefs, the positions of the evidence it rests on. A QUANTITY needs inputs and method. A COMPLETION needs observedEffect. An ABSENCE needs a cited search that was attempted. A claim labelled OBSERVED that cites no evidence marked RETRIEVED_AND_READ is recorded as unsupported.',
    '- State in approach how you went about the task, in one or two sentences.',
    '- List what remains unknown in unknowns, with what would resolve each.',
  )
  return lines
}
