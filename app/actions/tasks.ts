'use server'

import { generateText } from 'ai'
import {
  closeReportFields,
  deriveCloseStatus,
  frameSchema,
  parseFrame,
  taskContractPrompt,
  type Claim,
  type EvidenceItem,
  type PremiseCheck,
} from '@/lib/contract'
import { verifyClaims } from '@/lib/claim-verification'
import {
  insightsForBrief,
  recordSurfaced,
  recordTaskInsights,
  surfacedForTask,
} from '@/lib/insight-store'
import { insightBriefSection, insightReportFields, insightReportPrompt } from '@/lib/insights'
import {
  frameTask,
  learnForTask,
  parseTaskRefs,
  recordTaskCheck,
  recordTaskRun,
} from '@/lib/engine/synapsis/task-loop'
import {
  applyMeasurement,
  parseTaskMeasurement,
  toTaskMeasurement,
  type TaskMeasurement,
} from '@/lib/measurement'
import { readMetrics } from '@/lib/measurement-store'
import { and, asc, desc, eq } from 'drizzle-orm'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { resolveModelForTask, resolveModelForUser } from '@/lib/ai'
import { requireUserId } from '@/lib/session'
import { estimateTaskCost, estimateTokens, priceOf } from '@/lib/cost'
import { db } from '@/lib/db'
import {
  gateRequests,
  myceliumSignals,
  objectives,
  projectBots,
  projects,
  subAgentTasks,
} from '@/lib/db/schema'
import {
  describeCheck,
  persistCheck,
  runCheck,
  type Guardrail,
  type SuccessCriterion,
} from '@/lib/kaizen'
import { propagateSignal, signalsForObjective } from '@/lib/mycelium'
import { readFreeFirst } from '@/lib/preferences'
import {
  findCatalogEntry,
  getDefaultProvider,
  recordProviderResult,
  shortlistModels,
} from '@/lib/providers'
import {
  decideGate,
  escalate,
  isTaskBlockedByGate,
  type ErrorClass,
  type EscalationLayer,
} from '@/lib/neuraxis'
import { buildSubAgentBrief } from '@/lib/ontology/brief'
import { getSubAgent, subAgentsOf } from '@/lib/ontology/specialists'
import { MAX_DEPTH, rollupAncestors } from '@/lib/okr-tree'
import { appendSentinelEntry } from '@/lib/sentinel'
import {
  completeChain,
  findChainByDispatch,
  recordCausalNode,
  recordTransition,
  startChain,
} from '@/lib/engine/causal'

/**
 * The execution flow: a department head reads a sub-goal, picks whichever of its
 * sub-agents the work needs, and hands each one a brief assembled from that
 * sub-agent's ontology entry. The sub-agent runs it. Kaizen checks the result
 * against criteria the head committed to before the work started. Neuraxis
 * escalates a failure to the layer that can fix it. The head then reabsorbs what
 * survived into the OKR tree, naming the sub-agent that did the work.
 */

const getUserId = requireUserId

async function assertProjectOwnership(userId: string, projectId: string) {
  const [project] = await db
    .select()
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.userId, userId)))
    .limit(1)
  if (!project) throw new Error('Project not found')
  return project
}

export type TaskRow = typeof subAgentTasks.$inferSelect
export type SignalRow = typeof myceliumSignals.$inferSelect
export type GateRow = typeof gateRequests.$inferSelect

export interface SubGoalDetail {
  objective: typeof objectives.$inferSelect
  tasks: TaskRow[]
  signals: SignalRow[]
  gates: GateRow[]
}

/** Everything the sub-goal panel renders: the node, its tasks, and the traffic. */
export async function getSubGoalDetail(objectiveId: string): Promise<SubGoalDetail> {
  const userId = await getUserId()

  const [objective] = await db
    .select()
    .from(objectives)
    .where(and(eq(objectives.id, objectiveId), eq(objectives.userId, userId)))
    .limit(1)
  if (!objective) throw new Error('Goal not found')

  const [tasks, signals, gates] = await Promise.all([
    db
      .select()
      .from(subAgentTasks)
      .where(
        and(eq(subAgentTasks.objectiveId, objectiveId), eq(subAgentTasks.userId, userId)),
      )
      .orderBy(asc(subAgentTasks.position), asc(subAgentTasks.createdAt)),
    signalsForObjective(objectiveId),
    db
      .select()
      .from(gateRequests)
      .where(
        and(eq(gateRequests.objectiveId, objectiveId), eq(gateRequests.userId, userId)),
      )
      .orderBy(desc(gateRequests.createdAt)),
  ])

  return { objective, tasks, signals, gates }
}

const criterionSchema = z.object({
  metric: z.string().describe('Short name of the measurable, e.g. "organic_sessions"'),
  target: z.number().describe('Numeric target value'),
  operator: z
    .enum(['gte', 'lte', 'gt', 'lt', 'eq'])
    .describe('How the actual is compared to the target'),
  weight: z.number().min(1).max(10).describe('Relative importance, 1 to 10'),
  unit: z.string().optional().describe('Unit label, e.g. "sessions" or "percent"'),
})

const guardrailSchema = z.object({
  metric: z.string().describe('Short name of the constrained quantity'),
  limit: z.number().describe('Numeric limit'),
  operator: z.enum(['lte', 'gte']).describe('lte for a ceiling, gte for a floor'),
  note: z.string().optional().describe('Why this constraint exists'),
})

