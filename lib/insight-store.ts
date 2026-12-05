import { and, asc, desc, eq } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/lib/db'
import { kaizenInsightEvents, kaizenInsights, subAgentTasks } from '@/lib/db/schema'
import { stageId } from '@/lib/engine/synapsis/core'
import {
  ABSTRACTIONS,
  INSIGHT_EVENT_KINDS,
  PAYLOAD_TYPES,
  applyDecision,
  buildInsightView,
  insightVerdictSchema,
  isTested,
  normaliseInsightId,
  normaliseProposal,
  payloadKey,
  selectForBrief,
  type BriefInsights,
  type InsightEvent,
  type InsightEventKind,
  type InsightRecord,
  type InsightView,
  type OwnerDecision,
  type ReviewVerdict,
  type TaskInsightRecord,
} from '@/lib/insights'
import { appendSentinelEntry } from '@/lib/sentinel'

/**
 * The insight store.
 *
 * Insights belong to the owner, not to one project: the promotion rule needs
 * evidence from two projects, so a candidate proposed in one is shown to runs
 * in another.
 *
 * `appendEvent` is the only write to the event log. Nothing here updates or
 * deletes an insight or an event.
 */

type TaskRow = typeof subAgentTasks.$inferSelect
type InsightRow = typeof kaizenInsights.$inferSelect
type EventRow = typeof kaizenInsightEvents.$inferSelect

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

function toRecord(row: InsightRow): InsightRecord {
  return {
    id: row.id,
    projectId: row.projectId,
    taskId: row.taskId,
    domain: row.domain,
    proposedBy: row.proposedBy,
    proposedByTitle: row.proposedByTitle,
    modelId: row.modelId,
    payloadType: PAYLOAD_TYPES.find((type) => type === row.payloadType) ?? 'GUIDANCE',
    abstraction: ABSTRACTIONS.find((level) => level === row.abstraction) ?? null,
    payload: row.payload,
    shortForm: row.shortForm,
    trigger: row.trigger,
    scope: row.scope,
    untestedScopes: strings(row.untestedScopes),
    remainingUncertainty: strings(row.remainingUncertainty),
    narrows: row.narrows,
    supersedes: row.supersedes,
    createdAt: row.createdAt,
  }
}

function toEvent(row: EventRow): InsightEvent | null {
  const kind = INSIGHT_EVENT_KINDS.find((candidate) => candidate === row.kind)
  if (!kind) return null
  return {
    id: row.id,
    insightId: row.insightId,
    kind,
    sequence: row.sequence,
    projectId: row.projectId,
    taskId: row.taskId,
    recordedBy: row.recordedBy,
    recordedAt: row.recordedAt,
    detail: (row.detail ?? {}) as Record<string, unknown>,
  }
}

async function appendEvent(input: {
  userId: string
  insightId: string
  kind: InsightEventKind
  projectId?: string | null
  taskId?: string | null
  recordedBy: string
  detail: Record<string, unknown>
  sentinelEntryId?: string | null
}): Promise<string> {
  const id = crypto.randomUUID()
  await db.insert(kaizenInsightEvents).values({
    id,
    userId: input.userId,
    insightId: input.insightId,
    kind: input.kind,
    projectId: input.projectId ?? null,
    taskId: input.taskId ?? null,
    recordedBy: input.recordedBy,
    detail: input.detail,
    sentinelEntryId: input.sentinelEntryId ?? null,
  })
  return id
}

/** Every insight the owner has, newest first, with its status and evidence folded from the events. */
export async function loadInsightViews(userId: string): Promise<InsightView[]> {
  const [rows, eventRows] = await Promise.all([
    db
      .select()
      .from(kaizenInsights)
      .where(eq(kaizenInsights.userId, userId))
      .orderBy(desc(kaizenInsights.createdAt)),
    db
      .select()
      .from(kaizenInsightEvents)
      .where(eq(kaizenInsightEvents.userId, userId))
      .orderBy(asc(kaizenInsightEvents.sequence)),
  ])

  const byInsight = new Map<string, InsightEvent[]>()
  for (const row of eventRows) {
    const event = toEvent(row)
    if (!event) continue
    const list = byInsight.get(event.insightId) ?? []
    list.push(event)
    byInsight.set(event.insightId, list)
  }

  return rows.map((row) => buildInsightView(toRecord(row), byInsight.get(row.id) ?? []))
}

export async function loadInsightView(userId: string, insightId: string): Promise<InsightView> {
  const view = (await loadInsightViews(userId)).find((candidate) => candidate.id === insightId)
  if (!view) throw new Error('Insight not found')
  return view
}

/** The adopted guidance and the candidates a new task in this department is shown. */
export async function insightsForBrief(userId: string, domain: string): Promise<BriefInsights> {
  return selectForBrief(await loadInsightViews(userId), domain)
}

