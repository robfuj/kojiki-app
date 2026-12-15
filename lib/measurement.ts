import { z } from 'zod'
import { runEvidence, type Claim, type EvidenceItem } from '@/lib/contract'

/**
 * Measurement rules: what a source and a query may look like, and how a value
 * read from a source becomes evidence and an OBSERVED claim.
 *
 * Nothing here does I/O. The adapters that reach a source are in
 * `lib/measurement-adapters.ts`.
 */

export const SOURCE_KINDS = ['HTTP', 'POSTGRES'] as const
export type SourceKind = (typeof SOURCE_KINDS)[number]

export const READ_TIMEOUT_MS = 10_000
export const RESPONSE_BYTES_MAX = 1_000_000
export const WINDOW_DAYS_MAX = 366

const DAY_MS = 86_400_000
const PRIVATE_HOST = 'The host is private or reserved, so it cannot be read.'
const NEEDS_WINDOW = 'so the mapping needs a window in days.'

/** A failure whose message is safe to show the owner: it never holds a secret. */
export class MeasurementError extends Error {}

export const HTTP_AUTHS = ['NONE', 'BEARER', 'BASIC', 'HEADER', 'QUERY'] as const

export const httpConfigSchema = z.object({
  baseUrl: z.string().min(1).max(500),
  auth: z.enum(HTTP_AUTHS).default('NONE'),
  /** The header (`HEADER`) or query parameter (`QUERY`) the credential is sent in. */
  credentialName: z.string().max(64).optional(),
})
export type HttpConfig = z.infer<typeof httpConfigSchema>

export const httpQuerySchema = z.object({
  method: z.enum(['GET', 'POST']).default('GET'),
  /** Added to the base URL. May use {from} and {to}. */
  path: z.string().max(2000).default(''),
  /** JSON text sent with a POST. May use {from} and {to}. */
  body: z.string().max(10_000).optional(),
  /** Dot path to the number in the JSON response, for example `results.0.count`. */
  valuePath: z.string().min(1).max(200),
})
export type HttpQuery = z.infer<typeof httpQuerySchema>

export const postgresQuerySchema = z.object({
  /** One SELECT returning one row. May use $1 (window start) and $2 (window end). */
  sql: z.string().min(1).max(4000),
})
export type PostgresQuery = z.infer<typeof postgresQuerySchema>

export interface MeasurementWindow {
  from: string
  to: string
}

export function measurementWindow(windowDays: number | null, now: Date): MeasurementWindow | null {
  if (windowDays === null) return null
  if (!Number.isInteger(windowDays) || windowDays < 1 || windowDays > WINDOW_DAYS_MAX) {
    throw new MeasurementError(`A window is between 1 and ${WINDOW_DAYS_MAX} days.`)
  }
  return { from: new Date(now.getTime() - windowDays * DAY_MS).toISOString(), to: now.toISOString() }
}

function blockedV4(address: string): boolean {
  const parts = address.split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return true
  }
  const [a, b, c] = parts
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19))
  )
}

/**
 * Whether an IP address is loopback, private, link-local or otherwise not a
 * public host. Anything that cannot be read as an address is blocked.
 */
export function isBlockedAddress(raw: string): boolean {
  const address = raw.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!address.includes(':')) return blockedV4(address)

  const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  if (mapped) return blockedV4(mapped[1])

  return (
    address.includes('.') ||
    // Unspecified, loopback, and every form that embeds an IPv4 address.
    address.startsWith('::') ||
    address.startsWith('2002:') ||
    address.startsWith('64:ff9b:') ||
    /^f[cd]/.test(address) ||
    /^fe[89ab]/.test(address) ||
    address.startsWith('ff')
  )
}

export function isIpLiteral(host: string): boolean {
  return /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')
}

/** Why a URL may not be read, or null when it may. */
export function checkUrl(value: string): string | null {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return 'The URL is not valid.'
  }
  if (url.protocol !== 'https:') return 'Only https URLs can be read.'
  if (url.username || url.password) {
    return 'Put the credential in the secret field, not in the URL.'
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  if (host === 'localhost' || /\.(localhost|local|internal)$/.test(host)) return PRIVATE_HOST
  if (isIpLiteral(host) && isBlockedAddress(host)) return PRIVATE_HOST
  return null
}

const CREDENTIAL_PARAM =
  /(^|[^a-z])(api[_-]?key|key|token|secret|password|passwd|pwd|signature|sig|auth|authorization|credentials?)($|[^a-z])/i

/**
 * Why a path may not be saved or read, or null when it may. A path is stored
 * unsealed and repeated in the record of every reading, so it cannot carry a
 * credential.
 */
