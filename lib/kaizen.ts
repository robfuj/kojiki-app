import { and, eq } from 'drizzle-orm'
import { db } from '@/lib/db'
import { kaizenExperiences, kaizenLearningCases, subAgentTasks } from '@/lib/db/schema'
import {
  completeChain,
  findChainByDispatch,
  recordCausalNode,
  recordLearning,
} from '@/lib/engine/causal'
import { KAIZEN_CLASSES, kaizenClassEscalates, type KaizenClass } from '@/lib/schemas/governance'
import { appendSentinelEntry } from '@/lib/sentinel'

/**
 * KAIZEN — the PDCA loop driving stages 7 (OUTCOME) and 8 (LEARNING).
 *
 * The point of this layer is that reabsorption is evidence-based. A department
 * head does not fold a sub-agent's work into the OKR tree because the sub-agent
 * said it finished; it folds it in because Check compared actuals against the
 * criteria the head committed to during Plan, before the work started.
 *
 * The detail that shapes the whole design: the verdict has three states, not two.
 * `LEARNING` is a failure that produced a learning case worth carrying forward.
 * Upstream validators promote learning rather than merely rejecting, so a missed
 * target that taught the department something is a different outcome from a
 * missed target that taught it nothing — and only the first should still be
 * allowed to propose an OKR node.
 */

export type ComparisonOperator = 'gte' | 'lte' | 'gt' | 'lt' | 'eq'

/** One measurable commitment made during Plan. */
export interface SuccessCriterion {
  metric: string
  target: number
  operator: ComparisonOperator
  /** Relative importance, used to weight the outcome score. */
  weight: number
  unit?: string
}

/**
 * A hard constraint. Breaching a guardrail fails the attempt outright regardless
 * of how well the weighted criteria scored — a target hit by unacceptable means
 * is not a success.
 */
export interface Guardrail {
  metric: string
  limit: number
  operator: 'lte' | 'gte'
  note?: string
}

export type ValidationResult = 'PASS' | 'FAIL' | 'LEARNING'

export interface CriterionOutcome {
  metric: string
  target: number
  actual: number | null
  operator: ComparisonOperator
  weight: number
  met: boolean
  /** True when no actual was reported, so the criterion could not be judged. */
  unmeasured: boolean
}

export interface GuardrailBreach {
  metric: string
  limit: number
  actual: number
  note?: string
}

export interface CheckOutcome {
  result: ValidationResult
  /** Weighted attainment across criteria, 0-100. */
  score: number
  criteria: CriterionOutcome[]
  breaches: GuardrailBreach[]
  /** Populated for LEARNING: what the attempt taught the department. */
  learningCase: string | null
  /**
   * Which of the 14 error classes this failure belongs to, when the caller
   * classified it. Always null on a PASS — a check that met its criteria had no
   * error to classify, and carrying a class anyway would make the taxonomy
   * meaningless.
   */
  errorClass: KaizenClass | null
  /**
   * Whether the class means the system is wrong rather than the run being
   * unlucky. An escalating finding is a governance matter, not a retry.
   */
  escalates: boolean
}

/**
 * Attaches a classification to a verdict.
 *
 * A PASS discards its class. That rule is what keeps the taxonomy honest: if a
 * passing check could still be labelled L3, the class would stop meaning
 * "something is wrong here" and become decoration.
 */
function classify(
  result: ValidationResult,
  errorClass: KaizenClass | null | undefined,
): { errorClass: KaizenClass | null; escalates: boolean } {
  if (result === 'PASS') return { errorClass: null, escalates: false }
  const classified = errorClass ?? null
  return {
    errorClass: classified,
    escalates: classified !== null && kaizenClassEscalates(classified),
  }
}

/** Weighted score below which an attempt cannot pass. */
const PASS_THRESHOLD = 80

function compare(actual: number, operator: ComparisonOperator, target: number) {
  switch (operator) {
    case 'gte':
      return actual >= target
    case 'lte':
      return actual <= target
    case 'gt':
      return actual > target
    case 'lt':
      return actual < target
    case 'eq':
      return actual === target
  }
}