const assignmentSchema = z.object({
  assignments: z.array(
    z.object({
      subAgentKey: z
        .string()
        .describe('Key of the sub-agent to dispatch, exactly as listed in the roster'),
      title: z.string().describe('Short imperative task title'),
      instruction: z
        .string()
        .describe('What the department head wants back, in its own words'),
      frame: frameSchema,
      successCriteria: z
        .array(criterionSchema)
        .min(1)
        .max(4)
        .describe('Measurable commitments defining done, set before the work starts'),
      guardrails: z
        .array(guardrailSchema)
        .max(3)
        .describe('Hard constraints; breaching one fails the attempt outright'),
      measurementWindowDays: z
        .number()
        .int()
        .min(1)
        .max(90)
        .optional()
        .describe('Days to wait before measuring, when the metric needs time to accrue'),
      modelId: z
        .string()
        .optional()
        .describe(
          'Model to run this task, exactly as listed in the available models. Omit only when no catalog was given.',
        ),
      modelRationale: z
        .string()
        .optional()
        .describe('One sentence on what about this task drove the model choice'),
    }),
  ),
})

/**
 * Kaizen Plan, performed by the department head.
 *
 * The head reads the sub-goal, picks the sub-agents whose ontology entries cover
 * the work, and commits to success criteria *before* dispatching. That ordering is
 * the whole point: because the criteria exist before the result does, the
 * sub-agent cannot move the goalposts, and reabsorption becomes a comparison
 * rather than a judgement call.
 */
