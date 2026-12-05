# Insight store (roadmap Phase 2)

Read this file first when resuming Phase 2. It replaces re-reading the chat history and `v0_plans/practical-design.md`.

## What Phase 2 does

- A sub-agent may propose one reusable insight in its report. The learning case stays a case and is not turned into an insight.
- Each dispatched brief lists adopted guidance to follow and a few candidates to test. The report returns a verdict on each one it was shown.
- An insight that reaches the promotion bar can be given a second opinion by a model from a different family.
- Only the owner adopts, defers, rejects or withdraws.

## Files

| File | Role |
|---|---|
| `lib/insights.ts` | Pure rules: proposal clean-up, gaps, the promotion rule, status, review verdict, owner decisions, brief selection and text, report fields and prompt |
| `lib/insight-store.ts` | Database reads and writes. Every write seals a Sentinel entry first |
| `lib/insight-review.ts` | Builds the review packet, picks the reviewing model, runs and records the second opinion |
| `lib/ai.ts` | `resolveModelOutsideFamilies`: a model whose family is not in an excluded list |
| `app/actions/insights.ts` | `listInsights`, `requestInsightReview`, `decideOnInsight` |
| `app/actions/tasks.ts` | Adds insights to the brief at dispatch, asks for verdicts at run, records them at check |
| `components/workspace/insight-card.tsx` | One insight: where it stands against the rule, its evidence, the review and the owner's buttons |
| `components/workspace/tabs/learning-tab.tsx` | Insights section, with learning cases moved to their own Cases section |
| `components/workspace/task-contract.tsx` | Shows the verdicts and the proposal a task returned |
| `scripts/migrate-insights.mjs` | Creates `kaizen_insights` and `kaizen_insight_events` |
| `verify-insights.mts` | Checks for the rules and the store |

## Decisions

1. **Two tables.** `kaizen_insights` holds one row per insight. `kaizen_insight_events` is an append-only log with four kinds: `SURFACED`, `ASSESSMENT`, `REVIEW`, `STATUS`. Append-only is kept in code, as it is for `sentinel_entries`; no database trigger enforces it.
2. **No status column.** The status is derived from the events each time: `CANDIDATE`, `UNRESOLVED`, `ADOPTED`, `NOT_NOW`, `REJECTED`, `WITHDRAWN`, `SUPERSEDED`.
3. **Insights belong to the user, not to one project.** A candidate proposed in one project is offered to briefs in the user's other projects. This is what lets it gather evidence across two projects. Deleting a project does not delete its insights.
4. **Brief selection.** Up to 6 adopted and up to 3 candidates, the task's own department first. Rejected insights and insights with a gap are never shown.
5. **What a task was shown** is recorded as `SURFACED` events at dispatch. A verdict on an insight the task was not shown is dropped, so a run cannot add evidence to an insight of its choosing.
6. **Evidence is recorded at check, not at run**, once per task and insight. A re-run does not count twice.
7. **Counted support** is a verdict of `APPLIED` with evidence `SUPPORTING` that was tested: the report says what would have contradicted the insight and that it looked. "None possible here" is not a test. Each run counts once.
8. **Gaps** block promotion whatever the evidence: no short form, no trigger, no scope, no abstraction level (`PATTERN` or `PRINCIPLE`), or a payload that is a question.
9. **Promotion bar:** 3 counted runs across 2 projects, no gap, and no contradiction later than the latest counted support.
10. **Contradictions.** A contradiction is closed by a later counted support. The original `lesson.py` required every contradiction to be answered; this is the looser reading, taken from the roadmap's "no later contradiction".
11. **Second opinion.**
    - The reviewer's family must differ from the family that wrote the insight and from every family behind a counted run.
    - There is no fallback to the same family. If no other family can be reached, the review fails with a message.
    - The verdict is recomputed from the reviewer's answers. The reviewer saying `AGREES` is not enough; the reviewer saying `DISAGREES` is.
    - A review is tied to the evidence it saw. New evidence makes it stale. A verdict cannot be re-rolled on the same evidence unless it was `NOT_USABLE`.
12. **No owner override.** Adoption is refused below the bar and without a current agreeing review. With one project, or with runs that test nothing, no insight can be adopted. This follows the roadmap as written and can be loosened in `applyDecision`.
13. **A deferral lapses** when the evidence changes. A rejection does not.
14. **Adopting an insight that names the guidance it replaces** marks that guidance `SUPERSEDED` in the same step.
15. **Sentinel volume.** One entry per proposal, one per task for all its verdicts, one per review, one per decision. Entry types: `insight_proposed`, `insight_assessed`, `insight_reviewed`, `insight_decided`. A decision is signed as the owner.
16. **Duplicates.** The same practice proposed by a second run is not stored again; the run is told which insight it matches.

## Status

Update this list as work lands.

- [x] Rules (`lib/insights.ts`)
- [x] Schema and migration script
- [x] Store, second-opinion review and task wiring
- [x] Learning tab, insight card and task card
- [x] Migration run against the database: both tables and four indexes exist
- [x] Type check passes (`bash node_modules/.bin/tsc --noEmit -p .`)
- [x] `verify-insights.mts` run: 76 passed, 0 failed (60 rule checks, 16 store checks)
- [ ] A second opinion run against a real model. The checks resolve the reviewing model but do not call it
- [ ] Insights section and a task's verdicts seen in the browser. Not done: the preview needs a sign-in the agent does not have

## Running the checks

```sh
node --env-file-if-exists=/vercel/share/.env.project scripts/migrate-insights.mjs

# Rule checks only. Writes nothing.
NODE_PATH="$PWD/node_modules/next/dist/compiled" npx --yes tsx --conditions=react-server \
  --env-file=/vercel/share/.env.project verify-insights.mts

# Rule and store checks.
VERIFY_PROJECT_ID=<project id> NODE_PATH="$PWD/node_modules/next/dist/compiled" npx --yes tsx \
  --conditions=react-server --env-file=/vercel/share/.env.project verify-insights.mts
```

- `NODE_PATH` and `--conditions=react-server` are needed for the reason given in `docs/task-loop.md`.
- The store checks write one insight and its events, then delete them.
- The store checks also seal 4 Sentinel entries in the named project's ledger. These are never deleted, and 2 are signed as that project's owner. Name a ledger where that is acceptable.
- The run recorded above used project `3e1635f3-f77f-46dc-b7ed-3f00ae94d8bc`. Its project row was deleted earlier and only its ledger remains. The Phase 1 verification entries are in the same ledger.
- `verify-synapsis.mts` still picks its project with an unordered `limit(1)`. Today that returns the same leftover ledger, but nothing guarantees it.
