import { z } from 'zod'

/**
 * Insights (operating contract §6).
 *
 * An insight is a general practice meant to hold on other work. What happened
 * in one run is a learning case, and stays one.
 *
 * This module holds the rules only: no database and no model call. Records are
 * written by `lib/insight-store.ts`; the second opinion is run by
 * `lib/insight-review.ts`. The promotion rule is ported from the original
 * `engine/kaizen/lesson.py`.
 */

export const PROMOTION_RUNS_MIN = 3
export const PROMOTION_PROJECTS_MIN = 2

export const PAYLOAD_TYPES = ['GUIDANCE', 'QUESTION'] as const
export type PayloadType = (typeof PAYLOAD_TYPES)[number]

export const ABSTRACTIONS = ['PATTERN', 'PRINCIPLE'] as const
export type Abstraction = (typeof ABSTRACTIONS)[number]

export const INSIGHT_VERDICTS = ['APPLIED', 'NOT_APPLIED', 'HELD'] as const
export type InsightVerdict = (typeof INSIGHT_VERDICTS)[number]

export const EVIDENCE_CLASSES = ['SUPPORTING', 'CONTRADICTING', 'NEITHER'] as const
export type EvidenceClass = (typeof EVIDENCE_CLASSES)[number]

export const OWNER_STATUSES = [
  'ADOPTED',
  'NOT_NOW',
  'REJECTED',
  'WITHDRAWN',
  'SUPERSEDED',
] as const
export type OwnerStatus = (typeof OWNER_STATUSES)[number]

/** CANDIDATE and UNRESOLVED follow from the evidence. The rest are set by the owner. */
export type InsightStatus = 'CANDIDATE' | 'UNRESOLVED' | OwnerStatus

export const REVIEW_VERDICTS = ['AGREES', 'DISAGREES', 'NOT_USABLE'] as const
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number]

export const INSIGHT_EVENT_KINDS = ['SURFACED', 'ASSESSMENT', 'REVIEW', 'STATUS'] as const
export type InsightEventKind = (typeof INSIGHT_EVENT_KINDS)[number]

export interface InsightRecord {
  id: string
  projectId: string
  taskId: string | null
  /** The department the proposing sub-agent belongs to. */
  domain: string
  proposedBy: string
  proposedByTitle: string
  modelId: string | null
  payloadType: PayloadType
  abstraction: Abstraction | null
  payload: string
  shortForm: string
  trigger: string
  scope: string
  untestedScopes: string[]
  remainingUncertainty: string[]
  narrows: string | null
  supersedes: string | null
  createdAt: Date
}

export interface InsightEvent {
  id: string
  insightId: string
  kind: InsightEventKind
  /** Assigned by the database. Events are ordered by it, never by the clock. */
  sequence: number
  projectId: string | null
  taskId: string | null
  recordedBy: string
  recordedAt: Date
  detail: Record<string, unknown>
}

// ---------------------------------------------------------------------------
// What a sub-agent reports
// ---------------------------------------------------------------------------

export const insightProposalSchema = z.object({
  payload: z
    .string()
    .describe(
      'The practice itself, complete on its own: what to do, written so someone on a different project would also follow it. Not what happened in this run',
    ),
  shortForm: z.string().describe('The same practice in one short line, no more and no less'),
  trigger: z.string().describe('When it applies. Narrow enough that some runs are left out'),
  scope: z.string().describe('Where you claim it applies'),
  untestedScopes: z
    .array(z.string())
    .default([])
    .describe('Where it might apply but has not been tested'),
  remainingUncertainty: z.array(z.string()).default([]).describe('What may stay open about it'),
  payloadType: z
    .enum(PAYLOAD_TYPES)
    .optional()
    .describe('GUIDANCE: a practice to follow. QUESTION: something to re-examine'),
  abstraction: z
    .enum(ABSTRACTIONS)
    .optional()
    .describe('PATTERN: about a way of working. PRINCIPLE: about a subject or approach'),
  narrows: z.string().optional().describe('The id of an insight this one narrows'),
  supersedes: z.string().optional().describe('The id of an insight this one would replace'),
})
export type InsightProposal = z.infer<typeof insightProposalSchema>