export async function assignSubAgents(input: {
  projectId: string
  objectiveId: string
}): Promise<TaskRow[]> {
  const userId = await getUserId()
  const project = await assertProjectOwnership(userId, input.projectId)

  const [objective] = await db
    .select()
    .from(objectives)
    .where(
      and(
        eq(objectives.id, input.objectiveId),
        eq(objectives.userId, userId),
        eq(objectives.projectId, input.projectId),
      ),
    )
    .limit(1)
  if (!objective) throw new Error('Goal not found')
  if (!objective.ownerBotId) {
    throw new Error('This goal has no owning department, so no head can dispatch work')
  }

  const [bot] = await db
    .select()
    .from(projectBots)
    .where(and(eq(projectBots.id, objective.ownerBotId), eq(projectBots.userId, userId)))
    .limit(1)
  if (!bot) throw new Error('Owning department agent not found')

  const roster = subAgentsOf(bot.specialistKey)
  if (roster.length === 0) {
    throw new Error(`${bot.displayName} has no sub-agents in the ontology`)
  }

  const rosterText = roster
    .map(
      (sub) =>
        `- ${sub.key}: ${sub.title} — ${sub.description}\n  skills: ${sub.skills.join(', ') || 'none'}`,
    )
    .join('\n')

  // The head picks a model per task from a priced shortlist. It proposes; the user
  // authorises. Nothing spends money until that approval exists, so the task is
  // created as `proposed` rather than `dispatched`. The shortlist follows the
  // user's free-first preference, so a free-first user is never shown a paid-only
  // ladder.
  const shortlist = await shortlistModels({ freeFirst: await readFreeFirst(userId) })
  const headRoute = await resolveModelForUser(userId)
  const modelText =
    shortlist.length > 0
      ? shortlist
          .map(
            (entry) =>
              `- ${entry.modelId}: $${entry.inputPricePer1m.toFixed(2)}/1M input, $${entry.outputPricePer1m.toFixed(2)}/1M output${entry.isFree ? ' (free tier)' : ''}`,
          )
          .join('\n')
      : '- No priced catalog is available. Omit modelId and the free tier will run the task.'

  // generateObject sends a JSON-schema response format, which free-tier Gateway
  // providers reject. A required tool call carries the same schema through the
  // universally supported `tools` parameter instead.
  const { toolCalls } = await generateText({
    model: headRoute.model,
    tools: {
      dispatchSubAgents: {
        description:
          'Dispatch the sub-agents needed to deliver this sub-goal, each with success criteria fixed before the work begins.',
        inputSchema: assignmentSchema,
      },
    },
    toolChoice: 'required',
    prompt: [
      `You are the ${bot.displayName} department head in the Kojiki ontology, decomposing one of your sub-goals into sub-agent tasks.`,
      '',
      `Project: ${project.name}`,
      project.objective ? `Project objective: ${project.objective}` : '',
      `Sub-goal: ${objective.title}`,
      objective.description ? `Sub-goal detail: ${objective.description}` : '',
      '',
      'Your sub-agents (use subAgentKey exactly as written):',
      rosterText,
      '',
      'Rules:',
      '- Dispatch only the sub-agents this sub-goal actually needs. One to three is normal; do not dispatch the whole roster.',
      '- Each task title is short and imperative.',
      '- Each task carries a frame: the objective as you read it, the premise it rests on, the cheapest test that could show that premise wrong, and the unknowns and assumptions you start with. State what you do not know as unknown; do not present an assumption as a fact.',
      '- Success criteria are measurable and fixed now, before the work starts. Prefer quantities a reviewer could check over vague quality claims.',
      '- Weights express relative importance; they need not sum to anything in particular.',
      '- Add a guardrail only where there is a real constraint worth failing the attempt over, such as budget, latency, or compliance exposure.',
      '- Set measurementWindowDays only when the metric genuinely needs time to accrue.',
      '',
      'Available models — the user must approve your choice before anything runs:',
      modelText,
      '',
      '- Pick the cheapest model that can genuinely do the task. Routine drafting and data gathering do not need a frontier model; judgement-heavy or high-stakes work does.',
      '- modelRationale is one sentence naming what about this task drove the choice.',
    ]
      .filter(Boolean)
      .join('\n'),
  })

  const proposal = toolCalls.find((call) => call.toolName === 'dispatchSubAgents')
  if (!proposal) throw new Error('The department head returned no dispatch proposal')
  const { assignments } = assignmentSchema.parse(proposal.input)

  if (assignments.length === 0) {
    throw new Error('The department head dispatched no sub-agents')
  }

  const existing = await db
    .select({ id: subAgentTasks.id })
    .from(subAgentTasks)
    .where(
      and(eq(subAgentTasks.objectiveId, input.objectiveId), eq(subAgentTasks.userId, userId)),
    )

  // Read once for the whole dispatch, so every task in it is shown the same
  // insights: adopted guidance to follow, and candidates to test.
  const briefInsights = await insightsForBrief(userId, bot.specialistKey)
  const insightsText = insightBriefSection(briefInsights)

  const created: TaskRow[] = []

  for (const [index, assignment] of assignments.entries()) {
    const sub = getSubAgent(bot.specialistKey, assignment.subAgentKey)
    if (!sub) {
      throw new Error(
        `${assignment.subAgentKey} is not a sub-agent of ${bot.displayName}`,
      )
    }

    const brief = buildSubAgentBrief(sub, {
      taskTitle: assignment.title,
      objectiveTitle: objective.title,
      projectObjective: project.objective,
      instruction: assignment.instruction,
      insights: insightsText,
    })

    const taskId = crypto.randomUUID()
    const criteria = assignment.successCriteria as SuccessCriterion[]
    const guardrails = assignment.guardrails as Guardrail[]

    // The head's choice, validated against the shortlist it was given. A model
    // outside the list has no price we trust, so the cheapest listed option stands
    // in for estimation and the substitution is recorded rather than accepted
    // silently — the user approves a number, and that number has to mean something.
    const proposed =
      shortlist.find((entry) => entry.modelId === assignment.modelId) ?? shortlist[0] ?? null
    const substituted =
      Boolean(assignment.modelId) && proposed !== null && proposed.modelId !== assignment.modelId
    const estimate = proposed
      ? estimateTaskCost(
          { briefTokens: estimateTokens(brief), criterionCount: criteria.length },
          proposed,
        )
      : null
    const rationale =
      [
        assignment.modelRationale ?? null,
        substituted && proposed
          ? `The head named ${assignment.modelId}, which is not in the priced catalog, so ${proposed.modelId} was substituted for estimation.`
          : null,
      ]
        .filter(Boolean)
        .join(' ') || null

    // Dispatch is the moment a node is brought in, so the signal is sealed as a
    // sub-agent engagement rather than as generic traffic.
    await propagateSignal({
      userId,
      projectId: input.projectId,
      fromAgent: bot.specialistKey,
      fromTitle: bot.displayName,
      toAgent: `${bot.specialistKey}/${sub.key}`,
      toTitle: sub.title,
      signalKind: 'dispatch',
      body: `${assignment.title} — ${assignment.instruction}`,
      objectiveId: objective.id,
      taskId,
      entryType: 'sub_agent_engaged',
      payload: {
        taskId,
        brief,
        frame: assignment.frame,
        successCriteria: criteria,
        guardrails,
        measurementWindowDays: assignment.measurementWindowDays ?? null,
      },
    })

    const [task] = await db
      .insert(subAgentTasks)
      .values({
        id: taskId,
        userId,
        projectId: input.projectId,
        objectiveId: objective.id,
        assignedByBotId: bot.id,
        parentSpecialistKey: bot.specialistKey,
        subAgentKey: sub.key,
        subAgentTitle: sub.title,
        title: assignment.title.trim(),
        brief,
        skills: sub.skills,
        frame: assignment.frame,
        // A task with a proposed model waits for the user. One without — because no
        // catalog was reachable — goes straight to dispatched and runs on the free
        // tier, which costs nothing and needs no key.
        status: proposed ? 'proposed' : 'dispatched',
        successCriteria: criteria,
        guardrails,
        measurementWindowDays: assignment.measurementWindowDays ?? null,
        proposedModelId: proposed?.modelId ?? null,
        proposedModelLabel: proposed?.label ?? null,
        proposedProvider: proposed?.provider ?? null,
        modelRationale: rationale,
        estimatedInputTokens: estimate?.inputTokens ?? null,
        estimatedOutputTokens: estimate?.outputTokens ?? null,
        estimatedCostUsd: estimate?.costUsd ?? null,
        position: existing.length + index,
      })
      .returning()

    // The causal chain opens at dispatch: every artifact this task produces
    // hangs off it, hash-linked, so the run replays stage by stage. Framing is
    // the first SYNAPSIS stage, fixed before any work happens.
    const chainId = await startChain({
      userId,
      projectId: input.projectId,
      dispatchId: taskId,
    })
    await frameTask(task)
    await recordSurfaced(task, briefInsights)
    await recordCausalNode({
      userId,
      chainId,
      stage: 'dispatch',
      artifactType: 'problem',
      artifactId: taskId,
      agentId: `${bot.specialistKey}/${sub.key}`,
      content: {
        title: assignment.title.trim(),
        brief,
        successCriteria: criteria,
        guardrails,
      },
    })

    if (proposed) {
      await appendSentinelEntry({
        userId,
        projectId: input.projectId,
        entryType: 'model_proposed',
        subjectKey: `${bot.specialistKey}/${sub.key}`,
        subjectTitle: sub.title,
        signer: bot.specialistKey,
        objectiveId: objective.id,
        payload: {
          taskId,
          title: assignment.title.trim(),
          modelId: proposed.modelId,
          rationale,
          estimatedInputTokens: estimate?.inputTokens ?? null,
          estimatedOutputTokens: estimate?.outputTokens ?? null,
          estimatedCostUsd: estimate?.costUsd ?? null,
        },
      })
    }

    created.push(task)
  }

  await db
    .update(objectives)
    .set({ status: 'in_progress', updatedAt: new Date() })
    .where(and(eq(objectives.id, objective.id), eq(objectives.userId, userId)))

  revalidatePath('/')
  return created
}

