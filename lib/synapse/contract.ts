import { z } from 'zod'

/**
 * The Synapse operating contract, as Kojiki applies it.
 *
 * The full text is vendored at synapse/contract/SYNAPSE-OPERATING-CONTRACT.md.
 * The Synapse runtime itself needs a Linux host, so only the contract carries
 * over: the frame (§2), evidence labels (§4) and the closing report (§7).
 */
export const SYNAPSE_CONTRACT_VERSION = 'v1.20'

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

export const claimSchema = z.object({
  statement: z.string().describe('The claim, including the number if it is one'),
  label: z
    .enum(CLAIM_LABELS)
    .describe('OBSERVED only if measured or read in this task; otherwise the label that fits'),
  basis: z.string().describe('Inputs and method, or the source read. For UNKNOWN, what would resolve it'),
})
export type Claim = z.infer<typeof claimSchema>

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
  const unobserved = input.claims.filter((claim) => claim.label !== 'OBSERVED').length
  if (input.claims.length === 0) {
    gaps.push('no claim was labelled, so none can be treated as observed')
  } else if (unobserved > 0) {
    gaps.push(`${unobserved} of ${input.claims.length} claims were not observed`)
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
export const SYNAPSE_CONTRACT_PROMPT = `You work under the Synapse operating contract (${SYNAPSE_CONTRACT_VERSION}).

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
    `Operating contract (Synapse ${SYNAPSE_CONTRACT_VERSION}):`,
    frame
      ? '- Run the cheapest test of the premise first and report it in premiseCheck. Report NOT_RUN if you could not run it; never report HELD for a test you did not run.'
      : '',
    '- Give one claim for every metric you report, and one for anything else your summary relies on. Label a claim OBSERVED only if you measured or read it in this task. You have no tools in this run, so a number you worked out rather than measured is an ESTIMATE, and its basis is the inputs and method you used.',
    '- List what remains unknown in unknowns, with what would resolve each.',
  )
  return lines
}