/** Records what a task was shown, so a later verdict can be matched to it. */
export async function recordSurfaced(
  task: Pick<TaskRow, 'id' | 'userId' | 'projectId' | 'parentSpecialistKey'>,
  brief: BriefInsights,
): Promise<void> {
  const shown = [
    ...brief.adopted.map((insight) => ({ insight, as: 'ADOPTED' })),
    ...brief.candidates.map((insight) => ({ insight, as: 'CANDIDATE' })),
  ]
  for (const { insight, as } of shown) {
    await appendEvent({
      userId: task.userId,
      insightId: insight.id,
      kind: 'SURFACED',
      projectId: task.projectId,
      taskId: task.id,
      recordedBy: task.parentSpecialistKey,
      detail: { as },
    })
  }
}

async function eventsForTask(userId: string, taskId: string, kind: InsightEventKind) {
  return db
    .select({ insightId: kaizenInsightEvents.insightId })
    .from(kaizenInsightEvents)
    .where(
      and(
        eq(kaizenInsightEvents.userId, userId),
        eq(kaizenInsightEvents.taskId, taskId),
        eq(kaizenInsightEvents.kind, kind),
      ),
    )
}

/** The ids of the insights a task's brief listed. */
export async function surfacedForTask(userId: string, taskId: string): Promise<string[]> {
  const rows = await eventsForTask(userId, taskId, 'SURFACED')
  return rows.map((row) => row.insightId)
}

/**
 * Records what a checked task reported about insights: a verdict on each one
 * it was shown, and the insight it proposed, if any.
 *
 * A verdict on an insight the task was not shown is dropped, so a run cannot
 * add evidence to an insight of its choosing. Safe to call again for the same
 * task: what is already recorded is skipped.
 */
export async function recordTaskInsights(
  task: TaskRow,
  report: { verdicts: unknown; proposal: unknown; validationResult: string },
): Promise<TaskInsightRecord> {
  const agent = `${task.parentSpecialistKey}/${task.subAgentKey}`

  const [shown, alreadyAssessed] = await Promise.all([
    surfacedForTask(task.userId, task.id),
    eventsForTask(task.userId, task.id, 'ASSESSMENT'),
  ])
  const pending = new Set(shown)
  for (const row of alreadyAssessed) pending.delete(row.insightId)

  const parsed = z.array(insightVerdictSchema).safeParse(report.verdicts ?? [])
  const assessments = (parsed.success ? parsed.data : []).flatMap((verdict) => {
    const insightId = normaliseInsightId(verdict.insightId)
    if (!insightId || !pending.has(insightId)) return []
    pending.delete(insightId)
    return [
      {
        insightId,
        detail: {
          verdict: verdict.verdict,
          why: verdict.why,
          evidence: verdict.evidence ?? 'NEITHER',
          wouldContradict: verdict.wouldContradict ?? null,
          looked: verdict.looked ?? false,
          how: verdict.how ?? null,
          found: verdict.found ?? null,
          modelId: task.modelUsedId,
          taskTitle: task.title,
          validationResult: report.validationResult,
        },
      },
    ]
  })

  if (assessments.length > 0) {
    const sealed = await appendSentinelEntry({
      userId: task.userId,
      projectId: task.projectId,
      entryType: 'insight_assessed',
      subjectKey: agent,
      subjectTitle: task.subAgentTitle,
      signer: agent,
      objectiveId: task.objectiveId,
      payloadRef: task.id,
      payload: {
        taskId: task.id,
        assessments: assessments.map(({ insightId, detail }) => ({
          insightId,
          verdict: detail.verdict,
          evidence: detail.evidence,
          tested: isTested(detail),
        })),
      },
    })
    for (const { insightId, detail } of assessments) {
      await appendEvent({
        userId: task.userId,
        insightId,
        kind: 'ASSESSMENT',
        projectId: task.projectId,
        taskId: task.id,
        recordedBy: agent,
        detail,
        sentinelEntryId: sealed.id,
      })
    }
  }

  const proposed = await recordProposal(task, agent, report.proposal)
  return { ...proposed, assessed: assessments.length }
}