/**
 * The user's authorisation to spend.
 *
 * The head proposes a model; this is where a human accepts or replaces it. The task
 * stays `proposed` — and therefore cannot run — until this happens. Sealing the
 * decision means the record shows which model was authorised, so an agent cannot
 * later claim it was approved for something it was not.
 */
export async function approveTaskModel(input: {
  taskId: string
  modelId?: string | null
}): Promise<TaskRow> {
  const userId = await getUserId()

  const [task] = await db
    .select()
    .from(subAgentTasks)
    .where(and(eq(subAgentTasks.id, input.taskId), eq(subAgentTasks.userId, userId)))
    .limit(1)
  if (!task) throw new Error('Task not found')
  if (task.status !== 'proposed') {
    throw new Error('This task is not waiting for model approval')
  }

  // The user may accept the head's proposal or substitute a different model.
  const modelId = input.modelId?.trim() || task.proposedModelId
  if (!modelId) throw new Error('No model was proposed for this task')

  const entry = await findCatalogEntry(modelId)
  // Routing follows the user's default provider. The resolver strips the vendor
  // prefix when a direct API is used, so an OpenRouter-style ID works either way.
  const provider = (await getDefaultProvider(userId)) ?? 'openrouter'

  const [updated] = await db
    .update(subAgentTasks)
    .set({
      approvedModelId: modelId,
      approvedModelLabel: entry?.label ?? modelId,
      approvedProvider: provider,
      modelApprovedAt: new Date(),
      status: 'dispatched',
      updatedAt: new Date(),
    })
    .where(and(eq(subAgentTasks.id, task.id), eq(subAgentTasks.userId, userId)))
    .returning()

  await appendSentinelEntry({
    userId,
    projectId: task.projectId,
    entryType: 'model_approved',
    subjectKey: `${task.parentSpecialistKey}/${task.subAgentKey}`,
    subjectTitle: task.subAgentTitle,
    // Signed as the user: this is a human authorisation, not an agent action.
    signer: `user:${userId}`,
    objectiveId: task.objectiveId,
    payload: {
      taskId: task.id,
      proposedModelId: task.proposedModelId,
      approvedModelId: modelId,
      provider,
      substitutedByUser: modelId !== task.proposedModelId,
      estimatedCostUsd: task.estimatedCostUsd,
    },
  })

  revalidatePath('/')
  return updated
}

const reportSchema = z.object({
  resultSummary: z.string().describe('What was done and what was found, in a few sentences'),
  actuals: z
    .record(z.string(), z.number())
    .describe('Measured value for each success-criteria metric, keyed by metric name'),
  progress: z.number().int().min(0).max(100).describe('How much of the task is complete'),
  learningCase: z
    .string()
    .optional()
    .describe(
      'If a target was missed, what the attempt taught the department that is worth reusing. Omit if nothing was learned.',
    ),
  blockedBy: z
    .string()
    .optional()
    .describe('What prevented completion, if anything. Omit if the task completed.'),
  ...closeReportFields,
  ...insightReportFields,
})

/**
 * Do — the sub-agent runs its brief and reports back.
 *
 * The sub-agent reports actuals against criteria it did not set. That asymmetry is
 * deliberate: it may say what happened, but it may not redefine what success
 * meant. Check then compares mechanically.
 */
