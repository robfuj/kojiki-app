'use server'

import { and, eq } from 'drizzle-orm'
import { revalidatePath } from 'next/cache'
import { db } from '@/lib/db'
import { projects } from '@/lib/db/schema'
import { reviewInsight } from '@/lib/insight-review'
import { decideInsight, loadInsightViews } from '@/lib/insight-store'
import { OWNER_DECISIONS, type InsightView, type OwnerDecision } from '@/lib/insights'
import { requireUserId } from '@/lib/session'

const getUserId = requireUserId

async function assertProjectOwnership(userId: string, projectId: string) {
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.userId, userId)))
    .limit(1)
  if (!project) throw new Error('Project not found')
}

/**
 * Every insight the owner has. Insights are not scoped to a project: one
 * proposed in another project is listed here too, because it is shown to this
 * project's runs.
 */
export async function listInsights(projectId: string): Promise<InsightView[]> {
  const userId = await getUserId()
  await assertProjectOwnership(userId, projectId)
  return loadInsightViews(userId)
}

/** Asks for the second opinion. This is a model call the owner authorises by asking. */
export async function requestInsightReview(input: {
  projectId: string
  insightId: string
}): Promise<void> {
  const userId = await getUserId()
  await assertProjectOwnership(userId, input.projectId)
  await reviewInsight({ userId, projectId: input.projectId, insightId: input.insightId })
  revalidatePath('/')
}

export async function decideOnInsight(input: {
  projectId: string
  insightId: string
  decision: OwnerDecision
  reason?: string | null
}): Promise<void> {
  const userId = await getUserId()
  await assertProjectOwnership(userId, input.projectId)

  const decision = OWNER_DECISIONS.find((candidate) => candidate === input.decision)
  if (!decision) throw new Error('Unknown decision')

  await decideInsight({
    userId,
    projectId: input.projectId,
    insightId: input.insightId,
    decision,
    reason: input.reason?.slice(0, 500) ?? null,
  })
  revalidatePath('/')
}
