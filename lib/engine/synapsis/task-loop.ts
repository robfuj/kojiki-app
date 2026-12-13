import { and, eq } from 'drizzle-orm'
import { db } from '@/lib/db'
import { subAgentTasks, synapsisOutcomes } from '@/lib/db/schema'
import {
  CLOSE_STATUSES,
  parseFrame,
  type Claim,
  type ClaimVerification,
  type CloseStatus,
  type EvidenceItem,
  type PremiseCheck,
} from '@/lib/contract'
import type { Guardrail, SuccessCriterion, ValidationResult } from '@/lib/kaizen'
import { stageId } from './core'
import { frameProblem, gatherEvidence, interpret } from './frame'
import { produceOutput, strategise } from './decide'
import { integrateLearning, recordOutcome } from './close'

/**
 * Maps the task lifecycle onto the seven stages:
 *
 *   dispatch -> frame
 *   run      -> evidence, interpret, strategise, output
 *   check    -> outcome
 *   escalate or reabsorb -> learn
 *
 * The ids of the stages a task has recorded are kept on the task, so each step
 * continues the same problem rather than opening a new one.
 */

type TaskRow = typeof subAgentTasks.$inferSelect

export interface TaskSynapsisRefs {
  problemId?: string
  findingIds?: string[]
  interpretationId?: string
  strategyId?: string
  outputId?: string
  outcomeId?: string
  learningId?: string
}

export function parseTaskRefs(value: unknown): TaskSynapsisRefs {
  if (!value || typeof value !== 'object') return {}
  const raw = value as Record<string, unknown>
  const text = (key: string) => (typeof raw[key] === 'string' ? (raw[key] as string) : undefined)
  return {
    problemId: text('problemId'),
    findingIds: Array.isArray(raw.findingIds)
      ? raw.findingIds.filter((id): id is string => typeof id === 'string')
      : undefined,
    interpretationId: text('interpretationId'),
    strategyId: text('strategyId'),
    outputId: text('outputId'),
    outcomeId: text('outcomeId'),
    learningId: text('learningId'),
  }
}

async function saveRefs(task: TaskRow, refs: TaskSynapsisRefs): Promise<TaskSynapsisRefs> {
  await db
    .update(subAgentTasks)
    .set({ synapsisRefs: refs })
    .where(and(eq(subAgentTasks.id, task.id), eq(subAgentTasks.userId, task.userId)))
  return refs
}

function subAgentOf(task: TaskRow): string {
  return `${task.parentSpecialistKey}/${task.subAgentKey}`
}

function stageContext(task: TaskRow, problemId: string, actor: string) {
  return {
    userId: task.userId,
    projectId: task.projectId,
    objectiveId: task.objectiveId,
    problemId,
    actor,
  }
}

function criteriaText(task: TaskRow): string[] {
  return (task.successCriteria as SuccessCriterion[]).map(
    (criterion) => `${criterion.metric} ${criterion.operator} ${criterion.target}`,
  )
}

function guardrailText(task: TaskRow): string[] {
  return (task.guardrails as Guardrail[]).map(
    (guardrail) => `${guardrail.metric} ${guardrail.operator} ${guardrail.limit}`,
  )
}

/**
 * Frames the task's problem, once. Returns null for a task with no stored
 * frame: the engine refuses a problem without a premise, so such a task stays
 * outside it.
 */
export async function frameTask(task: TaskRow): Promise<TaskSynapsisRefs | null> {
  const refs = parseTaskRefs(task.synapsisRefs)
  if (refs.problemId) return refs

  const frame = parseFrame(task.frame)
  if (!frame || !frame.premise.trim() || !frame.cheapestTest.trim()) return null

  const title = task.title.trim().slice(0, 200)
  const criteria = criteriaText(task)

  const framed = await frameProblem({
    userId: task.userId,
    projectId: task.projectId,
    objectiveId: task.objectiveId,
    actor: task.parentSpecialistKey,
    dispatchId: task.id,
    framing: {
      problemId: stageId('P'),
      title: title.length >= 3 ? title : `Task: ${title}`,
      description: frame.objectiveAsRead.trim() || title,
      successCriteria: criteria.length > 0 ? criteria : ['No success criteria were recorded'],
      constraints: guardrailText(task),
      // The framing schema requires a class. A dispatched task has not failed,
      // so it carries the lowest one until an escalation names the real class.
      kaizenClassification: 'L0',
      departments: [task.parentSpecialistKey],
      owner: `${task.parentSpecialistKey}.Head`,
    },
    context: {
      taskId: task.id,
      subAgentKey: task.subAgentKey,
      objectiveAsRead: frame.objectiveAsRead,
    },
    premise: frame.premise,
    cheapestTest: frame.cheapestTest,
    assumptions: frame.assumptions,
    unknowns: frame.unknowns,
  })

  return saveRefs(task, { problemId: framed.problemId })
}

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