export async function runTask(input: { taskId: string }): Promise<TaskRow> {
  const userId = await getUserId()

  const [task] = await db
    .select()
    .from(subAgentTasks)
    .where(and(eq(subAgentTasks.id, input.taskId), eq(subAgentTasks.userId, userId)))
    .limit(1)
  if (!task) throw new Error('Task not found')

  if (await isTaskBlockedByGate(task.id)) {
    throw new Error(
      'This task is blocked by an open governance gate. The user must decide it first.',
    )
  }

  // The head proposed a model; only the user can authorise spending on it. Running
  // an unapproved task would spend money nobody agreed to.
  if (task.status === 'proposed') {
    throw new Error(
      'This task is waiting for your model approval. Approve a model before running it.',
    )
  }

  const route = await resolveModelForTask({
    userId,
    approvedProvider: task.approvedProvider,
    approvedModelId: task.approvedModelId,
  })

  const [objective] = await db
    .select()
    .from(objectives)
    .where(and(eq(objectives.id, task.objectiveId), eq(objectives.userId, userId)))
    .limit(1)

  const [bot] = await db
    .select()
    .from(projectBots)
    .where(and(eq(projectBots.id, task.assignedByBotId), eq(projectBots.userId, userId)))
    .limit(1)

  const criteria = task.successCriteria as SuccessCriterion[]
  const criteriaText =
    criteria.length > 0
      ? criteria
          .map((c) => `- ${c.metric}: report a number for this (target ${c.operator} ${c.target})`)
          .join('\n')
      : '- No criteria were recorded; report what you can measure.'

  const shownInsights = await surfacedForTask(userId, task.id)

  const { toolCalls, usage } = await generateText({
    model: route.model,
    // The brief IS the system prompt: what the user reads in the UI is exactly
    // what the agent was told.
    system: task.brief,
    tools: {
      reportResult: {
        description: 'Report the outcome of the assigned task against its success criteria.',
        inputSchema: reportSchema,
      },
    },
    toolChoice: 'required',
    prompt: [
      `You are the ${task.subAgentTitle}, working on: ${task.title}`,
      objective ? `Sub-goal this serves: ${objective.title}` : '',
      '',
      'Report honestly. You must supply a number for every metric below:',
      criteriaText,
      '',
      'Rules:',
      '- Report the actual value you would defend to a reviewer, not the value you hoped for.',
      '- If you missed a target, say so in resultSummary and fill learningCase with what the attempt taught the department.',
      '- If something outside your decision rights blocked you, name it in blockedBy rather than deciding it yourself.',
      '',
      ...taskContractPrompt(parseFrame(task.frame)),
      ...insightReportPrompt(shownInsights.length),
    ]
      .filter(Boolean)
      .join('\n'),
  })

  const report = toolCalls.find((call) => call.toolName === 'reportResult')
  if (!report) throw new Error('The sub-agent returned no report')
  const parsed = reportSchema.parse(report.input)

  // Actual spend, from the provider's own token counts rather than the estimate. A
  // model with no catalog entry has no published price, so cost stays null instead
  // of being reported as zero — unknown and free are different facts.
  const usedEntry = await findCatalogEntry(route.modelId)
  const inputTokens = usage?.inputTokens ?? null
  const outputTokens = usage?.outputTokens ?? null
  const actualCostUsd =
    usedEntry && inputTokens !== null && outputTokens !== null
      ? priceOf(inputTokens, outputTokens, usedEntry)
      : null

  await db
    .update(subAgentTasks)
    .set({
      status: 'reported',
      resultSummary: parsed.resultSummary,
      result: {
        actuals: parsed.actuals,
        blockedBy: parsed.blockedBy ?? null,
        learningCase: parsed.learningCase ?? null,
        premiseCheck: parsed.premiseCheck ?? null,
        claims: parsed.claims,
        unknowns: parsed.unknowns,
        evidence: parsed.evidence,
        approach: parsed.approach ?? null,
        insightVerdicts: parsed.insightVerdicts,
        insightProposal: parsed.insightProposal ?? null,
      },
      progress: parsed.progress,
      modelUsedId: route.modelId,
      actualInputTokens: inputTokens,
      actualOutputTokens: outputTokens,
      actualCostUsd,
      updatedAt: new Date(),
    })
    .where(and(eq(subAgentTasks.id, task.id), eq(subAgentTasks.userId, userId)))

  if (route.provider !== 'ai-gateway') {
    await recordProviderResult({ userId, provider: route.provider })
  }

  await appendSentinelEntry({
    userId,
    projectId: task.projectId,
    entryType: 'cost_recorded',
    subjectKey: `${task.parentSpecialistKey}/${task.subAgentKey}`,
    subjectTitle: task.subAgentTitle,
    signer: `${task.parentSpecialistKey}/${task.subAgentKey}`,
    objectiveId: task.objectiveId,
    payload: {
      taskId: task.id,
      modelId: route.modelId,
      provider: route.provider,
      inputTokens,
      outputTokens,
      costUsd: actualCostUsd,
      estimatedCostUsd: task.estimatedCostUsd,
      fallbackReason: route.fallbackReason ?? null,
    },
  })

  await propagateSignal({
    userId,
    projectId: task.projectId,
    fromAgent: `${task.parentSpecialistKey}/${task.subAgentKey}`,
    fromTitle: task.subAgentTitle,
    toAgent: task.parentSpecialistKey,
    toTitle: bot?.displayName ?? task.parentSpecialistKey,
    signalKind: 'report',
    body: parsed.resultSummary,
    objectiveId: task.objectiveId,
    taskId: task.id,
    entryType: 'task_reported',
    payload: { actuals: parsed.actuals, progress: parsed.progress },
  })

  const runChain = await findChainByDispatch(userId, task.id)
  if (runChain) {
    await recordCausalNode({
      userId,
      chainId: runChain.id,
      stage: 'execute',
      artifactType: 'output',
      artifactId: task.id,
      agentId: `${task.parentSpecialistKey}/${task.subAgentKey}`,
      content: {
        resultSummary: parsed.resultSummary,
        actuals: parsed.actuals,
        progress: parsed.progress,
        modelId: route.modelId,
      },
    })
    await recordTransition({
      userId,
      chainId: runChain.id,
      fromStage: 'dispatch',
      toStage: 'execute',
      agentId: `${task.parentSpecialistKey}/${task.subAgentKey}`,
      signer: `${task.parentSpecialistKey}/${task.subAgentKey}`,
      inputSummary: task.title,
      outputSummary: parsed.resultSummary,
    })
  }

  // Last, so a refusal here leaves the report stored. Check records these
  // stages from the stored report when they are missing.
  await recordTaskRun(task, {
    resultSummary: parsed.resultSummary,
    actuals: parsed.actuals,
    progress: parsed.progress,
    evidence: parsed.evidence,
    approach: parsed.approach ?? null,
  })

  revalidatePath('/')

  const [updated] = await db
    .select()
    .from(subAgentTasks)
    .where(eq(subAgentTasks.id, task.id))
    .limit(1)
  return updated
}

const NOTHING_READ: TaskMeasurement = { readings: [], failures: [] }

/**
 * What the system reads for a check: every criteria and guardrail metric the
 * project has mapped to a source.
 *
 * An outcome that is already recorded was scored on the readings saved with
 * it, so those are used again and nothing is read. A second read could return
 * another value than the one that was checked.
 */
