import { and, asc, eq, inArray } from 'drizzle-orm'
import { db } from '@/lib/db'
import { measurementMappings, measurementSources } from '@/lib/db/schema'
import {
  MeasurementError,
  SOURCE_KINDS,
  checkSecret,
  measurementWindow,
  parseQuery,
  parseSourceConfig,
  type ReadResult,
  type SourceKind,
} from '@/lib/measurement'
import { readSource } from '@/lib/measurement-adapters'
import { decryptSecret, encryptSecret, maskSecret } from '@/lib/secrets'

const NAME_MAX = 80
const METRIC_MAX = 120

/** A source as it may leave the server: the credential is never part of it. */
export interface SourceView {
  id: string
  kind: SourceKind
  name: string
  config: unknown
  secretHint: string | null
  createdAt: Date
}

function sourceKind(value: string): SourceKind {
  const kind = SOURCE_KINDS.find((candidate) => candidate === value)
  if (!kind) throw new MeasurementError(`"${value}" is not a kind of source.`)
  return kind
}

function hintFor(kind: SourceKind, secret: string): string {
  if (kind !== 'POSTGRES') return maskSecret(secret)
  try {
    return new URL(secret).hostname
  } catch {
    return '****'
  }
}

function toView(row: typeof measurementSources.$inferSelect): SourceView {
  return {
    id: row.id,
    kind: sourceKind(row.kind),
    name: row.name,
    config: row.config,
    secretHint: row.secretHint,
    createdAt: row.createdAt,
  }
}

/** The caller checks that the project belongs to the user. */
export async function saveSource(input: {
  userId: string
  projectId: string
  kind: SourceKind
  name: string
  config: unknown
  secret: string | null
}): Promise<SourceView> {
  const name = input.name.trim().slice(0, NAME_MAX)
  if (!name) throw new MeasurementError('The source needs a name.')
  const config = parseSourceConfig(input.kind, input.config)
  const secret = input.secret?.trim() || null
  const problem = checkSecret(input.kind, config, secret)
  if (problem) throw new MeasurementError(problem)

  const [row] = await db
    .insert(measurementSources)
    .values({
      id: crypto.randomUUID(),
      userId: input.userId,
      projectId: input.projectId,
      kind: input.kind,
      name,
      config,
      secret: secret ? encryptSecret(secret) : null,
      secretHint: secret ? hintFor(input.kind, secret) : null,
    })
    .returning()
  return toView(row)
}

export async function listSources(userId: string, projectId: string): Promise<SourceView[]> {
  const rows = await db
    .select()
    .from(measurementSources)
    .where(and(eq(measurementSources.userId, userId), eq(measurementSources.projectId, projectId)))
    .orderBy(asc(measurementSources.createdAt))
  return rows.map(toView)
}

/** Removes a source and every mapping that reads from it. */
export async function deleteSource(userId: string, sourceId: string): Promise<void> {
  await db
    .delete(measurementMappings)
    .where(and(eq(measurementMappings.userId, userId), eq(measurementMappings.sourceId, sourceId)))
  await db
    .delete(measurementSources)
    .where(and(eq(measurementSources.userId, userId), eq(measurementSources.id, sourceId)))
}

/** Sets where a metric is read from. A metric has one mapping in a project. */
export async function saveMapping(input: {
  userId: string
  projectId: string
  sourceId: string
  metric: string
  query: unknown
  windowDays: number | null
}): Promise<void> {
  const metric = input.metric.trim().slice(0, METRIC_MAX)
  if (!metric) throw new MeasurementError('The mapping needs a metric.')

  const [source] = await db
    .select({ kind: measurementSources.kind })
    .from(measurementSources)
    .where(
      and(
        eq(measurementSources.id, input.sourceId),
        eq(measurementSources.userId, input.userId),
        eq(measurementSources.projectId, input.projectId),
      ),
    )
    .limit(1)
  if (!source) throw new MeasurementError('Source not found.')

  const query = parseQuery(sourceKind(source.kind), input.query)
  measurementWindow(input.windowDays, new Date())

  const values = { sourceId: input.sourceId, query, windowDays: input.windowDays }
  await db
    .insert(measurementMappings)
    .values({
      id: crypto.randomUUID(),
      userId: input.userId,
      projectId: input.projectId,
      metric,
      ...values,
    })
    .onConflictDoUpdate({
      target: [measurementMappings.projectId, measurementMappings.metric],
      set: { ...values, updatedAt: new Date() },
    })
}

