import 'server-only'
import { lookup } from 'node:dns'
import { request } from 'node:https'
import type { LookupFunction } from 'node:net'
import { Client, type QueryArrayConfig } from 'pg'
import {
  MeasurementError,
  boundedSql,
  READ_TIMEOUT_MS,
  RESPONSE_BYTES_MAX,
  checkUrl,
  extractNumber,
  httpConfigSchema,
  httpQuerySchema,
  httpRequestBody,
  httpRequestUrl,
  isBlockedAddress,
  isIpLiteral,
  postgresQuerySchema,
  scrub,
  sqlStatement,
  toNumber,
  type AdapterRead,
  type HttpConfig,
  type MeasurementAdapter,
  type MeasurementWindow,
  type SourceKind,
} from '@/lib/measurement'

const PRIVATE_ADDRESS = 'The host resolves to a private or reserved address, so it cannot be read.'

function resolvePublic(host: string): Promise<{ address: string; family: number }[]> {
  return new Promise((resolve, reject) => {
    lookup(host, { all: true }, (error, addresses) => {
      if (error) {
        reject(new MeasurementError('The host could not be found.'))
      } else if (addresses.length === 0 || addresses.some((item) => isBlockedAddress(item.address))) {
        reject(new MeasurementError(PRIVATE_ADDRESS))
      } else {
        resolve(addresses)
      }
    })
  })
}

// Checks the address the socket is about to connect to, so a host that resolves
// differently between a check and the connection cannot reach a private address.
const guardedLookup: LookupFunction = (hostname, options, callback) => {
  resolvePublic(hostname).then(
    (addresses) => {
      if (options.all) callback(null, addresses)
      else callback(null, addresses[0].address, addresses[0].family)
    },
    (error: Error) => callback(error, []),
  )
}

function credentialName(config: HttpConfig): string {
  if (!config.credentialName) {
    throw new MeasurementError('This source does not name where its credential is sent.')
  }
  return config.credentialName
}

function httpHeaders(config: HttpConfig, secret: string | null, hasBody: boolean) {
  const headers: Record<string, string> = {
    accept: 'application/json',
    'user-agent': 'kojiki-measurement',
  }
  if (hasBody) headers['content-type'] = 'application/json'
  if (config.auth === 'NONE') return headers
  if (!secret) throw new MeasurementError('No credential is stored for this source.')
  if (config.auth === 'QUERY') return headers
  if (config.auth === 'HEADER') {
    headers[credentialName(config).toLowerCase()] = secret
    return headers
  }
  headers.authorization =
    config.auth === 'BEARER'
      ? `Bearer ${secret}`
      : `Basic ${Buffer.from(secret).toString('base64')}`
  return headers
}

function requestJson(
  url: URL,
  method: string,
  headers: Record<string, string>,
  body: string | null,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      url,
      { method, headers, lookup: guardedLookup, signal: AbortSignal.timeout(READ_TIMEOUT_MS) },
      (response) => {
        const status = response.statusCode ?? 0
        if (status < 200 || status >= 300) {
          response.resume()
          reject(
            new MeasurementError(
              status >= 300 && status < 400
                ? 'The source redirected, and redirects are not followed.'
                : `The source answered with status ${status}.`,
            ),
          )
          return
        }
        const chunks: Buffer[] = []
        let size = 0
        response.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > RESPONSE_BYTES_MAX) {
            outgoing.destroy(new MeasurementError('The response is too large to read.'))
            return
          }
          chunks.push(chunk)
        })
        response.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
          } catch {
            reject(new MeasurementError('The source did not return JSON.'))
          }
        })
        response.on('error', reject)
      },
    )
    outgoing.on('error', reject)
    if (body) outgoing.write(body)
    outgoing.end()
  })
}

const httpAdapter: MeasurementAdapter = {
  kind: 'HTTP',
  async read({ config: rawConfig, secret, query: rawQuery, window }) {
    const config = httpConfigSchema.parse(rawConfig)
    const query = httpQuerySchema.parse(rawQuery)
    const url = httpRequestUrl(config.baseUrl, query.path, window)
    const body = httpRequestBody(query, window)
    const headers = httpHeaders(config, secret, body !== null)
    // Described before the credential is added, so the record never holds it.
    const asked = `${query.method} ${url.origin}${url.pathname}${url.search}, value at ${query.valuePath}`
    if (config.auth === 'QUERY' && secret) {
      const pair = `${encodeURIComponent(credentialName(config))}=${encodeURIComponent(secret)}`
      url.search = url.search ? `${url.search}&${pair}` : `?${pair}`
    }
    const data = await requestJson(url, query.method, headers, body)
    return { value: extractNumber(data, query.valuePath), query: asked }
  },
}

const postgresAdapter: MeasurementAdapter = {
  kind: 'POSTGRES',
  async read({ secret, query: rawQuery, window }) {
    if (!secret) throw new MeasurementError('No connection string is stored for this source.')
    const statement = sqlStatement(postgresQuerySchema.parse(rawQuery).sql, window)

    let url: URL
    try {
      url = new URL(secret)
    } catch {
      throw new MeasurementError('The connection string is not valid.')
    }
    // The same host rules as a URL read over https.
    const hostProblem = checkUrl(`https://${url.host}`)
    if (hostProblem) throw new MeasurementError(hostProblem)
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const address = isIpLiteral(host) ? host : (await resolvePublic(host))[0].address

    // Connects to the address that was checked, and verifies the certificate
    // against the name that was given.
    const client = new Client({
      host: address,
      port: Number(url.port || 5432),
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      database: decodeURIComponent(url.pathname.slice(1)),
      options: url.searchParams.get('options') ?? undefined,
      ssl: isIpLiteral(host) ? true : { servername: host },
      connectionTimeoutMillis: READ_TIMEOUT_MS,
      statement_timeout: READ_TIMEOUT_MS,
      query_timeout: READ_TIMEOUT_MS,
    })
    await client.connect()
    try {
      await client.query('BEGIN READ ONLY')
      // The extended protocol accepts one statement only. pg reads `queryMode`,
      // but its published types do not list it.
      const config: QueryArrayConfig<string[]> & { queryMode: 'extended' } = {
        text: boundedSql(statement.text),
        values: statement.values,
        rowMode: 'array',
        queryMode: 'extended',
      }
      const result = await client.query(config)
      await client.query('ROLLBACK')
      if (result.rows.length !== 1) {
        const found = result.rows.length === 0 ? 'no rows' : 'more than one row'
        throw new MeasurementError(`The query returned ${found}. It must return exactly one.`)
      }
      return { value: toNumber(result.rows[0][0]), query: statement.text }
    } finally {
      await client.end().catch(() => undefined)
    }
  },
}

const ADAPTERS: Record<SourceKind, MeasurementAdapter> = {
  HTTP: httpAdapter,
  POSTGRES: postgresAdapter,
}

function failureReason(error: unknown, secret: string | null): string {
  if (error instanceof MeasurementError) return error.message
  if (error instanceof Error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') {
      return 'The source did not answer in time.'
    }
    return `The source could not be read: ${scrub(error.message, secret)}`
  }
  return 'The source could not be read.'
}

/** Reads one value from a source. Never throws: a failure comes back as a reason. */
export async function readSource(input: {
  kind: SourceKind
  config: unknown
  secret: string | null
  query: unknown
  window: MeasurementWindow | null
}): Promise<({ ok: true } & AdapterRead) | { ok: false; reason: string }> {
  try {
    return { ok: true, ...(await ADAPTERS[input.kind].read(input)) }
  } catch (error) {
    return { ok: false, reason: failureReason(error, input.secret) }
  }
}