/**
 * Check — compares Do's actuals against Plan's criteria and runs the guardrails.
 *
 * `learningCase` is what separates LEARNING from FAIL. Both are below threshold;
 * only LEARNING produced something reusable. Callers pass it when the attempt
 * yielded an insight, and the verdict follows from that rather than from a
 * separate judgement call.
 *
 * `errorClass` is orthogonal to the verdict and deliberately does not change it.
 * Naming a class does not promote a FAIL to a LEARNING — that would let an agent
 * earn a passing-ish verdict just by labelling its failure. What the class does
 * is decide what happens next: an escalating class (L3 governance gap, L4 data
 * integrity, L8 identity mismatch, L9 deadlock, L12 framing, L13 OKR) means the
 * system itself is wrong and the finding goes to NEURAXIS, while the rest are
 * retry-shaped. A FAIL can therefore still be an escalating finding.
 */
export function runCheck(input: {
  criteria: SuccessCriterion[]
  guardrails: Guardrail[]
  actuals: Record<string, number>
  learningCase?: string | null
  errorClass?: KaizenClass | null
}): CheckOutcome {
  const { criteria, guardrails, actuals } = input
  const learningCase = input.learningCase?.trim() || null

  const evaluated: CriterionOutcome[] = criteria.map((criterion) => {
    const actual = actuals[criterion.metric]
    const unmeasured = typeof actual !== 'number' || Number.isNaN(actual)
    return {
      metric: criterion.metric,
      target: criterion.target,
      actual: unmeasured ? null : actual,
      operator: criterion.operator,
      weight: criterion.weight,
      met: unmeasured ? false : compare(actual, criterion.operator, criterion.target),
      unmeasured,
    }
  })

  const breaches: GuardrailBreach[] = guardrails.flatMap((guardrail) => {
    const actual = actuals[guardrail.metric]
    if (typeof actual !== 'number' || Number.isNaN(actual)) return []
    const breached =
      guardrail.operator === 'lte' ? actual > guardrail.limit : actual < guardrail.limit
    return breached
      ? [{ metric: guardrail.metric, limit: guardrail.limit, actual, note: guardrail.note }]
      : []
  })

  const totalWeight = evaluated.reduce((sum, c) => sum + c.weight, 0)
  const earnedWeight = evaluated.reduce((sum, c) => sum + (c.met ? c.weight : 0), 0)
  const score = totalWeight > 0 ? Math.round((earnedWeight / totalWeight) * 100) : 0

  // A guardrail breach is a hard fail: the means disqualify the result, and no
  // amount of learning redeems it. The classification survives, because a breach
  // is exactly the kind of failure worth classifying.
  if (breaches.length > 0) {
    return {
      result: 'FAIL',
      score,
      criteria: evaluated,
      breaches,
      learningCase: null,
      ...classify('FAIL', input.errorClass),
    }
  }

  if (score >= PASS_THRESHOLD) {
    return {
      result: 'PASS',
      score,
      criteria: evaluated,
      breaches,
      learningCase: null,
      ...classify('PASS', input.errorClass),
    }
  }

  // Below threshold. The attempt still counts if it taught the department
  // something it can reuse — that is LEARNING, not FAIL.
  const result: ValidationResult = learningCase ? 'LEARNING' : 'FAIL'
  return {
    result,
    score,
    criteria: evaluated,
    breaches,
    learningCase,
    ...classify(result, input.errorClass),
  }
}

/** Renders a Check outcome as prose for prompts and the activity feed. */
export function describeCheck(outcome: CheckOutcome): string {
  const lines = outcome.criteria.map((criterion) => {
    const actual = criterion.unmeasured ? 'unmeasured' : String(criterion.actual)
    const mark = criterion.met ? 'met' : 'missed'
    return `- ${criterion.metric}: ${actual} vs ${criterion.operator} ${criterion.target} (${mark})`
  })

  const header = `Kaizen Check: ${outcome.result} (outcome score ${outcome.score}/100)`
  const breachLine =
    outcome.breaches.length > 0
      ? `\nGuardrail breaches:\n${outcome.breaches
          .map((b) => `- ${b.metric}: ${b.actual} beyond limit ${b.limit}`)
          .join('\n')}`
      : ''
  const learningLine = outcome.learningCase
    ? `\nLearning case: ${outcome.learningCase}`
    : ''

  return `${header}\n${lines.join('\n')}${breachLine}${learningLine}`
}