export function checkPath(path: string): string | null {
  if (!path) return null
  if (!/^[/?]/.test(path)) return 'The path must start with / or ?.'
  const queryStart = path.indexOf('?')
  if (queryStart === -1) return null
  const query = path.slice(queryStart + 1).split('#')[0]
  for (const [name] of new URLSearchParams(query)) {
    if (CREDENTIAL_PARAM.test(name.replace(/([a-z])([A-Z])/g, '$1_$2'))) {
      return `The path has a parameter named "${name}", which looks like a credential. Put it in the credential of the source, where it is stored sealed.`
    }
  }
  return null
}

function fillWindow(
  text: string,
  window: MeasurementWindow | null,
  encode: (value: string) => string,
): string {
  if (!/\{(from|to)\}/.test(text)) return text
  if (!window) throw new MeasurementError(`This query uses {from} or {to}, ${NEEDS_WINDOW}`)
  return text.replaceAll('{from}', encode(window.from)).replaceAll('{to}', encode(window.to))
}

/**
 * The URL an HTTP query reads. It stays on the origin of the source's base URL,
 * because the source's credential is sent with it.
 */
export function httpRequestUrl(
  baseUrl: string,
  path: string,
  window: MeasurementWindow | null,
): URL {
  const pathProblem = checkPath(path)
  if (pathProblem) throw new MeasurementError(pathProblem)
  const filled = fillWindow(path, window, encodeURIComponent)
  const baseProblem = checkUrl(baseUrl)
  if (baseProblem) throw new MeasurementError(baseProblem)

  let url: URL
  try {
    url = new URL(baseUrl.replace(/\/$/, '') + filled)
  } catch {
    throw new MeasurementError('The path does not make a valid URL.')
  }
  if (url.origin !== new URL(baseUrl).origin) {
    throw new MeasurementError('The path must stay on the host of the source.')
  }
  const problem = checkUrl(url.toString())
  if (problem) throw new MeasurementError(problem)
  return url
}

export function httpRequestBody(query: HttpQuery, window: MeasurementWindow | null): string | null {
  if (query.method !== 'POST' || !query.body?.trim()) return null
  const body = fillWindow(query.body, window, (value) => value)
  try {
    JSON.parse(body)
  } catch {
    throw new MeasurementError('The request body is not valid JSON.')
  }
  return body
}

export function toNumber(value: unknown): number {
  const number =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : Number.NaN
  if (!Number.isFinite(number)) {
    throw new MeasurementError('The source returned a value that is not a number.')
  }
  return number
}

export function extractNumber(data: unknown, path: string): number {
  let current: unknown = data
  for (const key of path.split('.')) {
    if (Array.isArray(current) && /^\d+$/.test(key)) {
      current = current[Number(key)]
    } else if (
      current !== null &&
      typeof current === 'object' &&
      Object.prototype.hasOwnProperty.call(current, key)
    ) {
      current = (current as Record<string, unknown>)[key]
    } else {
      throw new MeasurementError(`The response has nothing at "${path}".`)
    }
  }
  return toNumber(current)
}

function highestParam(sql: string): number {
  return Math.max(0, ...Array.from(sql.matchAll(/\$(\d+)/g), (match) => Number(match[1])))
}

function singleStatement(sql: string): string {
  return sql.trim().replace(/;\s*$/, '')
}

/**
 * Why a query may not be run, or null when it may. This is the first of three
 * guards: the adapter also runs it as one prepared statement, inside a
 * read-only transaction.
 */
export function checkSql(sql: string): string | null {
  const text = singleStatement(sql)
  if (!/^(select|with)\b/i.test(text)) return 'The query must be a single SELECT.'
  if (text.includes(';')) return 'The query must be one statement, with no semicolon inside it.'
  if (highestParam(text) > 2) {
    return 'The query can use $1 (window start) and $2 (window end) only.'
  }
  return null
}

export function sqlStatement(
  sql: string,
  window: MeasurementWindow | null,
): { text: string; values: string[] } {
  const problem = checkSql(sql)
  if (problem) throw new MeasurementError(problem)
  const text = singleStatement(sql)
  const highest = highestParam(text)
  if (highest > 0 && !window) {
    throw new MeasurementError(`This query uses $1 or $2, ${NEEDS_WINDOW}`)
  }
  return { text, values: window ? [window.from, window.to].slice(0, highest) : [] }
}

/** Wraps a checked SELECT so that the database returns at most two of its rows. */
export function boundedSql(text: string): string {
  return `select * from (\n${text}\n) as measured limit 2`
}

const CREDENTIAL_NAME = /^[A-Za-z0-9_-]{1,64}$/
const RESERVED_HEADERS = new Set([
  'accept',
  'connection',
  'content-length',
  'content-type',
  'host',
  'transfer-encoding',
  'user-agent',
])

