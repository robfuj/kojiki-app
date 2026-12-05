#!/usr/bin/env node
/**
 * Adds the insight store: one row per insight, and an append-only event log.
 * Idempotent — safe to run repeatedly.
 *
 * Run with: pnpm db:migrate-insights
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
  // Written once. An insight has no status column: its status is folded from
  // the events, so it cannot drift from the record.
  `CREATE TABLE IF NOT EXISTS kaizen_insights (
    "id" text PRIMARY KEY,
    "userId" text NOT NULL,
    "projectId" text NOT NULL,
    "taskId" text,
    "domain" text NOT NULL,
    "proposedBy" text NOT NULL,
    "proposedByTitle" text NOT NULL,
    "modelId" text,
    "payloadType" text NOT NULL,
    "abstraction" text,
    "payload" text NOT NULL,
    "shortForm" text NOT NULL,
    "trigger" text NOT NULL,
    "scope" text NOT NULL,
    "untestedScopes" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "remainingUncertainty" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "narrows" text,
    "supersedes" text,
    "sentinelEntryId" text,
    "createdAt" timestamp NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS kaizen_insights_user_idx ON kaizen_insights ("userId")`,

  // Append-only. There is deliberately no update or delete path in the app.
  // The sequence gives the events a total order that does not rely on the clock.
  `CREATE TABLE IF NOT EXISTS kaizen_insight_events (
    "id" text PRIMARY KEY,
    "sequence" bigserial NOT NULL,
    "userId" text NOT NULL,
    "insightId" text NOT NULL,
    "kind" text NOT NULL,
    "projectId" text,
    "taskId" text,
    "recordedBy" text NOT NULL,
    "detail" jsonb NOT NULL DEFAULT '{}'::jsonb,
    "sentinelEntryId" text,
    "recordedAt" timestamp NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS kaizen_insight_events_user_idx ON kaizen_insight_events ("userId", "sequence")`,
  `CREATE INDEX IF NOT EXISTS kaizen_insight_events_insight_idx ON kaizen_insight_events ("insightId")`,
  `CREATE INDEX IF NOT EXISTS kaizen_insight_events_task_idx ON kaizen_insight_events ("taskId")`,
]

const client = new pg.Client({ connectionString: process.env.DATABASE_URL })
await client.connect()

try {
  for (const step of STEPS) {
    await client.query(step)
  }
  console.log('insights migration complete')
} finally {
  await client.end()
}