async function measurementForCheck(
  task: TaskRow,
  stored: TaskMeasurement | null,
): Promise<TaskMeasurement> {
  if (parseTaskRefs(task.synapsisRefs).outcomeId) return stored ?? NOTHING_READ

  const metrics = [
    ...(task.successCriteria as SuccessCriterion[]),
    ...(task.guardrails as Guardrail[]),
  ].map((item) => item.metric)
  return toTaskMeasurement(
    await readMetrics(task.userId, task.projectId, [...new Set(metrics)]),
  )
}

/**
 * Check — compares the actuals against the criteria fixed during Plan.
 *
 * A metric the project has mapped to a source is read by the system, and that
 * reading is the actual that is checked. Every other actual is the one the
 * sub-agent reported.
 *
 * Mechanical, not judgemental: the verdict follows from the comparison and from
 * whether a learning case was produced. A guardrail breach fails outright; a miss
 * with a reusable insight is LEARNING rather than FAIL.
 */
export async function checkTask(input: {
  taskId: string
  learningCase?: string | null
}): Promise<TaskRow> {
  const userId = await getUserId()

  const [task] = await db
    .select()
    .from(subAgentTasks)
    .where(and(eq(subAgentTasks.id, input.taskId), eq(subAgentTasks.userId, userId)))
    .limit(1)
  if (!task) throw new Error('Task not found')
  if (task.status !== 'reported') {
    throw new Error('Only a reported task can be checked')
  }

  const result = (task.result ?? {}) as {
    actuals?: Record<string, number>
    learningCase?: string | null
    blockedBy?: string | null
    premiseCheck?: PremiseCheck | null
    claims?: Claim[]
    unknowns?: string[]
    evidence?: EvidenceItem[]
    insightVerdicts?: unknown
    insightProposal?: unknown
    measurement?: unknown
  }
  const unknowns = result.unknowns ?? []

  const { measurement: storedMeasurement, ...reported } = result
  const measurement = await measurementForCheck(task, parseTaskMeasurement(storedMeasurement))
  const wasRead = measurement.readings.length + measurement.failures.length > 0
  const checked = wasRead ? { ...reported, measurement } : reported

  // Saved before anything is recorded, so a check that stops partway and is
  // run again scores the readings it scored the first time.
  if (wasRead || storedMeasurement !== undefined) {
    await db
      .update(subAgentTasks)
      .set({ result: checked })
      .where(and(eq(subAgentTasks.id, task.id), eq(subAgentTasks.userId, userId)))
  }

  // The report itself is left as the run wrote it. What is checked is the
  // report with the readings applied.
  const measured = applyMeasurement(
    {
      title: task.title,
      actuals: result.actuals ?? {},
      claims: result.claims ?? [],
      evidence: result.evidence,
    },
    measurement,
  )

  const outcome = runCheck({
    criteria: task.successCriteria as SuccessCriterion[],
    guardrails: task.guardrails as Guardrail[],
    actuals: measured.actuals,
    // An explicit learning case wins; otherwise fall back to what the sub-agent
    // itself reported, since it is the one that knows what it learned.
    learningCase: input.learningCase ?? result.learningCase ?? null,
  })

  // The outcome stage is recorded before the verdict is persisted: if the
  // engine refuses it, the task stays reported and the check can be run again.
  const engineClose = await recordTaskCheck(task, {
    verdict: outcome.result,
    score: outcome.score,
    breaches: outcome.breaches.map(
      (breach) => `${breach.metric}: ${breach.actual} against a limit of ${breach.limit}`,
    ),
    actuals: measured.actuals,
    premiseCheck: result.premiseCheck ?? null,
    claims: measured.claims,
    unknowns,
    blockedBy: result.blockedBy ?? null,
    measuredEvidence: measured.measuredEvidence,
    supersededClaims: measured.superseded,
  })

  // Also before the verdict is persisted, and safe to repeat: a check that
  // fails after this point records nothing twice when it is run again.
  const insightRecord = await recordTaskInsights(task, {
    verdicts: result.insightVerdicts,
    proposal: result.insightProposal,
    validationResult: outcome.result,
  })

  await persistCheck({
    userId,
    projectId: task.projectId,
    taskId: task.id,
    objectiveId: task.objectiveId,
    agentKey: `${task.parentSpecialistKey}/${task.subAgentKey}`,
    agentTitle: task.subAgentTitle,
    outcome,
  })

  // The close is derived from the check and the labelled claims, never taken
  // from the sub-agent's own word: targets met on estimates close PARTIAL. A
  // task with no stored frame is outside the engine, so the same rules are
  // applied here to the evidence it reported.
  const claimVerifications =
    engineClose?.verifications ??
    verifyClaims(measured.claims, measured.evidence, measured.superseded)
  const close = engineClose
    ? { status: engineClose.closeStatus, reason: engineClose.closeReason }
    : deriveCloseStatus({
        verdict: outcome.result,
        blockedBy: result.blockedBy ?? null,
        premiseCheck: result.premiseCheck ?? null,
        claims: measured.claims,
        verifications: claimVerifications,
        unknowns,
        hasFrame: parseFrame(task.frame) !== null,
      })
  await db
    .update(subAgentTasks)
    .set({
      closeStatus: close.status,
      result: {
        ...checked,
        closeReason: close.reason,
        claimVerifications,
        insightRecord,
      },
    })
    .where(and(eq(subAgentTasks.id, task.id), eq(subAgentTasks.userId, userId)))

  const checkChain = await findChainByDispatch(userId, task.id)
  if (checkChain) {
    await recordCausalNode({
      userId,
      chainId: checkChain.id,
      stage: 'check',
      artifactType: 'outcome',
      artifactId: task.id,
      agentId: task.parentSpecialistKey,
      content: { result: outcome.result, score: outcome.score, closeStatus: close.status },
    })
    await recordTransition({
      userId,
      chainId: checkChain.id,
      fromStage: 'execute',
      toStage: 'check',
      agentId: task.parentSpecialistKey,
      signer: task.parentSpecialistKey,
      inputSummary: task.resultSummary ?? task.title,
      outputSummary: describeCheck(outcome),
    })
    await completeChain({
      userId,
      chainId: checkChain.id,
      finalProblemId: engineClose?.refs.problemId ?? task.id,
      finalOutputId: engineClose?.refs.outputId ?? null,
      totalTokens: (task.actualInputTokens ?? 0) + (task.actualOutputTokens ?? 0),
    })
  }

  // Check is when evidence arrives, so the sub-goal's percentage moves here:
  // the verdict counts as a share of its sub-goal until reabsorption turns it
  // into a child node carrying the same score.
  await rollupAncestors(userId, task.objectiveId)

  const [bot] = await db
    .select()
    .from(projectBots)
    .where(and(eq(projectBots.id, task.assignedByBotId), eq(projectBots.userId, userId)))
    .limit(1)

  await propagateSignal({
    userId,
    projectId: task.projectId,
    fromAgent: task.parentSpecialistKey,
    fromTitle: bot?.displayName ?? task.parentSpecialistKey,
    toAgent: `${task.parentSpecialistKey}/${task.subAgentKey}`,
    toTitle: task.subAgentTitle,
    signalKind: 'answer',
    body: describeCheck(outcome),
    objectiveId: task.objectiveId,
    taskId: task.id,
    payload: { result: outcome.result, score: outcome.score },
  })

  revalidatePath('/')

  const [updated] = await db
    .select()
    .from(subAgentTasks)
    .where(eq(subAgentTasks.id, task.id))
    .limit(1)
  return updated
}