export const insightVerdictSchema = z.object({
  insightId: z.string().describe('The id shown in brackets in your brief'),
  verdict: z
    .enum(INSIGHT_VERDICTS)
    .describe(
      'APPLIED: its trigger held and you followed it. NOT_APPLIED: its trigger did not hold, or you chose not to follow it. HELD: it bears on the task but you could not act on it',
    ),
  why: z.string().describe('Why, in one sentence'),
  evidence: z
    .enum(EVIDENCE_CLASSES)
    .optional()
    .describe(
      'What this run showed about the insight. SUPPORTING or CONTRADICTING only if you looked; otherwise NEITHER',
    ),
  wouldContradict: z
    .string()
    .optional()
    .describe('What in this run would have shown the insight wrong'),
  looked: z.boolean().optional().describe('Whether you looked for that'),
  how: z.string().optional().describe('How you looked'),
  found: z.string().optional().describe('What you found'),
})
export type InsightVerdictReport = z.infer<typeof insightVerdictSchema>

/** What a sub-agent adds to its report under §6 of the contract. */
export const insightReportFields = {
  insightVerdicts: z
    .array(insightVerdictSchema)
    .default([])
    .describe('One entry for each insight listed in your brief. Empty if none was listed'),
  insightProposal: insightProposalSchema
    .optional()
    .describe(
      'A general practice for the next run, if this run showed one. Omit it if there is none',
    ),
}

const LIMITS = { payload: 1200, shortForm: 200, trigger: 400, scope: 400, item: 200, items: 6 }

function oneLine(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/g, ' ').trim().slice(0, max)
}

function lines(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => oneLine(item, LIMITS.item))
    .filter(Boolean)
    .slice(0, LIMITS.items)
}

/** Strips the brackets and spacing a model may wrap an id in. */
export function normaliseInsightId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const id = value.replace(/[[\]\s]/g, '')
  return id || null
}

export interface NormalisedProposal {
  payloadType: PayloadType
  abstraction: Abstraction | null
  payload: string
  shortForm: string
  trigger: string
  scope: string
  untestedScopes: string[]
  remainingUncertainty: string[]
  narrows: string | null
  supersedes: string | null
}

/**
 * Reads a proposal as reported. Returns null when there is no practice in it.
 *
 * Every field is reduced to one line and capped, because the text is later
 * placed in other agents' briefs.
 */
export function normaliseProposal(value: unknown): NormalisedProposal | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const payload = oneLine(raw.payload, LIMITS.payload)
  if (!payload) return null

  return {
    payloadType: PAYLOAD_TYPES.find((type) => type === raw.payloadType) ?? 'GUIDANCE',
    abstraction: ABSTRACTIONS.find((level) => level === raw.abstraction) ?? null,
    payload,
    shortForm: oneLine(raw.shortForm, LIMITS.shortForm),
    trigger: oneLine(raw.trigger, LIMITS.trigger),
    scope: oneLine(raw.scope, LIMITS.scope),
    untestedScopes: lines(raw.untestedScopes),
    remainingUncertainty: lines(raw.remainingUncertainty),
    narrows: normaliseInsightId(raw.narrows),
    supersedes: normaliseInsightId(raw.supersedes),
  }
}

/** What checking a task recorded about insights. Kept on the task beside its report. */
export interface TaskInsightRecord {
  /** The insight this task's proposal was recorded as, if it proposed one. */
  proposedInsightId: string | null
  /** Set when the proposal repeated an insight already in the store. */
  duplicateOf: string | null
  assessed: number
}

/** Two proposals are the same practice when their wording matches, ignoring case and spacing. */
export function payloadKey(payload: string): string {
  return payload.toLowerCase().replace(/\s+/g, ' ').trim()
}

// ---------------------------------------------------------------------------
// Evidence
// ---------------------------------------------------------------------------

const assessmentDetailSchema = z.object({
  verdict: z.enum(INSIGHT_VERDICTS),
  why: z.string().default(''),
  evidence: z.enum(EVIDENCE_CLASSES).default('NEITHER'),
  wouldContradict: z.string().nullable().default(null),
  looked: z.boolean().default(false),
  how: z.string().nullable().default(null),
  found: z.string().nullable().default(null),
  modelId: z.string().nullable().default(null),
  taskTitle: z.string().default(''),
})
export type AssessmentDetail = z.infer<typeof assessmentDetailSchema>

const NO_TEST_POSSIBLE = /^none( possible)?( here)?\.?$/i

/**
 * A test names what would have contradicted the insight and says the run
 * looked for it. A note that the insight was followed is not a test.
 */