export interface PersistCheckInput {
  userId: string
  projectId: string
  taskId: string
  outcome: CheckOutcome
  /** The agent whose attempt this was, for attribution in the ledger. */
  agentKey: string
  agentTitle: string
  objectiveId: string
}

/**
 * Persists a Check verdict onto its task and seals it into SENTINEL.
 *
 * Sealing matters here specifically: the verdict is the evidence a later
 * reabsorption rests on, so it must not be restatable after the fact.
 */
export async function persistCheck(input: PersistCheckInput) {
  const { taskId, outcome, userId, projectId, agentKey, agentTitle, objectiveId } = input

  await db
    .update(subAgentTasks)
    .set({
      actuals: outcome.criteria.reduce<Record<string, number>>((acc, criterion) => {
        if (criterion.actual !== null) acc[criterion.metric] = criterion.actual
        return acc
      }, {}),
      validationResult: outcome.result,
      outcomeScore: outcome.score,
      guardrailBreaches: outcome.breaches,
      checkedAt: new Date(),
      status: outcome.result === 'PASS' ? 'verified' : 'checked',
      updatedAt: new Date(),
    })
    .where(eq(subAgentTasks.id, taskId))

  const entry = await appendSentinelEntry({
    userId,
    projectId,
    entryType: 'kaizen_checked',
    subjectKey: agentKey,
    subjectTitle: agentTitle,
    signer: 'kaizen',
    objectiveId,
    payloadRef: taskId,
    payload: {
      taskId,
      result: outcome.result,
      score: outcome.score,
      criteria: outcome.criteria,
      breaches: outcome.breaches,
      learningCase: outcome.learningCase,
      errorClass: outcome.errorClass,
      escalates: outcome.escalates,
    },
  })

  const learningCase = await persistLearningCase({
    userId,
    projectId,
    taskId,
    objectiveId,
    outcome,
    agentKey,
    agentTitle,
    checkEntryId: entry.id,
  })

  return { entry, outcome, learningCase }
}

/**
 * Keeps the classified failures worth keeping.
 *
 * Two conditions, either of which is enough: the attempt produced a reusable
 * insight, or its class means the system is wrong rather than the run being
 * unlucky. An unclassified FAIL that taught nothing is not stored — the check
 * row already records it, and filling this table with undifferentiated failures
 * would bury the cases that actually change behaviour.
 *
 * The row is sealed separately from the check so the insight outlives the task:
 * a task can be retried or pruned, but what it taught the department should not
 * disappear with it.
 */
async function persistLearningCase(input: {
  userId: string
  projectId: string
  taskId: string
  objectiveId: string
  outcome: CheckOutcome
  agentKey: string
  agentTitle: string
  checkEntryId: string
}): Promise<string | null> {
  const { userId, projectId, taskId, objectiveId, outcome, agentKey, agentTitle } =
    input

  if (outcome.errorClass === null) return null
  if (!outcome.learningCase && !outcome.escalates) return null

  // The breach carries the numbers, so the root cause records what was exceeded
  // and by how much rather than just naming a metric.
  const breached = outcome.breaches
    .map((breach) => `${breach.metric} ${breach.actual} vs limit ${breach.limit}`)
    .join('; ')
  const symptom =
    outcome.learningCase ??
    `${outcome.result} at ${outcome.score.toFixed(1)}%` +
      (breached ? `, guardrails breached: ${breached}` : '')

  const id = crypto.randomUUID()

  await db.insert(kaizenLearningCases).values({
    id,
    userId,
    projectId,
    errorClass: outcome.errorClass,
    taskId,
    symptom,
    rootCause: breached || null,
    resolution: null,
    reusableInsight: outcome.learningCase,
    verdict: outcome.result,
  })

  await appendSentinelEntry({
    userId,
    projectId,
    entryType: 'learning_captured',
    subjectKey: agentKey,
    subjectTitle: agentTitle,
    signer: 'kaizen',
    objectiveId,
    payloadRef: id,
    payload: {
      caseId: id,
      taskId,
      errorClass: outcome.errorClass,
      escalates: outcome.escalates,
      verdict: outcome.result,
      symptom,
      reusableInsight: outcome.learningCase,
      checkEntryId: input.checkEntryId,
    },
  })

  return id
}