/**
 * Act — escalates a failed check to the layer that can fix it.
 *
 * L0-L2 resolve autonomously. L3 and L4 change an agent's own authority, so they
 * open a gate request and leave the task blocked until the user decides.
 */
export async function escalateTask(input: {
  taskId: string
  errorClass: ErrorClass
  redefinition?: string | null
  supersedes?: string | null
  reason?: string | null
  proposedChange?: Record<string, unknown>
  recommendation?: string | null
}): Promise<{ layer: EscalationLayer; autonomous: boolean; gateRequestId: string | null }> {
  const userId = await getUserId()

  const [task] = await db
    .select()
    .from(subAgentTasks)
    .where(and(eq(subAgentTasks.id, input.taskId), eq(subAgentTasks.userId, userId)))
    .limit(1)
  if (!task) throw new Error('Task not found')

  const result = (task.result ?? {}) as { actuals?: Record<string, number> }
  const observed =
    task.resultSummary ??
    Object.entries(result.actuals ?? {})
      .map(([metric, value]) => `${metric}=${value}`)
      .join(', ') ??
    'No result reported'
  const hypothesis = `Completing "${task.title}" would satisfy the sub-goal's success criteria.`
  const expected = (task.successCriteria as SuccessCriterion[])
    .map((c) => `${c.metric} ${c.operator} ${c.target}`)
    .join('; ')
  const learningCase =
    ((task.result ?? {}) as { learningCase?: string | null }).learningCase ?? null

  const escalation = await escalate({
    userId,
    projectId: task.projectId,
    objectiveId: task.objectiveId,
    taskId: task.id,
    agentKey: `${task.parentSpecialistKey}/${task.subAgentKey}`,
    agentTitle: task.subAgentTitle,
    errorClass: input.errorClass,
    hypothesis,
    action: task.brief,
    expected,
    observed,
    redefinition: input.redefinition ?? null,
    supersedes: input.supersedes ?? null,
    reason: input.reason ?? null,
    insight: learningCase,
    reusable: Boolean(learningCase),
    proposedChange: input.proposedChange,
    recommendation: input.recommendation ?? null,
  })

  // Learn closes the task's loop, once. The engine refuses an outcome that did
  // not converge unless it carries a redefinition, so one is always given.
  const learningId = await learnForTask(task, {
    actor: 'kaizen',
    insight: learningCase,
    redefinition:
      input.redefinition?.trim() ||
      `${input.errorClass} error, escalated to ${escalation.layer}, which now decides what changes.`,
    patterns: [input.errorClass],
    experiences: [{ hypothesis, expected, observed }],
  })
  if (learningId) {
    const chain = await findChainByDispatch(userId, task.id)
    if (chain) {
      await completeChain({ userId, chainId: chain.id, finalLearningId: learningId })
    }
  }

  revalidatePath('/')
  return {
    layer: escalation.layer,
    autonomous: escalation.autonomous,
    gateRequestId: escalation.gateRequestId,
  }
}

/**
 * Reabsorption — the head folds a checked result back into the OKR tree.
 *
 * Gated on the Kaizen verdict: a PASS proposes a complete node, a LEARNING
 * proposes a partial one carrying the insight, and a FAIL proposes nothing. A task
 * held by an open governance gate cannot be reabsorbed at all, which is what stops
 * an agent from banking work whose authority is still under review.
 */