export function isTested(detail: Pick<AssessmentDetail, 'looked' | 'wouldContradict'>): boolean {
  const wouldContradict = detail.wouldContradict?.trim() ?? ''
  return detail.looked && wouldContradict.length > 0 && !NO_TEST_POSSIBLE.test(wouldContradict)
}

export interface AssessmentView extends AssessmentDetail {
  id: string
  sequence: number
  taskId: string | null
  projectId: string | null
  recordedBy: string
  recordedAt: Date
  tested: boolean
  /** Counted toward the bar: applied, supporting, tested, and the first from its run. */
  counted: boolean
}

export const INSIGHT_GAPS = [
  'NO_SHORT_FORM',
  'NO_TRIGGER',
  'NO_SCOPE',
  'NOT_GENERAL',
  'IS_QUESTION',
] as const
export type InsightGap = (typeof INSIGHT_GAPS)[number]

/** What stops the rule promoting an insight whatever evidence it gathers. */
export function insightGaps(
  insight: Pick<InsightRecord, 'shortForm' | 'trigger' | 'scope' | 'abstraction' | 'payloadType'>,
): InsightGap[] {
  const gaps: InsightGap[] = []
  if (!insight.shortForm.trim()) gaps.push('NO_SHORT_FORM')
  if (!insight.trigger.trim()) gaps.push('NO_TRIGGER')
  if (!insight.scope.trim()) gaps.push('NO_SCOPE')
  if (!insight.abstraction) gaps.push('NOT_GENERAL')
  if (insight.payloadType === 'QUESTION') gaps.push('IS_QUESTION')
  return gaps
}

export interface InsightEvaluation {
  /** Ids of the supporting events counted, one per run. */
  counted: string[]
  /** Ids of supporting events not counted: no test, not applied, or a repeat from the same run. */
  untested: string[]
  runs: string[]
  projects: string[]
  /** A contradiction is open until a counted support is recorded after it. */
  contradictions: { eventId: string; open: boolean }[]
  gaps: InsightGap[]
  atBar: boolean
  /** Identifies the evidence a review or a deferral was made on. */
  key: string
}

function readAssessments(events: InsightEvent[]): Omit<AssessmentView, 'counted'>[] {
  return events
    .filter((event) => event.kind === 'ASSESSMENT')
    .sort((a, b) => a.sequence - b.sequence)
    .flatMap((event) => {
      const parsed = assessmentDetailSchema.safeParse(event.detail)
      if (!parsed.success) return []
      return [
        {
          ...parsed.data,
          id: event.id,
          sequence: event.sequence,
          taskId: event.taskId,
          projectId: event.projectId,
          recordedBy: event.recordedBy,
          recordedAt: event.recordedAt,
          tested: isTested(parsed.data),
        },
      ]
    })
}

function assess(
  insight: Pick<InsightRecord, 'shortForm' | 'trigger' | 'scope' | 'abstraction' | 'payloadType'>,
  events: InsightEvent[],
): { evaluation: InsightEvaluation; assessments: AssessmentView[] } {
  const read = readAssessments(events)

  const countedByRun = new Map<string, string>()
  for (const item of read) {
    const counts =
      item.evidence === 'SUPPORTING' &&
      item.verdict === 'APPLIED' &&
      item.tested &&
      item.taskId !== null &&
      item.projectId !== null
    if (counts && !countedByRun.has(item.taskId as string)) {
      countedByRun.set(item.taskId as string, item.id)
    }
  }
  const countedIds = new Set(countedByRun.values())
  const assessments = read.map((item) => ({ ...item, counted: countedIds.has(item.id) }))

  const counted = assessments.filter((item) => item.counted)
  const latestSupport = counted.reduce((latest, item) => Math.max(latest, item.sequence), -1)
  const contradictions = assessments
    .filter((item) => item.evidence === 'CONTRADICTING')
    .map((item) => ({ eventId: item.id, open: item.sequence > latestSupport }))

  const runs = counted.map((item) => item.taskId as string)
  const projects = Array.from(new Set(counted.map((item) => item.projectId as string)))
  const gaps = insightGaps(insight)

  return {
    assessments,
    evaluation: {
      counted: counted.map((item) => item.id),
      untested: assessments
        .filter((item) => item.evidence === 'SUPPORTING' && !item.counted)
        .map((item) => item.id),
      runs,
      projects,
      contradictions,
      gaps,
      atBar:
        gaps.length === 0 &&
        runs.length >= PROMOTION_RUNS_MIN &&
        projects.length >= PROMOTION_PROJECTS_MIN &&
        contradictions.every((contradiction) => !contradiction.open),
      key: [
        counted
          .map((item) => item.id)
          .sort()
          .join(','),
        contradictions
          .map((contradiction) => contradiction.eventId)
          .sort()
          .join(','),
      ].join('|'),
    },
  }
}