async function recordFinding(
  context: ReturnType<typeof stageContext>,
  item: EvidenceItem,
  confidenceWhenRead: 'high' | 'medium',
): Promise<string> {
  const read = item.retrievalState === 'RETRIEVED_AND_READ'
  const finding = await gatherEvidence({
    ...context,
    question: item.question,
    answer: item.answer,
    source: item.source,
    confidence: read ? confidenceWhenRead : 'low',
    retrievalState: item.retrievalState,
    coverageLimits: read ? [] : [item.retrievalState],
  })
  return finding.findingId
}

export interface TaskRunReport {
  resultSummary: string
  actuals: Record<string, number>
  progress?: number
  evidence?: EvidenceItem[]
  approach?: string | null
}

/**
 * Records what a run produced: its evidence, the reading of it, the approach
 * taken and the output. A re-run records these again and replaces the stored
 * ids, so the outcome is scored against the latest run only.
 */
export async function recordTaskRun(
  task: TaskRow,
  report: TaskRunReport,
): Promise<TaskSynapsisRefs | null> {
  const framed = await frameTask(task)
  if (!framed?.problemId) return null

  const problemId = framed.problemId
  const context = stageContext(task, problemId, subAgentOf(task))

  const evidence = runEvidence(task.title, report.evidence)

  // Sequential: each stage is sealed into the ledger, which is a hash chain.
  const findingIds: string[] = []
  for (const item of evidence) {
    findingIds.push(await recordFinding(context, item, 'medium'))
  }

  const confidence = evidence.some((item) => item.retrievalState === 'RETRIEVED_AND_READ')
    ? 'medium'
    : 'low'

  const interpretation = await interpret({
    ...context,
    synthesis: report.resultSummary,
    confidence,
    findingRefs: findingIds,
  })

  const strategy = await strategise({
    ...context,
    interpretationRef: interpretation.interpretationId,
    objective: task.title,
    rationale: report.approach?.trim() || 'No approach was reported.',
    successCriteria: criteriaText(task),
    escalationConditions: guardrailText(task),
  })

  const output = await produceOutput({
    ...context,
    strategyId: strategy.strategyId,
    content: {
      resultSummary: report.resultSummary,
      actuals: report.actuals,
      progress: report.progress ?? null,
    },
    measurementWindow: { days: task.measurementWindowDays },
    confidence,
  })

  return saveRefs(task, {
    problemId,
    findingIds,
    interpretationId: interpretation.interpretationId,
    strategyId: strategy.strategyId,
    outputId: output.outputId,
  })
}

export interface TaskCheckInput {
  verdict: ValidationResult
  score: number
  breaches: string[]
  actuals: Record<string, number>
  premiseCheck: PremiseCheck | null
  claims: Claim[]
  unknowns: string[]
  blockedBy: string | null
  /**
   * What the system read for this check. Recorded after the run's findings, in
   * this order, so a claim made from a reading cites the position after them.
   */
  measuredEvidence?: EvidenceItem[]
  /** Positions in `claims`, counted from 0, that a reading replaced, with the reason. */
  supersededClaims?: Record<number, string>
}

export interface TaskClose {
  closeStatus: CloseStatus
  closeReason: string
  verifications: ClaimVerification[]
  refs: TaskSynapsisRefs
}

function storedReport(task: TaskRow): TaskRunReport {
  const result = (task.result ?? {}) as {
    actuals?: Record<string, number>
    evidence?: EvidenceItem[]
    approach?: string | null
  }
  return {
    resultSummary: task.resultSummary ?? task.title,
    actuals: result.actuals ?? {},
    progress: task.progress,
    evidence: result.evidence,
    approach: result.approach,
  }
}