export function parseSourceConfig(kind: SourceKind, value: unknown): HttpConfig | Record<string, never> {
  if (kind === 'POSTGRES') return {}
  const parsed = httpConfigSchema.safeParse(value)
  if (!parsed.success) throw new MeasurementError('The source needs a base URL.')
  const { baseUrl, auth } = parsed.data
  const problem = checkUrl(baseUrl)
  if (problem) throw new MeasurementError(problem)
  if (/[?#]/.test(baseUrl)) {
    throw new MeasurementError(
      'The base URL cannot have a query string. Parameters go in the path of a mapping, and a key goes in the credential.',
    )
  }
  if (auth !== 'HEADER' && auth !== 'QUERY') return { baseUrl, auth }

  const credentialName = parsed.data.credentialName?.trim() ?? ''
  const place = auth === 'HEADER' ? 'header' : 'query parameter'
  if (!CREDENTIAL_NAME.test(credentialName)) {
    throw new MeasurementError(`Name the ${place} the credential is sent in.`)
  }
  if (auth === 'HEADER' && RESERVED_HEADERS.has(credentialName.toLowerCase())) {
    throw new MeasurementError(`The header ${credentialName} cannot carry a credential.`)
  }
  return { baseUrl, auth, credentialName }
}

/** Why a source cannot be saved with this secret, or null when it can. */
export function checkSecret(kind: SourceKind, config: unknown, secret: string | null): string | null {
  const given = secret?.trim() ?? ''
  if (kind === 'POSTGRES') {
    return /^postgres(ql)?:\/\//.test(given)
      ? null
      : 'A Postgres source needs a connection string starting with postgres://.'
  }
  const auth = httpConfigSchema.safeParse(config).data?.auth ?? 'NONE'
  if (auth === 'NONE') return given ? 'This source sends no credential, so none is stored.' : null
  if (!given) return 'This source needs a credential.'
  if (auth === 'BASIC' && !given.includes(':')) return 'A basic credential is written user:password.'
  return null
}

const SAMPLE_WINDOW: MeasurementWindow = {
  from: '2026-01-01T00:00:00.000Z',
  to: '2026-01-02T00:00:00.000Z',
}

/** Validates a query for a kind of source, without a window having to exist yet. */
export function parseQuery(kind: SourceKind, value: unknown): HttpQuery | PostgresQuery {
  if (kind === 'POSTGRES') {
    const parsed = postgresQuerySchema.safeParse(value)
    if (!parsed.success) throw new MeasurementError('The mapping needs a query.')
    const problem = checkSql(parsed.data.sql)
    if (problem) throw new MeasurementError(problem)
    return parsed.data
  }
  const parsed = httpQuerySchema.safeParse(value)
  if (!parsed.success) throw new MeasurementError('The mapping needs the path to the value.')
  const pathProblem = checkPath(parsed.data.path)
  if (pathProblem) throw new MeasurementError(pathProblem)
  httpRequestBody(parsed.data, SAMPLE_WINDOW)
  return parsed.data
}

/** Removes a secret, and any credential written into a URL, from a message. */
export function scrub(message: string, secret: string | null): string {
  const withoutSecret = secret ? message.replaceAll(secret, '****') : message
  return withoutSecret.replace(/\/\/[^/\s:@]+:[^@\s]+@/g, '//****@')
}

export interface AdapterRead {
  value: number
  /** What was asked of the source, with no secret in it. */
  query: string
}

export interface MeasurementAdapter {
  kind: SourceKind
  /** Throws a MeasurementError when the source cannot be read. */
  read(input: {
    config: unknown
    secret: string | null
    query: unknown
    window: MeasurementWindow | null
  }): Promise<AdapterRead>
}

export interface Reading {
  metric: string
  value: number
  sourceId: string
  sourceName: string
  sourceKind: SourceKind
  query: string
  window: MeasurementWindow | null
  readAt: string
}

export interface ReadFailure {
  metric: string
  sourceName: string
  reason: string
}

export type ReadResult = { ok: true; reading: Reading } | ({ ok: false } & ReadFailure)

function windowText(window: MeasurementWindow | null): string {
  return window ? ` for ${window.from} to ${window.to}` : ''
}

export function readingEvidence(reading: Reading): EvidenceItem {
  return {
    question: `What is the measured value of ${reading.metric}?`,
    answer: `${reading.value}${windowText(reading.window)}, read at ${reading.readAt}`,
    source: `${reading.sourceName} (${reading.sourceKind}): ${reading.query}`,
    retrievalState: 'RETRIEVED_AND_READ',
  }
}

export function failedReadEvidence(failure: ReadFailure): EvidenceItem {
  return {
    question: `What is the measured value of ${failure.metric}?`,
    answer: `Not read. ${failure.reason}`,
    source: failure.sourceName,
    retrievalState: 'ATTEMPTED_FAILED',
  }
}

/**
 * The claim a reading supports. `evidenceRef` is the position of the reading's
 * evidence in the task's evidence list, counted from 1.
 */
export function readingClaim(reading: Reading, evidenceRef: number): Claim {
  return {
    statement: `${reading.metric} = ${reading.value}${windowText(reading.window)}`,
    label: 'OBSERVED',
    basis: `Read from ${reading.sourceName} at ${reading.readAt}`,
    kind: 'QUANTITY',
    evidenceRefs: [evidenceRef],
    inputs: reading.query,
    method: 'Read from the source by the system. No agent calculated it.',
    metric: reading.metric,
  }
}

/** What the system read for one check. Kept on the task beside the report. */
export interface TaskMeasurement {
  readings: Reading[]
  failures: ReadFailure[]
}

const taskMeasurementSchema = z.object({
  readings: z.array(
    z.object({
      metric: z.string(),
      value: z.number(),
      sourceId: z.string(),
      sourceName: z.string(),
      sourceKind: z.enum(SOURCE_KINDS),
      query: z.string(),
      window: z.object({ from: z.string(), to: z.string() }).nullable(),
      readAt: z.string(),
    }),
  ),
  failures: z.array(z.object({ metric: z.string(), sourceName: z.string(), reason: z.string() })),
})

export function parseTaskMeasurement(value: unknown): TaskMeasurement | null {
  const parsed = taskMeasurementSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

function byMetric(a: { metric: string }, b: { metric: string }): number {
  return a.metric < b.metric ? -1 : a.metric > b.metric ? 1 : 0
}

/** Readings and failures, each in metric order, so a check lists them the same way every time. */
export function toTaskMeasurement(results: ReadResult[]): TaskMeasurement {
  return {
    readings: results.flatMap((result) => (result.ok ? [result.reading] : [])).sort(byMetric),
    failures: results
      .flatMap((result) =>
        result.ok
          ? []
          : [{ metric: result.metric, sourceName: result.sourceName, reason: result.reason }],
      )
      .sort(byMetric),
  }
}

export interface MeasuredReport {
  /** The reported actuals, with each metric that was read replaced by its reading. */
  actuals: Record<string, number>
  /** The run's evidence as it was recorded, then one item per read: readings first, then failures. */
  evidence: EvidenceItem[]
  /** The items the reads added to `evidence`, in the same order. */
  measuredEvidence: EvidenceItem[]
  /** The run's claims as written, then one claim per reading. */
  claims: Claim[]
  /** Positions in `claims`, counted from 0, of the run's claims a reading replaced, with the reason. */
  superseded: Record<number, string>
}

function supersededReason(reading: Reading, reported: unknown): string {
  const said = typeof reported === 'number' ? ` The run reported ${reported}.` : ''
  return `The system read ${reading.metric} = ${reading.value} from ${reading.sourceName}, and that is the value that was checked.${said}`
}

/**
 * Applies what the system read to what a run reported. Nothing in the report is
 * edited: a reading replaces the actual that is checked, and the run's claim
 * for that metric is superseded rather than removed.
 *
 * A claim is superseded only when its `metric` field names a metric that was
 * read. A claim that merely mentions the metric still stands, so a reading
 * cannot take an unobserved claim out of the close by accident. A failed read
 * changes no actual and supersedes no claim. With nothing read, the report
 * comes back as it was stored.
 */
export function applyMeasurement(
  report: {
    title: string
    actuals: Record<string, number>
    claims: Claim[]
    evidence: EvidenceItem[] | undefined
  },
  measurement: TaskMeasurement | null,
): MeasuredReport {
  if (!measurement || measurement.readings.length + measurement.failures.length === 0) {
    return {
      actuals: report.actuals,
      evidence: report.evidence ?? [],
      measuredEvidence: [],
      claims: report.claims,
      superseded: {},
    }
  }

  // The list the run was recorded with, so a reading's claim cites the same
  // position here as it does among the recorded findings.
  const recorded = runEvidence(report.title, report.evidence)
  const measuredEvidence = [
    ...measurement.readings.map(readingEvidence),
    ...measurement.failures.map(failedReadEvidence),
  ]
  const actuals = { ...report.actuals }
  const claims = [...report.claims]
  const superseded: Record<number, string> = {}

  measurement.readings.forEach((reading, index) => {
    const reason = supersededReason(reading, report.actuals[reading.metric])
    report.claims.forEach((claim, position) => {
      if (claim.metric?.trim() === reading.metric) superseded[position] = reason
    })
    actuals[reading.metric] = reading.value
    claims.push(readingClaim(reading, recorded.length + index + 1))
  })

  return {
    actuals,
    evidence: [...recorded, ...measuredEvidence],
    measuredEvidence,
    claims,
    superseded,
  }
}
