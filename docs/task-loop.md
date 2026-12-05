# Task loop and claim verification (roadmap Phase 1)

Read this file first when resuming Phase 1. It replaces re-reading the chat history and `v0_plans/practical-design.md`.

## What Phase 1 does

- **1a.** Tasks run the seven SYNAPSIS stages in order through the strict engine in `lib/engine/synapsis/`, instead of the unordered upserts that were in `lib/engine/causal.ts`.
- **1b.** Each claim in a sub-agent's report is verified against the evidence recorded for that task. The close status counts an `OBSERVED` claim only when it verified.

## Files

| File | Role |
|---|---|
| `lib/contract.ts` | Schemas for evidence items and claims, `deriveCloseStatus`, the sub-agent prompt |
| `lib/claim-verification.ts` | Pure `verifyClaim` and `verifyClaims` (ported from the original `claim_verification.py`) |
| `lib/engine/synapsis/task-loop.ts` | `frameTask`, `recordTaskRun`, `recordTaskCheck`, `learnForTask` |
| `lib/engine/synapsis/close.ts` | `recordOutcome` verifies claims and derives the close status |
| `app/actions/tasks.ts` | Calls the four task-loop functions |
| `components/workspace/task-contract.tsx` | Shows the evidence list and the reason under each unsupported claim |
| `scripts/migrate-task-loop.mjs` | Adds the nullable `synapsisRefs` column to `sub_agent_tasks` |
| `verify-synapsis.mts` | Checks for the engine, the close rules and the claim rules |

## Decisions

1. **Stage ids** live in `sub_agent_tasks.synapsisRefs` (JSON): `problemId`, `findingIds`, `interpretationId`, `strategyId`, `outputId`, `outcomeId`, `learningId`.
2. **Lifecycle mapping:**
   - Dispatch records frame.
   - Run records evidence, interpret, strategise and output.
   - Check records outcome.
   - Escalate or reabsorb records learn, once per task.
3. **A task with no stored frame** (dispatched before the contract) skips the engine. Its close status comes from the same pure functions.
4. **A task framed before this change** is framed on first touch. A task reported before this change has its run stages recorded at check, from the stored report.
5. **A re-run** records new run stages and replaces the stored ids, so the outcome verifies claims against the evidence of the latest run only.
6. **A run that reports no evidence** records one finding with state `NOT_ATTEMPTED`.
7. **Retrieval states** are the contract's four. Rows written with the old three values are read as: `retrieved` is `RETRIEVED_AND_READ`, `partial` is `RETRIEVED_PARTIAL`, `unavailable` is `ATTEMPTED_FAILED`.
8. **Claims cite evidence by position** in the report's evidence list, starting at 1 (`evidenceRefs`).
9. **Verification statuses** are `VERIFIED`, `UNSUPPORTED` and `NOT_CHECKED`. `NOT_CHECKED` is for `ASSUMED`, `HYPOTHESIS` and `UNKNOWN`, which assert nothing as established. The plan named only the first two.
10. **Claim rules:**
    - Any asserted claim needs a basis, and every cited position must exist.
    - `ABSENCE` needs a cited search that was attempted. A denied search does not count.
    - `QUANTITY` needs `inputs` and `method`.
    - `COMPLETION` needs `observedEffect`.
    - `OBSERVED` needs cited evidence in state `RETRIEVED_AND_READ`.
11. **The sub-agent's claim is never edited.** Verifications are stored beside it, in `result.claimVerifications` on the task and in `evaluations.claimVerifications` on the outcome.
12. **Outcome scores:** `PASS` is `met` and converged. `LEARNING` is `partial`. `FAIL` is `missed`. Neither of the last two converges.
13. **Learn stage redefinition** for an outcome that did not converge:
    - On escalation: the redefinition given, or a line naming the error class and the layer that now decides.
    - On reabsorbing a `LEARNING` result: the learning case carried forward.
14. **Framing class:** the framing schema requires a Kaizen class. A dispatched task has not failed, so it is framed as `L0` until an escalation names the real class.
15. **File name:** the verifier is `lib/claim-verification.ts`, not `lib/contract/verify-claims.ts` as the plan said, because `lib/contract.ts` already exists.
16. **Removed:** `recordProblem`, `recordOutput`, `recordOutcome` and `recordLearning` in `lib/engine/causal.ts`. `recordExperience` in `lib/kaizen.ts` no longer writes a learning row.

## Known effects

- Sub-agents have no tools in a run. An `OBSERVED` claim therefore verifies only when it cites a source given in the brief and marked as read. Most tasks will close `CLOSED_PARTIAL` until measurement adapters exist (Phase 3).
- Each task seals about eight Sentinel entries: frame, one per finding, interpret, strategise, output, outcome and learn.
- `synapsis_problems` rows written before this change, keyed by the task id, stay in place.

## Status

Update this list as work lands.

- [x] Schemas, verifier and close rules (`lib/contract.ts`, `lib/claim-verification.ts`)
- [x] Engine changes (`frame.ts`, `close.ts`) and `task-loop.ts`
- [x] `app/actions/tasks.ts` wired; `causal.ts` and `kaizen.ts` cleaned up
- [x] UI: evidence list and unsupported reasons
- [x] Migration script written
- [x] Migration run against the database
- [x] Type check passes (`pnpm exec tsc --noEmit`)
- [x] `verify-synapsis.mts` updated and run: 54 passed, 0 failed
- [ ] One task dispatched, run and checked in the browser

## Running the checks

```sh
node --env-file-if-exists=/vercel/share/.env.project scripts/migrate-task-loop.mjs

NODE_PATH="$PWD/node_modules/next/dist/compiled" npx --yes tsx --conditions=react-server \
  --env-file=/vercel/share/.env.project verify-synapsis.mts
```

- `NODE_PATH` is required. `lib/db/index.ts` imports `server-only`, which is not an installed package: Next supplies it at bundle time from `node_modules/next/dist/compiled`. Without `NODE_PATH` the script stops with `Cannot find module 'server-only'` before it reaches the database.
- `--conditions=react-server` makes that import resolve to the empty module instead of the one that throws.
- The script writes its own rows to the SYNAPSIS tables of one project, seals Sentinel entries for them, and deletes the rows when it finishes.