async function readClose(task: TaskRow, refs: TaskSynapsisRefs): Promise<TaskClose | null> {
  if (!refs.outcomeId) return null
  const [row] = await db
    .select({ closeStatus: synapsisOutcomes.closeStatus, evaluations: synapsisOutcomes.evaluations })
    .from(synapsisOutcomes)
    .where(
      and(
        eq(synapsisOutcomes.outcomeId, refs.outcomeId),
        eq(synapsisOutcomes.userId, task.userId),
      ),
    )
    .limit(1)

  const closeStatus = CLOSE_STATUSES.find((status) => status === row?.closeStatus)
  if (!closeStatus) return null

  const evaluations = (row.evaluations ?? {}) as {
    closeReason?: string
    claimVerifications?: ClaimVerification[]
  }
  return {
    closeStatus,
    closeReason: evaluations.closeReason ?? '',
    verifications: evaluations.claimVerifications ?? [],
    refs,
  }
}

/**
 * Records the outcome and returns the close status the engine derived.
 *
 * A task reported before the task loop existed has its run stages recorded
 * here first, from the stored report. Returns null for a task outside the
 * engine (no stored frame).
 */
export async function recordTaskCheck(
  task: TaskRow,
  input: TaskCheckInput,
): Promise<TaskClose | null> {
  let refs = parseTaskRefs(task.synapsisRefs)
  if (!refs.outputId) {
    const backfilled = await recordTaskRun(task, storedReport(task))
    if (!backfilled) return null
    refs = backfilled
  }
  if (!refs.problemId || !refs.outputId) return null

  // Present only when an earlier check recorded the outcome and then failed
  // before the task was updated; the recorded outcome stands.
  const recorded = await readClose(task, refs)
  if (recorded) return recorded

  const measuredIds: string[] = []
  const measuredContext = stageContext(task, refs.problemId, 'measurement')
  for (const item of input.measuredEvidence ?? []) {
    measuredIds.push(await recordFinding(measuredContext, item, 'high'))
  }
  // Left as it was when nothing was read: an absent list has its own meaning
  // to the outcome stage, which an empty one would change.
  const findingIds =
    measuredIds.length > 0 ? [...(refs.findingIds ?? []), ...measuredIds] : refs.findingIds

  const passed = input.verdict === 'PASS'
  const outcome = await recordOutcome({
    ...stageContext(task, refs.problemId, 'kaizen'),
    outputId: refs.outputId,
    findingIds,
    premiseCheck: input.premiseCheck ?? undefined,
    claims: input.claims,
    supersededClaims: input.supersededClaims,
    unknowns: input.unknowns,
    blockedBy: input.blockedBy ?? undefined,
    actuals: input.actuals,
    evaluations: { score: input.score, verdict: input.verdict },
    outcomeScore: passed ? 'met' : input.verdict === 'LEARNING' ? 'partial' : 'missed',
    targetMet: passed,
    converged: passed,
    iterationCount: 1,
    guardrailViolations: input.breaches,
    confidence: 'medium',
  })

  const saved = await saveRefs(task, { ...refs, findingIds, outcomeId: outcome.outcomeId })
  return {
    closeStatus: outcome.closeStatus,
    closeReason: outcome.closeReason,
    verifications: outcome.verifications,
    refs: saved,
  }
}

/**
 * Closes the loop, once per task. Returns null when no outcome has been
 * recorded, because the engine refuses to learn from a result that was never
 * scored.
 */
export async function learnForTask(
  task: TaskRow,
  input: {
    actor: string
    insight?: string | null
    /** Required by the engine when the outcome did not converge. */
    redefinition?: string | null
    patterns?: string[]
    experiences?: unknown[]
  },
): Promise<string | null> {
  const refs = parseTaskRefs(task.synapsisRefs)
  if (refs.learningId) return refs.learningId
  if (!refs.problemId || !refs.outcomeId) return null

  const learned = await integrateLearning({
    ...stageContext(task, refs.problemId, input.actor),
    outcomeId: refs.outcomeId,
    experiences: input.experiences ?? [],
    patterns: input.patterns ?? [],
    reusableInsights: input.insight ? [input.insight] : [],
    redefinitions: input.redefinition ? { redefinition: input.redefinition } : {},
  })

  await saveRefs(task, { ...refs, learningId: learned.learningId })
  return learned.learningId
}
