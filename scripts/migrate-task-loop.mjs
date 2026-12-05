#!/usr/bin/env node
/**
 * Adds the column that holds the ids of the SYNAPSIS stages a task has recorded.
 * Idempotent — safe to run repeatedly.
 *
 * Run with: pnpm db:migrate-task-loop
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

// Nullable, so a task dispatched before the task loop reads as "no stages
// recorded" and is framed on first touch.
const STEPS = [`ALTER TABLE sub_agent_tasks ADD COLUMN IF NOT EXISTS "synapsisRefs" jsonb`]

const client = new pg.Client({ connectionString: process.env.DATABASE_URL })
await client.connect()

try {
  for (const step of STEPS) {
    await client.query(step)
  }
  console.log('task-loop migration complete')
} finally {
  await client.end()
}