export async function reabsorbTask(input: {
  taskId: string
}): Promise<typeof objectives.$inferSelect> {
  const userId = await getUserId()

  const [task] = await db
    .select()
    .from(subAgentTasks)
    .where(and(eq(subAgentTasks.id, input.taskId), eq(subAgentTasks.userId, userId)))
    .limit(1)
  if (!task) throw new Error('Task not found')

  if (await isTaskBlockedByGate(task.id)) {
    throw new Error(
      'This task is blocked by an open governance gate and cannot be reabsorbed until the user decides it.',
    )
  }

  if (task.validationResult === 'FAIL') {
    throw new Error('A failed task cannot be reabsorbed into the OKR tree')
  }
  if (!task.validationResult) {
    throw new Error('This task has not been checked yet')
  }
  if (task.reabsorbedAt) {
    throw new Error('This task has already been reabsorbed')
  }

  const [parent] = await db
    .select()
    .from(objectives)
    .where(and(eq(objectives.id, task.objectiveId), eq(objectives.userId, userId)))
    .limit(1)
  if (!parent) throw new Error('Parent goal not found')
  if (parent.depth >= MAX_DEPTH) {
    throw new Error(`Goal trees are limited to ${MAX_DEPTH + 1} levels`)
  }

  const siblings = await db
    .select({ id: objectives.id })
    .from(objectives)
    .where(
      and(
        eq(objectives.parentObjectiveId, parent.id),
        eq(objectives.userId, userId),
      ),
    )

  // A LEARNING result is real but partial, so the node carries the score it
  // actually earned rather than being marked complete.
  const progress = task.validationResult === 'PASS' ? 100 : (task.outcomeScore ?? 0)

  // Learn is recorded before the node exists, so the tree never holds a result
  // whose loop the engine refused to close. An escalated task has already
  // learned, and a task checked outside the engine has no outcome to learn from.
  const learningCase =
    ((task.result ?? {}) as { learningCase?: string | null }).learningCase ?? null
  await learnForTask(task, {
    actor: task.parentSpecialistKey,
    insight: learningCase,
    redefinition:
      task.validationResult === 'LEARNING'
        ? (learningCase ?? 'The targets were missed; the result is carried forward as partial.')
        : null,
  })

  const [node] = await db
    .insert(objectives)
    .values({
      id: crypto.randomUUID(),
      userId,
      projectId: task.projectId,
      parentObjectiveId: parent.id,
      ownerBotId: task.assignedByBotId,
      // The sub-agent that did the work is named on the node, so the tree reads
      // as "proposed · Marketing · SEO Specialist" rather than as an anonymous
      // departmental claim.
      assigneeSubAgentKey: task.subAgentKey,
      assigneeSubAgentTitle: task.subAgentTitle,
      title: task.title,
      description: task.resultSummary,
      kind: 'sub_goal',
      status: 'proposed',
      progress,
      depth: parent.depth + 1,
      position: siblings.length,
    })
    .returning()

  await db
    .update(subAgentTasks)
    .set({
      status: 'reabsorbed',
      reabsorbedAt: new Date(),
      proposedObjectiveId: node.id,
      updatedAt: new Date(),
    })
    .where(and(eq(subAgentTasks.id, task.id), eq(subAgentTasks.userId, userId)))

  const [bot] = await db
    .select()
    .from(projectBots)
    .where(and(eq(projectBots.id, task.assignedByBotId), eq(projectBots.userId, userId)))
    .limit(1)

  await propagateSignal({
    userId,
    projectId: task.projectId,
    fromAgent: task.parentSpecialistKey,
    fromTitle: bot?.displayName ?? task.parentSpecialistKey,
    toAgent: 'okr-tree',
    toTitle: 'OKR Tree',
    signalKind: 'reabsorb',
    body: `${task.subAgentTitle} delivered "${task.title}" (${task.validationResult}, ${task.outcomeScore ?? 0}/100); proposed as a node under ${parent.title}.`,
    objectiveId: parent.id,
    taskId: task.id,
    entryType: 'task_reabsorbed',
    payload: { proposedObjectiveId: node.id, result: task.validationResult },
  })

  await appendSentinelEntry({
    userId,
    projectId: task.projectId,
    entryType: 'objective_proposed',
    subjectKey: `${task.parentSpecialistKey}/${task.subAgentKey}`,
    subjectTitle: task.subAgentTitle,
    signer: task.parentSpecialistKey,
    objectiveId: node.id,
    payloadRef: node.id,
    payload: {
      objectiveId: node.id,
      parentObjectiveId: parent.id,
      title: node.title,
      proposedBy: task.parentSpecialistKey,
      deliveredBy: task.subAgentKey,
      taskId: task.id,
      validationResult: task.validationResult,
      outcomeScore: task.outcomeScore,
    },
  })

  // Reabsorption moves the tree: the new node's progress rolls up through every
  // ancestor, including the root Overall Goal.
  await rollupAncestors(userId, parent.id)

  revalidatePath('/')
  return node
}

/** Open governance gates for a project — the decisions only the user can make. */
export async function getPendingGates(projectId: string): Promise<GateRow[]> {
  const userId = await getUserId()
  await assertProjectOwnership(userId, projectId)

  return db
    .select()
    .from(gateRequests)
    .where(
      and(
        eq(gateRequests.projectId, projectId),
        eq(gateRequests.userId, userId),
        eq(gateRequests.status, 'pending'),
      ),
    )
    .orderBy(desc(gateRequests.createdAt))
}

/**
 * Resolves a governance gate. There is no agent-facing path into this: an L3 or L4
 * change alters an agent's own authority, so only the user may approve it.
 */
export async function decideGateRequest(input: {
  gateRequestId: string
  decision: 'approved' | 'denied'
  note?: string | null
}): Promise<void> {
  const userId = await getUserId()
  await decideGate({
    userId,
    gateRequestId: input.gateRequestId,
    decision: input.decision,
    note: input.note ?? null,
  })
  revalidatePath('/')
}
