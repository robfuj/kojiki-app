# Measurement adapters (Phase 3)

Phase 1 made a task close on verified claims. Phase 2 stored insights. Phase 3
lets the system read a metric from a real source itself, so that a number is
OBSERVED because the system read it, not because a sub-agent said so.

## Decisions

- **Two kinds of source.** `HTTP` reads one number from a JSON response over
  https. `POSTGRES` runs one SELECT that returns one row and takes its first
  column. An analytics product with a JSON API is an `HTTP` source; there is no
  adapter per product.
- **The system reads, the agent does not.** A reading becomes one evidence item
  (`RETRIEVED_AND_READ`) and one claim (`OBSERVED`, `QUANTITY`). The existing
  `verifyClaim` accepts that claim unchanged. A read that fails becomes evidence
  with `ATTEMPTED_FAILED` and never produces a value.
- **Credentials are sealed.** A source's credential is encrypted with
  `lib/secrets.ts` and decrypted only inside `readMetrics`. `SourceView` is the
  only shape that leaves the server and has no credential in it, only a hint
  (last four characters, or the host of a connection string).
- **A credential never sits in a URL.** A base URL has no query string, and a
  path is refused when a parameter name looks like a credential (`api_key`,
  `token`, `signature` and the like). A path is stored unsealed and repeated in
  the record of every reading, which reaches the Sentinel ledger. An API that
  wants its key in a custom header or a query parameter uses the `HEADER` or
  `QUERY` auth with `credentialName`; the key is added at request time and left
  out of the record.
- **A source cannot reach a private address.** Only https. Loopback, private,
  link-local and reserved addresses are refused, both as written and as
  resolved. The HTTP adapter checks the address at connection time; the Postgres
  adapter resolves the host, checks it, and connects to that address. Redirects
  are not followed. A path stays on the origin of the source, because the
  credential is sent with it.
- **A Postgres source is guarded against writes.** The text must be one SELECT
  or WITH with no inner semicolon; it runs through the extended protocol, which
  accepts one statement; it runs inside `BEGIN READ ONLY`, then rolls back; and
  it runs as a subquery (`boundedSql`), where Postgres refuses a WITH that
  writes. None of this stops a SELECT from calling a function with side effects,
  such as `pg_terminate_backend`, so give the source a read-only database role.
- **Reads are bounded.** The subquery has `limit 2`, so a query that returns a
  million rows sends two. `readMetrics` reads three metrics at a time.
- **One mapping per metric in a project.** A mapping names a source, a query and
  an optional window in days. The window reaches an HTTP query as `{from}` and
  `{to}`, and a Postgres query as `$1` and `$2`.
- **Limits.** 10 seconds per read, 1 MB per response, a window of 1 to 366 days.

## Files

- `lib/measurement.ts` — rules with no I/O: schemas, URL and SQL checks, window,
  and the conversion of a reading into evidence and a claim.
- `lib/measurement-adapters.ts` — the two adapters and `readSource`, which never
  throws.
- `lib/measurement-store.ts` — `saveSource`, `listSources`, `deleteSource`,
  `saveMapping`, `readMetrics`. Every query is scoped by `userId`. The caller
  checks that the project belongs to the user.
- `app/actions/measurement.ts` — the server actions. Each checks that the
  project belongs to the signed-in user, and returns `{ ok: false, error }` for
  a refusal that is safe to show.
- `lib/db/schema.ts` — `measurementSources`, `measurementMappings`.
- `scripts/migrate-measurement.mjs` — creates both tables. Idempotent.
- `verify-measurement.mts` — the checks.

## Status

- [x] Rules, adapters and store
- [x] Checks pass, including live reads
- [x] `pnpm db:migrate-measurement` run; the store is checked against the database
- [x] Server actions for sources and mappings, with a project ownership check
- [x] `deleteProject` deletes the project's sources and mappings, as its first
      step, so a failure there leaves the project whole
- [x] Review fixes: credentials kept out of URLs, `HEADER` and `QUERY` auth,
      bounded Postgres reads, three reads at a time, IPv4 embedded in IPv6
- [ ] Rate limit `testMetric` before the settings UI exposes it. It makes the
      server send a request to any public host, as often as it is called.
- [ ] Smaller review findings, not yet fixed: a `;` or `$1` inside a string
      literal is refused; a query using only `$2` gets two parameters; a
      Postgres read can take about 40 seconds (four steps of 10); `sslmode` is
      ignored and a verified certificate is always required; a connection string
      is checked only by its prefix when saved; the remove actions return ok for
      an id that does not exist.
- [ ] `checkTask`: read the mapped metrics, use the readings as the actuals for
      those metrics, and append their evidence and claims before
      `recordTaskCheck`. Decide what happens to an agent's own claim about a
      metric the system has read.
- [ ] Settings UI to add a source, test it and map a metric
- [ ] Show on the task which actuals were read by the system

## Checks

```
bash node_modules/.bin/tsc --noEmit -p .

NODE_PATH="$PWD/node_modules/next/dist/compiled" npx tsx --conditions=react-server \
  --env-file=/vercel/share/.env.project verify-measurement.mts
```

`verify-measurement.mts` seals no Sentinel entry and writes nothing by default.
With `VERIFY_STORE=1` it saves one source and one mapping under a throwaway
project id, reads through them, and deletes them. With
`VERIFY_LIVE=1` it also reads a public npm download count and runs SELECTs
against `DATABASE_URL` inside a read-only transaction.
