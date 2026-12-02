#!/usr/bin/env node
/**
 * Adds the Synapse operating-contract columns: the frame on problems and tasks,
 * and the closing status and labelled claims on outcomes and tasks.
 * Idempotent — safe to run repeatedly.
 *
 * Run with: pnpm db:migrate-synapse-contract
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

// All nullable or defaulted, so rows written before the contract stay valid and
// read as "no frame, no close" rather than as a claimed complete close.
const STEPS = [
  `ALTER TABLE synapsis_problems
     ADD COLUMN IF NOT EXISTS "premise" text,
     ADD COLUMN IF NOT EXISTS "cheapestTest" text`,
  `ALTER TABLE synapsis_outcomes
     ADD COLUMN IF NOT EXISTS "closeStatus" text,
     ADD COLUMN IF NOT EXISTS "claims" jsonb NOT NULL DEFAULT '[]'::jsonb,
     ADD COLUMN IF NOT EXISTS "unknowns" jsonb NOT NULL DEFAULT '[]'::jsonb`,
  `ALTER TABLE sub_agent_tasks
     ADD COLUMN IF NOT EXISTS "frame" jsonb,
     ADD COLUMN IF NOT EXISTS "closeStatus" text`,
]

const client = new pg.Client({ connectionString: process.env.DATABASE_URL })
await client.connect()

try {
  for (const step of STEPS) {
    await client.query(step)
  }
  console.log('synapse-contract migration complete')
} finally {
  await client.end()
}
