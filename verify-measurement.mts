import { verifyClaim } from '@/lib/claim-verification'
import { deriveCloseStatus } from '@/lib/contract'
import {
  MeasurementError,
  boundedSql,
  checkPath,
  checkSecret,
  checkSql,
  checkUrl,
  extractNumber,
  failedReadEvidence,
  httpRequestBody,
  httpRequestUrl,
  isBlockedAddress,
  measurementWindow,
  parseQuery,
  parseSourceConfig,
  readingClaim,
  readingEvidence,
  scrub,
  sqlStatement,
  type Reading,
} from '@/lib/measurement'
import { eq } from 'drizzle-orm'
import { db } from '@/lib/db'
import { measurementSources } from '@/lib/db/schema'
import { readSource } from '@/lib/measurement-adapters'
import {
  deleteProjectMeasurement,
  deleteSource,
  listMappings,
  listSources,
  readMetrics,
  saveMapping,
  saveSource,
} from '@/lib/measurement-store'
import { decryptSecret } from '@/lib/secrets'

let pass = 0
let fail = 0

function check(label: string, ok: boolean, detail = '') {
  if (ok) pass += 1
  else fail += 1
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${ok || !detail ? '' : ` — ${detail.slice(0, 200)}`}`)
}

function refuses(label: string, fn: () => unknown, match?: string) {
  try {
    fn()
    check(label, false, 'did not refuse')
  } catch (error) {
    const message = error instanceof MeasurementError ? error.message : `not a MeasurementError: ${error}`
    check(label, error instanceof MeasurementError && (!match || message.includes(match)), message)
  }
}

const now = new Date('2026-12-06T00:00:00.000Z')
const week = measurementWindow(7, now)

console.log('addresses')
for (const address of [
  '127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1',
  '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1', 'not-an-address',
  '::7f00:1', '2002:7f00:1::',
]) {
  check(`${address} is blocked`, isBlockedAddress(address))
}
for (const address of ['8.8.8.8', '172.32.0.1', '2606:4700::1111', '::ffff:8.8.8.8']) {
  check(`${address} is allowed`, !isBlockedAddress(address))
}

console.log('urls')
for (const url of [
  'http://api.example.com', 'https://localhost', 'https://user:pw@api.example.com',
  'https://127.0.0.1', 'https://2130706433', 'https://[::1]', 'https://db.internal', 'not a url',
]) {
  check(`${url} is refused`, checkUrl(url) !== null)
}
check('a public https URL is allowed', checkUrl('https://api.example.com/v1') === null)
check(
  'the window is written into the path, encoded',
  httpRequestUrl('https://api.example.com/v1/', '/count?since={from}', week).href ===
    'https://api.example.com/v1/count?since=2026-11-29T00%3A00%3A00.000Z',
)
refuses('a path cannot name another host', () => httpRequestUrl('https://api.example.com', '@evil.example', null), 'start with')
refuses('a path with a window needs one', () => httpRequestUrl('https://api.example.com', '/x?since={from}', null), 'window')
refuses('a private base URL is refused at read time', () => httpRequestUrl('https://10.0.0.1', '/x', null))

console.log('credentials stay out of URLs')
const api = 'https://api.example.com'
refuses('a base URL with a query string is refused', () => parseSourceConfig('HTTP', { baseUrl: `${api}/v1?api_key=abc` }), 'query string')
for (const path of ['/count?api_key=abc', '?accessToken=abc', '/x?since={from}&X-Signature=abc', '/x?apikey=abc']) {
  check(`the path ${path} is refused`, checkPath(path) !== null)
}
for (const path of ['', '/monkey', '/count?since={from}&author=ann&keyword=x']) {
  check(`the path "${path}" is allowed`, checkPath(path) === null)
}
refuses('a mapping whose path holds a key is refused', () => parseQuery('HTTP', { path: '/x?token=abc', valuePath: 'n' }), 'credential')
refuses('a path that holds a key is refused at read time', () => httpRequestUrl(api, '/x?token=abc', null), 'credential')
refuses('a header source names its header', () => parseSourceConfig('HTTP', { baseUrl: api, auth: 'HEADER' }), 'header')
refuses('a query source names its parameter', () => parseSourceConfig('HTTP', { baseUrl: api, auth: 'QUERY', credentialName: 'a b' }), 'query parameter')
refuses('a reserved header cannot carry a credential', () => parseSourceConfig('HTTP', { baseUrl: api, auth: 'HEADER', credentialName: 'Host' }), 'Host')
check(
  'a header source keeps the name of its header',
  JSON.stringify(parseSourceConfig('HTTP', { baseUrl: api, auth: 'HEADER', credentialName: ' X-Api-Key ' })) ===
    JSON.stringify({ baseUrl: api, auth: 'HEADER', credentialName: 'X-Api-Key' }),
)
check(
  'a bearer source drops a credential name',
  !('credentialName' in parseSourceConfig('HTTP', { baseUrl: api, auth: 'BEARER', credentialName: 'x' })),
)
check(
  'the window is written into a POST body',
  httpRequestBody({ method: 'POST', path: '', body: '{"since":"{from}"}', valuePath: 'n' }, week) ===
    '{"since":"2026-11-29T00:00:00.000Z"}',
)
refuses('a body that is not JSON is refused', () => httpRequestBody({ method: 'POST', path: '', body: '{since}', valuePath: 'n' }, null), 'JSON')
check('a GET sends no body', httpRequestBody({ method: 'GET', path: '', body: '{}', valuePath: 'n' }, null) === null)

console.log('values')
check('a nested number is found', extractNumber({ results: [[42]] }, 'results.0.0') === 42)
check('a numeric string is read', extractNumber({ count: '12.5' }, 'count') === 12.5)
refuses('a missing path is refused', () => extractNumber({ a: 1 }, 'b'), 'nothing at')
refuses('an inherited key is not followed', () => extractNumber({}, '__proto__'))
refuses('a value that is not a number is refused', () => extractNumber({ a: true }, 'a'), 'not a number')

console.log('sql')
check('a SELECT is allowed', checkSql('select count(*) from orders;') === null)
check('a WITH is allowed', checkSql('with o as (select 1) select count(*) from o') === null)
for (const sql of ['delete from orders', 'select 1; drop table orders', 'selection', 'select $3']) {
  check(`"${sql}" is refused`, checkSql(sql) !== null)
}
check(
  'window parameters are passed in order',
  JSON.stringify(sqlStatement('select count(*) from o where t >= $1 and t < $2;', week)) ===
    JSON.stringify({
      text: 'select count(*) from o where t >= $1 and t < $2',
      values: ['2026-11-29T00:00:00.000Z', '2026-12-06T00:00:00.000Z'],
    }),
)
refuses('a query with a parameter needs a window', () => sqlStatement('select $1', null), 'window')
check(
  'a query is wrapped so that at most two rows come back',
  boundedSql('select 1 -- note') === 'select * from (\nselect 1 -- note\n) as measured limit 2',
)

console.log('windows and secrets')
check('no window is no window', measurementWindow(null, now) === null)
refuses('a window of zero days is refused', () => measurementWindow(0, now))
refuses('a window over the limit is refused', () => measurementWindow(400, now))
check('Postgres needs a connection string', checkSecret('POSTGRES', {}, 'secret') !== null)
check('a connection string is accepted', checkSecret('POSTGRES', {}, 'postgres://u:p@db.example.com/x') === null)
check('no credential is stored for a source that sends none', checkSecret('HTTP', { baseUrl: 'https://a.example', auth: 'NONE' }, 'key') !== null)
check('a bearer source needs a credential', checkSecret('HTTP', { baseUrl: 'https://a.example', auth: 'BEARER' }, null) !== null)
check('a basic credential needs a colon', checkSecret('HTTP', { baseUrl: 'https://a.example', auth: 'BASIC' }, 'key') !== null)
refuses('a mapping with a write is refused', () => parseQuery('POSTGRES', { sql: 'update o set x = 1' }))
refuses('an HTTP mapping needs the path to the value', () => parseQuery('HTTP', { path: '/x' }))
check(
  'a secret is removed from a message',
  scrub('failed for postgres://u:hunter2@db.example.com/x with hunter2', 'hunter2') ===
    'failed for postgres://****@db.example.com/x with ****',
)

console.log('claims')
const reading: Reading = {
  metric: 'weekly_orders',
  value: 42,
  sourceId: 's1',
  sourceName: 'Orders database',
  sourceKind: 'POSTGRES',
  query: 'select count(*) from orders where created_at >= $1',
  window: week,
  readAt: now.toISOString(),
}
const claim = readingClaim(reading, 1)
check('a reading is evidence that was retrieved and read', readingEvidence(reading).retrievalState === 'RETRIEVED_AND_READ')
check('a reading is an OBSERVED quantity', claim.label === 'OBSERVED' && claim.kind === 'QUANTITY')
const verified = verifyClaim(claim, [readingEvidence(reading)])
check('the claim from a reading verifies', verified.status === 'VERIFIED', verified.reason)
const failed = failedReadEvidence({ metric: 'weekly_orders', sourceName: 'Orders database', reason: 'Timed out.' })
check('a failed read is evidence that was attempted and failed', failed.retrievalState === 'ATTEMPTED_FAILED')
check('a claim resting on a failed read does not verify', verifyClaim(claim, [failed]).status === 'UNSUPPORTED')
check(
  'a task whose only claim is a verified reading can close complete',
  deriveCloseStatus({
    verdict: 'PASS',
    blockedBy: null,
    premiseCheck: { state: 'HELD', finding: 'held' },
    claims: [claim],
    verifications: [verified],
    unknowns: [],
    hasFrame: true,
  }).status === 'CLOSED_COMPLETE',
)

console.log('adapters refuse without connecting')
const httpQuery = { path: '/x', valuePath: 'n' }
for (const baseUrl of ['https://localhost', 'https://169.254.169.254', 'http://api.example.com']) {
  const outcome = await readSource({ kind: 'HTTP', config: { baseUrl }, secret: null, query: httpQuery, window: null })
  check(`HTTP ${baseUrl} is not read`, !outcome.ok)
}
const loopback = await readSource({
  kind: 'POSTGRES',
  config: {},
  secret: 'postgres://u:hunter2@127.0.0.1/db',
  query: { sql: 'select 1' },
  window: null,
})
check('Postgres on a loopback address is not read', !loopback.ok && loopback.reason.includes('private'))
check('the refusal does not repeat the password', !loopback.ok && !loopback.reason.includes('hunter2'))
const write = await readSource({
  kind: 'POSTGRES',
  config: {},
  secret: 'postgres://u:p@db.example.com/db',
  query: { sql: 'delete from projects' },
  window: null,
})
check('a write is refused before any connection', !write.ok && write.reason.includes('single SELECT'))

console.log('live reads')
if (process.env.VERIFY_LIVE !== '1') {
  console.log('  skipped: set VERIFY_LIVE=1 to read a public URL and the app database (read only)')
} else {
  const downloads = await readSource({
    kind: 'HTTP',
    config: { baseUrl: 'https://api.npmjs.org' },
    secret: null,
    query: { path: '/downloads/point/last-week/react', valuePath: 'downloads' },
    window: null,
  })
  check('a number is read from a public JSON URL', downloads.ok && downloads.value > 0, downloads.ok ? '' : downloads.reason)

  // npm ignores both. This shows the request still works and the record omits the credential.
  for (const [auth, credentialName] of [['HEADER', 'X-Verify-Key'], ['QUERY', 'verify_key']]) {
    const keyed = await readSource({
      kind: 'HTTP',
      config: { baseUrl: 'https://api.npmjs.org', auth, credentialName },
      secret: 'verify-credential',
      query: { path: '/downloads/point/last-week/react', valuePath: 'downloads' },
      window: null,
    })
    check(
      `a ${auth} credential is sent and left out of the record`,
      keyed.ok && keyed.value > 0 && !keyed.query.includes('verify'),
      keyed.ok ? keyed.query : keyed.reason,
    )
  }

  const database = process.env.DATABASE_URL ?? null
  const readDb = (sql: string, window = week) =>
    readSource({ kind: 'POSTGRES', config: {}, secret: database, query: { sql }, window })

  const count = await readDb('select count(*) from projects')
  check('a count is read from Postgres', count.ok && count.value >= 0, count.ok ? '' : count.reason)
  const readOnly = await readDb("select (current_setting('transaction_read_only') = 'on')::int")
  check('the query runs in a read-only transaction', readOnly.ok && readOnly.value === 1, readOnly.ok ? '' : readOnly.reason)
  const days = await readDb('select extract(epoch from ($2::timestamptz - $1::timestamptz)) / 86400')
  check('the window reaches the query as $1 and $2', days.ok && days.value === 7, days.ok ? String(days.value) : days.reason)
  const rows = await readDb('select 1 union all select 2')
  check('a query returning two rows is refused', !rows.ok && rows.reason.includes('more than one row'), rows.ok ? '' : rows.reason)
  const many = await readDb('select generate_series(1, 200000)')
  check('a query returning many rows is refused', !many.ok && many.reason.includes('more than one row'), many.ok ? '' : many.reason)
  const none = await readDb('select 1 where false')
  check('a query returning no rows is refused', !none.ok && none.reason.includes('no rows'), none.ok ? '' : none.reason)
  const comment = await readDb('select count(*) from projects -- trailing comment')
  check('a query ending in a comment is read', comment.ok, comment.ok ? '' : comment.reason)
  // `where false` deletes nothing even if every guard were to fail.
  const writing = await readDb('with d as (delete from measurement_mappings where false returning 1) select count(*) from d')
  check('a write inside a WITH is refused by the database', !writing.ok, writing.ok ? String(writing.value) : writing.reason)
  const text = await readDb("select 'abc'")
  check('a value that is not a number is refused', !text.ok && text.reason.includes('not a number'), text.ok ? '' : text.reason)
}

console.log('store')
const databaseUrl = process.env.DATABASE_URL
if (process.env.VERIFY_STORE !== '1' || !databaseUrl) {
  console.log('  skipped: set VERIFY_STORE=1 to save, read and delete one source and mapping under a throwaway project id')
} else {
  const userId = `verify-${crypto.randomUUID()}`
  const projectId = userId
  const metric = 'verify_projects'
  try {
    const source = await saveSource({
      userId,
      projectId,
      kind: 'POSTGRES',
      name: 'App database',
      config: {},
      secret: databaseUrl,
    })
    const [row] = await db.select().from(measurementSources).where(eq(measurementSources.id, source.id))
    check(
      'the credential is stored sealed',
      !!row?.secret && !row.secret.includes(databaseUrl) && decryptSecret(row.secret) === databaseUrl,
    )
    check(
      'the view of a source has no credential',
      !('secret' in source) && !JSON.stringify(source).includes(databaseUrl),
    )

    const mapping = { userId, projectId, sourceId: source.id, metric, windowDays: null }
    await saveMapping({ ...mapping, query: { sql: 'select 1' } })
    await saveMapping({ ...mapping, query: { sql: 'select count(*) from projects' } })
    const mappings = await listMappings(userId, projectId)
    check(
      'saving a metric again replaces its mapping',
      mappings.length === 1 && JSON.stringify(mappings[0].query).includes('count'),
    )
    const foreign = await saveMapping({
      ...mapping,
      userId: 'someone-else',
      query: { sql: 'select 1' },
    }).then(
      () => 'saved',
      (error: Error) => error.message,
    )
    check('another user cannot map to this source', foreign === 'Source not found.', foreign)

    const [read] = await readMetrics(userId, projectId, [metric, 'unmapped'])
    check(
      'a mapped metric is read through the stored credential',
      read?.ok === true && read.reading.value >= 0,
      read && !read.ok ? read.reason : 'no result',
    )
    check('an unmapped metric is absent', (await readMetrics(userId, projectId, ['unmapped'])).length === 0)
    check('another user reads nothing', (await readMetrics('someone-else', projectId, [metric])).length === 0)

    await deleteSource('someone-else', source.id)
    check('another user cannot delete the source', (await listSources(userId, projectId)).length === 1)
    await deleteSource(userId, source.id)
    check(
      'deleting a source removes its mappings',
      (await listSources(userId, projectId)).length === 0 &&
        (await listMappings(userId, projectId)).length === 0,
    )
  } finally {
    await deleteProjectMeasurement(userId, projectId)
  }
}

console.log(`${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