async function recordProposal(
  task: TaskRow,
  agent: string,
  value: unknown,
): Promise<Pick<TaskInsightRecord, 'proposedInsightId' | 'duplicateOf'>> {
  const proposal = normaliseProposal(value)
  if (!proposal) return { proposedInsightId: null, duplicateOf: null }

  const existing = await db
    .select({
      id: kaizenInsights.id,
      taskId: kaizenInsights.taskId,
      payload: kaizenInsights.payload,
    })
    .from(kaizenInsights)
    .where(eq(kaizenInsights.userId, task.userId))

  const fromThisTask = existing.find((row) => row.taskId === task.id)
  if (fromThisTask) return { proposedInsightId: fromThisTask.id, duplicateOf: null }

  const key = payloadKey(proposal.payload)
  const duplicate = existing.find((row) => payloadKey(row.payload) === key)
  if (duplicate) return { proposedInsightId: null, duplicateOf: duplicate.id }

  // A reference to an insight that does not exist is dropped rather than stored.
  const known = new Set(existing.map((row) => row.id))
  const narrows = proposal.narrows && known.has(proposal.narrows) ? proposal.narrows : null
  const supersedes =
    proposal.supersedes && known.has(proposal.supersedes) ? proposal.supersedes : null

  const id = stageId('I')
  const sealed = await appendSentinelEntry({
    userId: task.userId,
    projectId: task.projectId,
    entryType: 'insight_proposed',
    subjectKey: agent,
    subjectTitle: task.subAgentTitle,
    signer: agent,
    objectiveId: task.objectiveId,
    payloadRef: id,
    payload: { insightId: id, taskId: task.id, ...proposal, narrows, supersedes },
  })

  await db.insert(kaizenInsights).values({
    id,
    userId: task.userId,
    projectId: task.projectId,
    taskId: task.id,
    domain: task.parentSpecialistKey,
    proposedBy: agent,
    proposedByTitle: task.subAgentTitle,
    modelId: task.modelUsedId,
    ...proposal,
    narrows,
    supersedes,
    sentinelEntryId: sealed.id,
  })

  return { proposedInsightId: id, duplicateOf: null }
}

/** Records a second opinion against the evidence it was given on. */
export async function recordReview(input: {
  userId: string
  projectId: string
  insight: InsightView
  verdict: ReviewVerdict
  reason: string
  failures: string[]
  modelId: string
  provider: string
  excludedFamilies: string[]
  answers: unknown
  inputTokens: number | null
  outputTokens: number | null
  costUsd: number | null
}): Promise<void> {
  const { insight } = input
  const detail = {
    key: insight.evaluation.key,
    verdict: input.verdict,
    reason: input.reason,
    failures: input.failures,
    modelId: input.modelId,
    provider: input.provider,
    excludedFamilies: input.excludedFamilies,
    answers: input.answers,
    inputTokens: input.inputTokens,
    outputTokens: input.outputTokens,
    costUsd: input.costUsd,
  }

  const sealed = await appendSentinelEntry({
    userId: input.userId,
    projectId: input.projectId,
    entryType: 'insight_reviewed',
    subjectKey: insight.proposedBy,
    subjectTitle: insight.proposedByTitle,
    signer: `reviewer:${input.modelId}`,
    payloadRef: insight.id,
    payload: { insightId: insight.id, counted: insight.evaluation.counted, ...detail },
  })

  await appendEvent({
    userId: input.userId,
    insightId: insight.id,
    kind: 'REVIEW',
    projectId: input.projectId,
    recordedBy: `reviewer:${input.modelId}`,
    detail,
    sentinelEntryId: sealed.id,
  })
}

/**
 * The owner's decision on an insight. This is the only place a status is set.
 *
 * Adopting an insight that names the adopted guidance it replaces marks that
 * guidance superseded in the same step.
 */
export async function decideInsight(input: {
  userId: string
  projectId: string
  insightId: string
  decision: OwnerDecision
  reason?: string | null
}): Promise<void> {
  const views = await loadInsightViews(input.userId)
  const view = views.find((candidate) => candidate.id === input.insightId)
  if (!view) throw new Error('Insight not found')

  const outcome = applyDecision(view, input.decision)
  if ('refused' in outcome) throw new Error(outcome.refused)

  const replaced =
    outcome.status === 'ADOPTED'
      ? views.find((candidate) => candidate.id === view.supersedes && candidate.status === 'ADOPTED')
      : undefined

  const detail = {
    status: outcome.status,
    reason: input.reason?.trim() || null,
    key: view.evaluation.key,
    reviewEventId: outcome.status === 'ADOPTED' ? (view.review?.eventId ?? null) : null,
  }

  const sealed = await appendSentinelEntry({
    userId: input.userId,
    projectId: input.projectId,
    entryType: 'insight_decided',
    subjectKey: view.proposedBy,
    subjectTitle: view.proposedByTitle,
    // The owner is the signer of record: adopting guidance changes what every
    // later run is told, and that authority is the owner's alone.
    signer: `user:${input.userId}`,
    payloadRef: view.id,
    payload: {
      insightId: view.id,
      ...detail,
      counted: view.evaluation.counted,
      supersededInsightId: replaced?.id ?? null,
    },
  })

  await appendEvent({
    userId: input.userId,
    insightId: view.id,
    kind: 'STATUS',
    projectId: input.projectId,
    recordedBy: `user:${input.userId}`,
    detail,
    sentinelEntryId: sealed.id,
  })

  if (replaced) {
    await appendEvent({
      userId: input.userId,
      insightId: replaced.id,
      kind: 'STATUS',
      projectId: input.projectId,
      recordedBy: `user:${input.userId}`,
      detail: { status: 'SUPERSEDED', reason: null, key: replaced.evaluation.key, by: view.id },
      sentinelEntryId: sealed.id,
    })
  }
}
