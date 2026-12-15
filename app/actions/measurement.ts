'use server'

import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/lib/db'
import { projects } from '@/lib/db/schema'
import { MeasurementError, SOURCE_KINDS, type ReadResult } from '@/lib/measurement'
import {
  deleteMapping,
  deleteSource,
  listMappings,
  listSources,
  readMetrics,
  saveMapping,
  saveSource,
  type MappingView,
  type SourceView,
} from '@/lib/measurement-store'
import { requireUserId } from '@/lib/session'

/** A refusal comes back as `error`, which is safe to show. Anything else throws. */
export type MeasurementResult<T> = { ok: true; value: T } | { ok: false; error: string }

const idSchema = z.string().min(1).max(100)
const metricSchema = z.string().trim().min(1).max(120)

const sourceSchema = z.object({
  projectId: idSchema,
  kind: z.enum(SOURCE_KINDS),
  name: z.string().max(200),
  config: z.unknown(),
  secret: z.string().max(4000).nullable().default(null),
})

const mappingSchema = z.object({
  projectId: idSchema,
  sourceId: idSchema,
  metric: metricSchema,
  query: z.unknown(),
  windowDays: z.number().int().nullable().default(null),
})

const testSchema = z.object({ projectId: idSchema, metric: metricSchema })

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input)
  if (!parsed.success) throw new MeasurementError('The request is not valid.')
  return parsed.data
}

async function projectOwner(projectId: string): Promise<string> {
  const userId = await requireUserId()
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.userId, userId)))
    .limit(1)
  if (!project) throw new MeasurementError('Project not found.')
  return userId
}

async function attempt<T>(run: () => Promise<T>): Promise<MeasurementResult<T>> {
  try {
    return { ok: true, value: await run() }
  } catch (error) {
    if (error instanceof MeasurementError) return { ok: false, error: error.message }
    throw error
  }
}

export async function getMeasurementSetup(
  projectId: string,
): Promise<MeasurementResult<{ sources: SourceView[]; mappings: MappingView[] }>> {
  return attempt(async () => {
    const id = parse(idSchema, projectId)
    const userId = await projectOwner(id)
    const [sources, mappings] = await Promise.all([
      listSources(userId, id),
      listMappings(userId, id),
    ])
    return { sources, mappings }
  })
}

export async function addMeasurementSource(
  input: z.input<typeof sourceSchema>,
): Promise<MeasurementResult<SourceView>> {
  return attempt(async () => {
    const data = parse(sourceSchema, input)
    const userId = await projectOwner(data.projectId)
    return saveSource({ userId, ...data })
  })
}

export async function removeMeasurementSource(sourceId: string): Promise<MeasurementResult<null>> {
  return attempt(async () => {
    await deleteSource(await requireUserId(), parse(idSchema, sourceId))
    return null
  })
}

export async function mapMetric(
  input: z.input<typeof mappingSchema>,
): Promise<MeasurementResult<null>> {
  return attempt(async () => {
    const data = parse(mappingSchema, input)
    const userId = await projectOwner(data.projectId)
    await saveMapping({ userId, ...data })
    return null
  })
}

export async function removeMetricMapping(mappingId: string): Promise<MeasurementResult<null>> {
  return attempt(async () => {
    await deleteMapping(await requireUserId(), parse(idSchema, mappingId))
    return null
  })
}

/** Reads a mapped metric now, without recording anything. */
export async function testMetric(
  input: z.input<typeof testSchema>,
): Promise<MeasurementResult<ReadResult>> {
  return attempt(async () => {
    const data = parse(testSchema, input)
    const userId = await projectOwner(data.projectId)
    const [result] = await readMetrics(userId, data.projectId, [data.metric])
    if (!result) throw new MeasurementError('This metric has no mapping.')
    return result
  })
}