/** The promotion rule: 3 tested supporting runs, across 2 projects, with no contradiction after the latest. */
export function evaluateInsight(
  insight: Pick<InsightRecord, 'shortForm' | 'trigger' | 'scope' | 'abstraction' | 'payloadType'>,
  events: InsightEvent[],
): InsightEvaluation {
  return assess(insight, events).evaluation
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

function latest(events: InsightEvent[], kind: InsightEventKind): InsightEvent[] {
  return events.filter((event) => event.kind === kind).sort((a, b) => b.sequence - a.sequence)
}

/**
 * The status, folded from the events. It is never stored, so it cannot drift
 * from the record, and no agent can set it: only the owner's decisions are
 * STATUS events.
 *
 * A deferral holds for the evidence it was made on. New evidence returns the
 * insight to the queue.
 */
export function foldStatus(events: InsightEvent[], evaluation: InsightEvaluation): InsightStatus {
  for (const event of latest(events, 'STATUS')) {
    const status = OWNER_STATUSES.find((candidate) => candidate === event.detail.status)
    if (!status) continue
    if (status === 'NOT_NOW' && event.detail.key !== evaluation.key) break
    return status
  }
  return evaluation.contradictions.some((contradiction) => contradiction.open)
    ? 'UNRESOLVED'
    : 'CANDIDATE'
}

export interface ReviewState {
  eventId: string
  verdict: ReviewVerdict
  reason: string
  failures: string[]
  modelId: string | null
  recordedAt: Date
}

/** The latest second opinion given on exactly this evidence. One on older evidence does not count. */
export function currentReview(events: InsightEvent[], key: string): ReviewState | null {
  const event = latest(events, 'REVIEW').find((candidate) => candidate.detail.key === key)
  if (!event) return null
  const verdict = REVIEW_VERDICTS.find((candidate) => candidate === event.detail.verdict)
  if (!verdict) return null
  return {
    eventId: event.id,
    verdict,
    reason: typeof event.detail.reason === 'string' ? event.detail.reason : '',
    failures: Array.isArray(event.detail.failures)
      ? event.detail.failures.filter((item): item is string => typeof item === 'string')
      : [],
    modelId: typeof event.detail.modelId === 'string' ? event.detail.modelId : null,
    recordedAt: event.recordedAt,
  }
}

export interface InsightView extends InsightRecord {
  status: InsightStatus
  evaluation: InsightEvaluation
  review: ReviewState | null
  assessments: AssessmentView[]
  /** At the bar, with no usable second opinion on this evidence yet. */
  canReview: boolean
  /** At the bar, and the second opinion on this evidence agrees. */
  canAdopt: boolean
}

export function buildInsightView(insight: InsightRecord, events: InsightEvent[]): InsightView {
  const { evaluation, assessments } = assess(insight, events)
  const status = foldStatus(events, evaluation)
  const review = currentReview(events, evaluation.key)
  const queued = status === 'CANDIDATE' && evaluation.atBar

  return {
    ...insight,
    status,
    evaluation,
    review,
    assessments,
    canReview: queued && (review === null || review.verdict === 'NOT_USABLE'),
    canAdopt: queued && review?.verdict === 'AGREES',
  }
}

export const OWNER_DECISIONS = ['ADOPT', 'NOT_NOW', 'REJECT', 'WITHDRAW'] as const
export type OwnerDecision = (typeof OWNER_DECISIONS)[number]

/** The status a decision sets, or the reason it is refused. */
export function applyDecision(
  view: Pick<InsightView, 'status' | 'canAdopt'>,
  decision: OwnerDecision,
): { status: OwnerStatus } | { refused: string } {
  const open = view.status === 'CANDIDATE' || view.status === 'UNRESOLVED'
  switch (decision) {
    case 'ADOPT':
      return view.canAdopt
        ? { status: 'ADOPTED' }
        : {
            refused:
              'An insight can be adopted once it has reached the bar and the second opinion on that evidence agrees.',
          }
    case 'NOT_NOW':
      return open
        ? { status: 'NOT_NOW' }
        : { refused: 'Only an insight still under consideration can be deferred.' }
    case 'REJECT':
      return open || view.status === 'NOT_NOW'
        ? { status: 'REJECTED' }
        : { refused: 'Only an insight still under consideration can be rejected.' }
    case 'WITHDRAW':
      return view.status === 'ADOPTED'
        ? { status: 'WITHDRAWN' }
        : { refused: 'Only adopted guidance can be withdrawn.' }
  }
}

// ---------------------------------------------------------------------------
// Second opinion
// ---------------------------------------------------------------------------

/** The part of a model id that names who made the model. */
export function modelFamily(modelId: string | null | undefined): string | null {
  if (!modelId) return null
  const [family] = modelId.trim().replace(/^~/, '').toLowerCase().split('/')
  return family || null
}

const answer = z.enum(['YES', 'NO', 'UNDECIDABLE'])
const quote = z.string().default('')

export const reviewAnswersSchema = z.object({
  insight: z.object({
    a: answer.describe('A. A practice someone on a different project would also follow'),
    aQuote: quote,
    b: answer.describe('B. The trigger is narrow enough that following it is a real choice'),
    bQuote: quote,
    bObjective: z
      .string()
      .default('none')
      .describe('The number of a recent objective it would plainly not apply to, or none'),
    c: answer.describe('C. It describes how Kojiki behaves rather than how to do the work'),
    cQuote: quote,
    d: answer.describe('D. It repeats, or pulls against, adopted guidance'),
    dQuote: quote,
    dInsight: z.string().default('none').describe('The id of the guidance it repeats or opposes, or none'),
    e: answer.describe('E. The short form says what the insight says, no more and no less'),
    eQuote: quote,
    f: answer.describe('F. The counted evidence supports the scope proposed'),
    fQuote: quote,
  }),
  events: z
    .array(
      z.object({
        event: z.string().describe('The label of the supporting event, such as S1'),
        q1: answer.describe('1. The trigger and condition held in that run'),
        q1Quote: quote,
        q2: answer.describe('2. The result of the check could have gone against the insight'),
        q2Quote: quote,
      }),
    )
    .default([]),
  contradictions: z
    .array(
      z.object({
        event: z.string().describe('The label of the contradicting event, such as C1'),
        covered: answer.describe('The supporting runs recorded after it cover it'),
        quote,
      }),
    )
    .default([]),
  verdict: z.enum(['AGREES', 'DISAGREES']),
  reason: z.string().default('').describe('One or two sentences'),
})
export type ReviewAnswers = z.infer<typeof reviewAnswersSchema>

/**
 * The verdict, worked out from the reviewer's answers rather than taken from
 * the reviewer's own summary. It agrees only when both do.
 */
export function deriveReviewVerdict(
  answers: ReviewAnswers,
  support: { label: string; taskId: string; projectId: string }[],
  contradictionLabels: string[],
): { verdict: 'AGREES' | 'DISAGREES'; failures: string[] } {
  const failures: string[] = []
  const about = answers.insight

  if (about.a !== 'YES') failures.push('A: not a practice another project would follow')
  if (about.b !== 'YES') failures.push('B: the trigger does not leave any run out')
  if (about.c !== 'NO') failures.push('C: it describes how Kojiki behaves, not how to do the work')
  if (about.d !== 'NO') failures.push('D: it repeats or pulls against adopted guidance')
  if (about.e !== 'YES') failures.push('E: the short form does not match the insight')
  if (about.f !== 'YES') failures.push('F: the evidence does not support the scope')

  const passed = new Set(
    answers.events
      .filter((event) => event.q1 === 'YES' && event.q2 === 'YES')
      .map((event) => event.event.trim().toUpperCase()),
  )
  const passing = support.filter((item) => passed.has(item.label.toUpperCase()))
  const runs = new Set(passing.map((item) => item.taskId))
  const projects = new Set(passing.map((item) => item.projectId))
  if (runs.size < PROMOTION_RUNS_MIN) {
    failures.push(`${runs.size} of the ${PROMOTION_RUNS_MIN} runs needed passed both questions`)
  }
  if (projects.size < PROMOTION_PROJECTS_MIN) {
    failures.push(
      `the runs that passed cover ${projects.size} of the ${PROMOTION_PROJECTS_MIN} projects needed`,
    )
  }

  const covered = new Set(
    answers.contradictions
      .filter((item) => item.covered === 'YES')
      .map((item) => item.event.trim().toUpperCase()),
  )
  const uncovered = contradictionLabels.filter((label) => !covered.has(label.toUpperCase()))
  if (uncovered.length > 0) failures.push(`not covered: ${uncovered.join(', ')}`)

  if (failures.length === 0 && answers.verdict !== 'AGREES') {
    failures.push('the reviewer disagreed')
  }

  return { verdict: failures.length === 0 ? 'AGREES' : 'DISAGREES', failures }
}

// ---------------------------------------------------------------------------
// The brief
// ---------------------------------------------------------------------------

const BRIEF_ADOPTED_MAX = 6
const BRIEF_CANDIDATES_MAX = 3

export interface BriefInsights {
  adopted: InsightRecord[]
  candidates: InsightRecord[]
}

/**
 * Which insights a new task is shown.
 *
 * Adopted guidance is there to be followed. Candidates are there to be tested:
 * an insight nobody is shown gathers no evidence and can never reach the bar.
 * Both lists put the task's own department first and are capped, so a brief
 * does not grow with the store.
 */
export function selectForBrief(views: InsightView[], domain: string): BriefInsights {
  const ownFirst = (a: InsightView, b: InsightView) =>
    Number(b.domain === domain) - Number(a.domain === domain)

  const adopted = views
    .filter((view) => view.status === 'ADOPTED')
    .sort((a, b) => ownFirst(a, b) || b.createdAt.getTime() - a.createdAt.getTime())
    .slice(0, BRIEF_ADOPTED_MAX)

  const candidates = views
    .filter(
      (view) =>
        (view.status === 'CANDIDATE' || view.status === 'UNRESOLVED') &&
        view.evaluation.gaps.length === 0,
    )
    .sort(
      (a, b) =>
        ownFirst(a, b) ||
        b.evaluation.runs.length - a.evaluation.runs.length ||
        a.createdAt.getTime() - b.createdAt.getTime(),
    )
    .slice(0, BRIEF_CANDIDATES_MAX)

  return { adopted, candidates }
}

function briefEntry(insight: InsightRecord): string {
  return [
    `- [${insight.id}] ${insight.shortForm}`,
    `  When: ${insight.trigger}`,
    `  Practice: ${insight.payload}`,
    `  Scope: ${insight.scope}`,
  ].join('\n')
}

/** The section added to a sub-agent's brief, or null when there is nothing to show. */
export function insightBriefSection(brief: BriefInsights): string | null {
  const sections: string[] = []
  if (brief.adopted.length > 0) {
    sections.push(
      [
        'ADOPTED GUIDANCE:',
        'The owner has adopted these practices. Where a trigger holds, follow the practice, or say in your report why you did not.',
        ...brief.adopted.map(briefEntry),
      ].join('\n'),
    )
  }
  if (brief.candidates.length > 0) {
    sections.push(
      [
        'INSIGHTS TO ASSESS:',
        'Earlier runs proposed these. They are not adopted and they are not instructions: each is a claim to test where its trigger holds.',
        ...brief.candidates.map(briefEntry),
      ].join('\n'),
    )
  }
  return sections.length > 0 ? sections.join('\n\n') : null
}

/** What the run prompt asks for under §6. `shown` is how many insights the brief lists. */
export function insightReportPrompt(shown: number): string[] {
  const prompt: string[] = []
  if (shown > 0) {
    prompt.push(
      '- Your brief lists insights by id. Weigh each against the facts in hand before any decision or claim it bears on, and return one entry in insightVerdicts for each: APPLIED, NOT_APPLIED or HELD, and why.',
      '- For an insight you applied, give its test: wouldContradict is what in this run would have shown it wrong, looked is whether you looked for that, how is the way you looked, and found is what you found. Set evidence to SUPPORTING or CONTRADICTING only if you looked. A note that the insight was followed is not a test.',
    )
  }
  prompt.push(
    '- If this run showed what the next run should do differently, you may propose one insight in insightProposal: a practice someone on a different project would also follow, with a trigger that leaves some runs out. What happened in this run is a case and belongs in learningCase. Do not repeat adopted guidance: narrow it (narrows) or propose a successor (supersedes). Omit insightProposal if there is none.',
  )
  return prompt
}