export interface RecordExperienceInput {
  userId: string
  projectId: string
  objectiveId?: string | null
  taskId?: string | null
  agentKey: string
  agentTitle: string
  hypothesis: string
  action: string
  expected: string
  observed: string
  errorClass: string
  escalationLayer: string
  redefinition?: string | null
  supersedes?: string | null
  reason?: string | null
  insight?: string | null
  reusable?: boolean
}

/**
 * Act — records the causal trace of one attempt.
 *
 * This is the corpus the Neuraxis governance gate counts as corroboration. An
 * agent cannot manufacture authority by asserting it has earned more; the gate
 * counts distinct sealed experiences, and each one is a hypothesis/action/
 * expected/observed trace written at the time the attempt happened.
 */
export async function recordExperience(input: RecordExperienceInput) {
  const id = crypto.randomUUID()

  const entry = await appendSentinelEntry({
    userId: input.userId,
    projectId: input.projectId,
    entryType: 'experience_recorded',
    subjectKey: input.agentKey,
    subjectTitle: input.agentTitle,
    signer: 'kaizen',
    objectiveId: input.objectiveId ?? null,
    payloadRef: id,
    payload: {
      experienceId: id,
      taskId: input.taskId ?? null,
      hypothesis: input.hypothesis,
      action: input.action,
      expected: input.expected,
      observed: input.observed,
      errorClass: input.errorClass,
      escalationLayer: input.escalationLayer,
      redefinition: input.redefinition ?? null,
      insight: input.insight ?? null,
      reusable: input.reusable ?? false,
    },
  })

  await db.insert(kaizenExperiences).values({
    id,
    userId: input.userId,
    projectId: input.projectId,
    objectiveId: input.objectiveId ?? null,
    taskId: input.taskId ?? null,
    agentKey: input.agentKey,
    agentTitle: input.agentTitle,
    hypothesis: input.hypothesis,
    action: input.action,
    expected: input.expected,
    observed: input.observed,
    errorClass: input.errorClass,
    escalationLayer: input.escalationLayer,
    redefinition: input.redefinition ?? null,
    supersedes: input.supersedes ?? null,
    reason: input.reason ?? null,
    insight: input.insight ?? null,
    reusable: input.reusable ?? false,
    sentinelEntryId: entry.id,
  })

  // The synapsis learning record: this experience as one JSONB cycle entry, and
  // the closing node of the task's causal chain when there is one.
  await recordLearning({
    userId: input.userId,
    projectId: input.projectId,
    learningId: id,
    experiences: [
      {
        experienceId: id,
        hypothesis: input.hypothesis,
        action: input.action,
        expected: input.expected,
        observed: input.observed,
      },
    ],
    patterns: input.errorClass ? [input.errorClass] : [],
    reusableInsights: input.reusable && input.insight ? [input.insight] : [],
    redefinitions: input.redefinition ? { redefinition: input.redefinition } : {},
    confidence: 'medium',
    kaizenIteration: 1,
  })

  if (input.taskId) {
    const chain = await findChainByDispatch(input.userId, input.taskId)
    if (chain) {
      await recordCausalNode({
        userId: input.userId,
        chainId: chain.id,
        stage: 'learn',
        artifactType: 'learning',
        artifactId: id,
        agentId: input.agentKey,
        content: {
          hypothesis: input.hypothesis,
          insight: input.insight ?? null,
          reusable: input.reusable,
        },
      })
      await completeChain({
        userId: input.userId,
        chainId: chain.id,
        finalLearningId: id,
      })
    }
  }

  return { id, entry }
}

/** Distinct sealed experiences for an agent — the gate's corroboration count. */
export async function countCorroboratingExperiences(
  projectId: string,
  agentKey: string,
  errorClass: string,
): Promise<number> {
  const matching = await db
    .select({ id: kaizenExperiences.id })
    .from(kaizenExperiences)
    .where(
      and(
        eq(kaizenExperiences.projectId, projectId),
        eq(kaizenExperiences.agentKey, agentKey),
        eq(kaizenExperiences.errorClass, errorClass),
      ),
    )

  return new Set(matching.map((row) => row.id)).size
}