export interface MappingView {
  id: string
  sourceId: string
  metric: string
  query: unknown
  windowDays: number | null
}

export async function listMappings(userId: string, projectId: string): Promise<MappingView[]> {
  return db
    .select({
      id: measurementMappings.id,
      sourceId: measurementMappings.sourceId,
      metric: measurementMappings.metric,
      query: measurementMappings.query,
      windowDays: measurementMappings.windowDays,
    })
    .from(measurementMappings)
    .where(and(eq(measurementMappings.userId, userId), eq(measurementMappings.projectId, projectId)))
    .orderBy(asc(measurementMappings.metric))
}

export async function deleteMapping(userId: string, mappingId: string): Promise<void> {
  await db
    .delete(measurementMappings)
    .where(and(eq(measurementMappings.userId, userId), eq(measurementMappings.id, mappingId)))
}

/** Removes every source and mapping of a project, credentials included. */
export async function deleteProjectMeasurement(userId: string, projectId: string): Promise<void> {
  await db
    .delete(measurementMappings)
    .where(and(eq(measurementMappings.userId, userId), eq(measurementMappings.projectId, projectId)))
  await db
    .delete(measurementSources)
    .where(and(eq(measurementSources.userId, userId), eq(measurementSources.projectId, projectId)))
}

const READ_CONCURRENCY = 3

/** Runs `task` over `items` a few at a time, keeping their order. */
async function inBatches<T, R>(items: T[], task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = []
  for (let start = 0; start < items.length; start += READ_CONCURRENCY) {
    const batch = items.slice(start, start + READ_CONCURRENCY)
    results.push(...(await Promise.all(batch.map(task))))
  }
  return results
}

/**
 * Reads each of the named metrics that has a mapping in the project. A metric
 * with no mapping is absent from the result. A read that fails comes back as a
 * failure with its reason, never as a value.
 */
export async function readMetrics(
  userId: string,
  projectId: string,
  metrics: string[],
  now: Date = new Date(),
): Promise<ReadResult[]> {
  if (metrics.length === 0) return []

  const rows = await db
    .select({ mapping: measurementMappings, source: measurementSources })
    .from(measurementMappings)
    .innerJoin(measurementSources, eq(measurementSources.id, measurementMappings.sourceId))
    .where(
      and(
        eq(measurementMappings.userId, userId),
        eq(measurementMappings.projectId, projectId),
        eq(measurementSources.userId, userId),
        inArray(measurementMappings.metric, metrics),
      ),
    )

  return inBatches(
    rows,
    async ({ mapping, source }): Promise<ReadResult> => {
      const named = { metric: mapping.metric, sourceName: source.name }
      try {
        const kind = sourceKind(source.kind)
        const window = measurementWindow(mapping.windowDays, now)
        const outcome = await readSource({
          kind,
          config: source.config,
          secret: source.secret ? decryptSecret(source.secret) : null,
          query: mapping.query,
          window,
        })
        if (!outcome.ok) return { ok: false, ...named, reason: outcome.reason }
        return {
          ok: true,
          reading: {
            ...named,
            value: outcome.value,
            sourceId: source.id,
            sourceKind: kind,
            query: outcome.query,
            window,
            readAt: now.toISOString(),
          },
        }
      } catch (error) {
        return {
          ok: false,
          ...named,
          reason:
            error instanceof MeasurementError
              ? error.message
              : 'The stored source could not be used.',
        }
      }
    },
  )
}
