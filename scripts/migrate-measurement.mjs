#!/usr/bin/env node
/**
 * Adds measurement sources and the mapping from a metric to a source.
 * Idempotent — safe to run repeatedly.
 *
 * Run with: pnpm db:migrate-measurement
 */
import { readFileSync } from 'node:fs'
import pg from 'pg'

function loadEnv() {
  for (const file of ['.env.development.local', '.env.local', '.env']) {
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    for (const line of text.split('\n')) {
      const match = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/)
      if (match && process.env[match[1]] === undefined) {
        process.env[match[1]] = match[2].replace(/^["']|["']$/g, '')
      }
    }
  }
}

loadEnv()

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set')
  process.exit(1)
}

const STEPS = [
  // "secret" holds the credential sealed by lib/secrets.ts, never plaintext.
  `CREATE TABLE IF NOT EXISTS measurement_sources (
    "id" text PRIMARY KEY,
    "userId" text NOT NULL,
    "projectId" text NOT NULL,
    "kind" text NOT NULL,
    "name" text NOT NULL,
    "config" jsonb NOT NULL DEFAULT '{}'::jsonb,
    "secret" text,
    "secretHint" text,
    "createdAt" timestamp NOT NULL DEFAULT now(),
    "updatedAt" timestamp NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS measurement_sources_project_idx
     ON measurement_sources ("userId", "projectId")`,
  `CREATE TABLE IF NOT EXISTS measurement_mappings (
    "id" text PRIMARY KEY,
    "userId" text NOT NULL,
    "projectId" text NOT NULL,
    "sourceId" text NOT NULL,
    "metric" text NOT NULL,
    "query" jsonb NOT NULL DEFAULT '{}'::jsonb,
    "windowDays" integer,
    "createdAt" timestamp NOT NULL DEFAULT now(),
    "updatedAt" timestamp NOT NULL DEFAULT now()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS measurement_mappings_project_metric_unique
     ON measurement_mappings ("projectId", "metric")`,
]

const client = new pg.Client({ connectionString: process.env.DATABASE_URL })
await client.connect()

try {
  for (const step of STEPS) {
    await client.query(step)
  }
  console.log('measurement migration complete')
} finally {
  await client.end()
}
