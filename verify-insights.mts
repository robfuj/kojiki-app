import { eq, inArray } from 'drizzle-orm'
import { resolveModelOutsideFamilies } from '@/lib/ai'
import { db } from '@/lib/db'
import {
  kaizenInsightEvents,
  kaizenInsights,
  sentinelKeys,
  subAgentTasks,
} from '@/lib/db/schema'
import {
  decideInsight,
  insightsForBrief,
  loadInsightView,
  recordSurfaced,
  recordTaskInsights,
  surfacedForTask,
} from '@/lib/insight-store'
import {
  applyDecision,
  buildInsightView,
  currentReview,
  deriveReviewVerdict,
  evaluateInsight,
  foldStatus,
  insightBriefSection,
  insightGaps,
  modelFamily,
  normaliseProposal,
  selectForBrief,
  type InsightEvent,
  type InsightRecord,
  type ReviewAnswers,
} from '@/lib/insights'

let pass = 0
let fail = 0
function check(label: string, ok: boolean, detail = '') {
  if (ok) { pass++; console.log(`  ok   ${label}`) }
  else { fail++; console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`) }
}
async function throws(label: string, fn: () => Promise<unknown>, match?: string) {
  try { await fn(); check(label, false, 'did not throw') }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    check(label, match ? message.includes(match) : true, message)
  }
}

// ---------------------------------------------------------------------------
// The rules, with no database
// ---------------------------------------------------------------------------

const insight: InsightRecord = {
  id: 'I-0000000001',
  projectId: 'p1',
  taskId: 't0',
  domain: 'engineering',
  proposedBy: 'engineering/reviewer',
  proposedByTitle: 'Reviewer',
  modelId: 'anthropic/model-a',
  payloadType: 'GUIDANCE',
  abstraction: 'PATTERN',
  payload: 'Run the cheapest test of the premise before building on it.',
  shortForm: 'Test the premise first.',
  trigger: 'A task whose premise has not been tested.',
  scope: 'Engineering tasks',
  untestedScopes: [],
  remainingUncertainty: [],
  narrows: null,
  supersedes: null,
  createdAt: new Date('2026-01-01'),
}

let sequence = 0
function event(kind: InsightEvent['kind'], detail: Record<string, unknown>, taskId = 't1', projectId = 'p1'): InsightEvent {
  sequence += 1
  return {
    id: `e${sequence}`,
    insightId: insight.id,
    kind,
    sequence,
    projectId,
    taskId,
    recordedBy: 'verify',
    recordedAt: new Date(),
    detail,
  }
}
const support = (taskId: string, projectId: string, over: Record<string, unknown> = {}) =>
  event('ASSESSMENT', {
    verdict: 'APPLIED', why: 'The trigger held.', evidence: 'SUPPORTING',
    wouldContradict: 'The premise test failing after the build.', looked: true,
    how: 'Ran the test first.', found: 'It held.', modelId: 'anthropic/model-a', ...over,
  }, taskId, projectId)
const contradiction = (taskId: string, projectId: string) =>
  support(taskId, projectId, { evidence: 'CONTRADICTING' })

console.log('proposal')
check('a proposal with no practice is dropped', normaliseProposal({ payload: '   ' }) === null)
const normal = normaliseProposal({ payload: ' Line one\nline two ', trigger: 'x', abstraction: 'CASE', narrows: '[I-1]' })
check('a proposal is reduced to one line', normal?.payload === 'Line one line two')
check('an unknown abstraction is not kept', normal?.abstraction === null)
check('the payload type defaults to guidance', normal?.payloadType === 'GUIDANCE')
check('brackets round an id are stripped', normal?.narrows === 'I-1')
check('a complete insight has no gaps', insightGaps(insight).length === 0)
check('a missing trigger is a gap', insightGaps({ ...insight, trigger: ' ' }).includes('NO_TRIGGER'))
check('a question is a gap', insightGaps({ ...insight, payloadType: 'QUESTION' }).includes('IS_QUESTION'))
check('no abstraction is a gap', insightGaps({ ...insight, abstraction: null }).includes('NOT_GENERAL'))

console.log('\npromotion rule')
const three = [support('t1', 'p1'), support('t2', 'p1'), support('t3', 'p2')]
const atBar = evaluateInsight(insight, three)
check('3 tested runs across 2 projects reach the bar', atBar.atBar && atBar.runs.length === 3 && atBar.projects.length === 2)
check('3 runs in 1 project do not', !evaluateInsight(insight, [support('t1', 'p1'), support('t2', 'p1'), support('t3', 'p1')]).atBar)
check('2 runs do not', !evaluateInsight(insight, [support('t1', 'p1'), support('t3', 'p2')]).atBar)
const untested = evaluateInsight(insight, [support('t1', 'p1'), support('t2', 'p1'), support('t3', 'p2', { looked: false })])
check('support without a test is not counted', !untested.atBar && untested.untested.length === 1 && untested.runs.length === 2)
check('"none possible here" is not a test', evaluateInsight(insight, [support('t1', 'p1', { wouldContradict: 'None possible here' })]).runs.length === 0)
check('support from a run that did not apply it is not counted', evaluateInsight(insight, [support('t1', 'p1', { verdict: 'NOT_APPLIED' })]).runs.length === 0)
check('two reports from one run count once', evaluateInsight(insight, [support('t1', 'p1'), support('t1', 'p1')]).runs.length === 1)
check('a gap blocks the bar whatever the evidence', !evaluateInsight({ ...insight, scope: '' }, three).atBar)
const contradicted = [...three, contradiction('t4', 'p2')]
const open = evaluateInsight(insight, contradicted)
check('a contradiction after the latest support is open', !open.atBar && open.contradictions[0]?.open === true)
const answered = evaluateInsight(insight, [...contradicted, support('t5', 'p2')])
check('a later counted support closes it', answered.atBar && answered.contradictions[0]?.open === false)
check('new evidence changes the key', atBar.key !== open.key && open.key !== answered.key)

console.log('\nstatus')
check('no decision and no contradiction is a candidate', foldStatus(three, atBar) === 'CANDIDATE')
check('an open contradiction is unresolved', foldStatus(contradicted, open) === 'UNRESOLVED')
const status = (value: string, key: string) => event('STATUS', { status: value, key })
check('the owner adopting it is adopted', foldStatus([...three, status('ADOPTED', atBar.key)], atBar) === 'ADOPTED')
check('a later decision wins', foldStatus([...three, status('ADOPTED', atBar.key), status('WITHDRAWN', atBar.key)], atBar) === 'WITHDRAWN')
check('a deferral holds on the same evidence', foldStatus([...three, status('NOT_NOW', atBar.key)], atBar) === 'NOT_NOW')
const afterDeferral = [...three, status('NOT_NOW', atBar.key), support('t6', 'p2')]
check('a deferral lapses when the evidence changes', foldStatus(afterDeferral, evaluateInsight(insight, afterDeferral)) === 'CANDIDATE')
const afterRejection = [...three, status('REJECTED', atBar.key), support('t7', 'p2')]
check('a rejection does not lapse', foldStatus(afterRejection, evaluateInsight(insight, afterRejection)) === 'REJECTED')
check('an unknown status is ignored', foldStatus([...three, status('PROMOTED', atBar.key)], atBar) === 'CANDIDATE')

console.log('\nreview and decision')
const review = (verdict: string, key: string) => event('REVIEW', { key, verdict, reason: 'r', failures: [], modelId: 'google/model-b' })
check('with no review the insight can be reviewed, not adopted', (() => { const v = buildInsightView(insight, three); return v.canReview && !v.canAdopt })())
check('an agreeing review allows adoption', (() => { const v = buildInsightView(insight, [...three, review('AGREES', atBar.key)]); return v.canAdopt && !v.canReview })())
check('a disagreeing review allows neither', (() => { const v = buildInsightView(insight, [...three, review('DISAGREES', atBar.key)]); return !v.canAdopt && !v.canReview })())
check('an unusable review can be asked for again', buildInsightView(insight, [...three, review('NOT_USABLE', atBar.key)]).canReview)
check('a review of older evidence does not count', currentReview([...three, review('AGREES', 'older')], atBar.key) === null)
check('below the bar there is nothing to review', !buildInsightView(insight, [support('t1', 'p1')]).canReview)
check('adoption below the bar is refused', 'refused' in applyDecision(buildInsightView(insight, [support('t1', 'p1')]), 'ADOPT'))
check('adoption without an agreeing review is refused', 'refused' in applyDecision(buildInsightView(insight, three), 'ADOPT'))
check('a candidate can be deferred', 'status' in applyDecision(buildInsightView(insight, three), 'NOT_NOW'))
check('only adopted guidance can be withdrawn', 'refused' in applyDecision(buildInsightView(insight, three), 'WITHDRAW'))
check('a rejected insight cannot be deferred', 'refused' in applyDecision({ status: 'REJECTED', canAdopt: false }, 'NOT_NOW'))

const labelled = [
  { label: 'S1', taskId: 't1', projectId: 'p1' },
  { label: 'S2', taskId: 't2', projectId: 'p1' },
  { label: 'S3', taskId: 't3', projectId: 'p2' },
]
const yes = (label: string) => ({ event: label, q1: 'YES' as const, q1Quote: '', q2: 'YES' as const, q2Quote: '' })
const agreeing: ReviewAnswers = {
  insight: { a: 'YES', aQuote: '', b: 'YES', bQuote: '', bObjective: '2', c: 'NO', cQuote: '', d: 'NO', dQuote: '', dInsight: 'none', e: 'YES', eQuote: '', f: 'YES', fQuote: '' },
  events: [yes('S1'), yes('S2'), yes('S3')],
  contradictions: [],
  verdict: 'AGREES',
  reason: '',
}
check('answers that meet the rule agree', deriveReviewVerdict(agreeing, labelled, []).verdict === 'AGREES')
check('an insight about Kojiki itself disagrees', deriveReviewVerdict({ ...agreeing, insight: { ...agreeing.insight, c: 'YES' } }, labelled, []).verdict === 'DISAGREES')
check('an undecidable answer disagrees', deriveReviewVerdict({ ...agreeing, insight: { ...agreeing.insight, f: 'UNDECIDABLE' } }, labelled, []).verdict === 'DISAGREES')
check('two passing runs disagree', deriveReviewVerdict({ ...agreeing, events: [yes('S1'), yes('S2')] }, labelled, []).verdict === 'DISAGREES')
check('passing runs in one project disagree', deriveReviewVerdict({ ...agreeing, events: [yes('S1'), yes('S2'), { ...yes('S3'), q2: 'NO' }] }, labelled, []).verdict === 'DISAGREES')
check('a contradiction not covered disagrees', deriveReviewVerdict(agreeing, labelled, ['C1']).verdict === 'DISAGREES')
check('a covered contradiction agrees', deriveReviewVerdict({ ...agreeing, contradictions: [{ event: 'C1', covered: 'YES', quote: '' }] }, labelled, ['C1']).verdict === 'AGREES')
check('the reviewer disagreeing is enough to disagree', deriveReviewVerdict({ ...agreeing, verdict: 'DISAGREES' }, labelled, []).verdict === 'DISAGREES')
check('the reviewer agreeing is not enough to agree', deriveReviewVerdict({ ...agreeing, insight: { ...agreeing.insight, a: 'NO' } }, labelled, []).verdict === 'DISAGREES')
check('an event label the packet did not contain is ignored', deriveReviewVerdict({ ...agreeing, events: [yes('S1'), yes('S2'), yes('S9')] }, labelled, []).verdict === 'DISAGREES')

console.log('\nbrief')
const view = (id: string, domain: string, events: InsightEvent[], over: Partial<InsightRecord> = {}) =>
  buildInsightView({ ...insight, id, domain, ...over }, events.map((item) => ({ ...item, insightId: id })))
const adopted = view('I-A', 'finance', [...three, review('AGREES', atBar.key), status('ADOPTED', atBar.key)])
const candidate = view('I-C', 'engineering', [support('t1', 'p1')])
const otherCandidate = view('I-D', 'finance', [])
const rejected = view('I-R', 'engineering', [status('REJECTED', '|')])
const question = view('I-Q', 'engineering', [], { payloadType: 'QUESTION' })
const brief = selectForBrief([adopted, otherCandidate, candidate, rejected, question], 'engineering')
check('adopted guidance is shown', brief.adopted.map((item) => item.id).join() === 'I-A')
check('candidates are shown, own department first', brief.candidates.map((item) => item.id).join() === 'I-C,I-D')
check('a rejected insight is never shown', !brief.candidates.some((item) => item.id === 'I-R'))
check('an insight the rule cannot promote is not shown', !brief.candidates.some((item) => item.id === 'I-Q'))
check('at most three candidates are shown', selectForBrief(['1', '2', '3', '4', '5'].map((n) => view(`I-${n}`, 'engineering', [])), 'engineering').candidates.length === 3)
const section = insightBriefSection(brief) ?? ''
check('the brief names each insight by id', section.includes('[I-A]') && section.includes('[I-C]'))
check('the brief separates guidance from candidates', section.indexOf('ADOPTED GUIDANCE') < section.indexOf('INSIGHTS TO ASSESS') && section.includes('not adopted'))
check('nothing to show adds nothing to the brief', insightBriefSection({ adopted: [], candidates: [] }) === null)

console.log('\nmodel family')
check('the family is the maker', modelFamily('anthropic/model-a') === 'anthropic')
check('a rolling alias keeps its family', modelFamily('~OpenAI/latest') === 'openai')
check('no model has no family', modelFamily(null) === null)

// ---------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------

console.log('\nstore')
// The store seals Sentinel entries, which are never deleted, and two of them
// are signed as the project owner. The ledger they land in is named, not picked.
const targetProjectId = process.env.VERIFY_PROJECT_ID
if (!targetProjectId) {
  console.log('  skipped: set VERIFY_PROJECT_ID to the project whose ledger these checks may write to')
  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(fail === 0 ? 0 : 1)
}
const [key] = await db.select().from(sentinelKeys).where(eq(sentinelKeys.projectId, targetProjectId)).limit(1)
if (!key) { console.log(`  no sentinel key for project ${targetProjectId}`); process.exit(1) }
console.log(`  project: ${key.projectId}`)

const marker = `verify-insights ${crypto.randomUUID()}`
type TaskRow = typeof subAgentTasks.$inferSelect
const task = (title: string) =>
  ({
    id: crypto.randomUUID(),
    userId: key.userId,
    projectId: key.projectId,
    objectiveId: 'verify-insights',
    parentSpecialistKey: 'verify',
    subAgentKey: 'insights',
    subAgentTitle: 'Insight verifier',
    title,
    modelUsedId: 'anthropic/model-a',
  }) as TaskRow

const proposer = task('Propose')
const reader = task('Read')
const proposal = {
  payload: `Run the cheapest test of the premise before building on it. ${marker}`,
  shortForm: 'Test the premise first.',
  trigger: 'A task whose premise has not been tested.',
  scope: 'Engineering tasks',
  abstraction: 'PATTERN',
}
const created: string[] = []

try {
  const first = await recordTaskInsights(proposer, { verdicts: [], proposal, validationResult: 'PASS' })
  if (first.proposedInsightId) created.push(first.proposedInsightId)
  check('a proposal is recorded as an insight', /^I-\d{10}$/.test(first.proposedInsightId ?? ''), String(first.proposedInsightId))
  const insightId = first.proposedInsightId as string

  const again = await recordTaskInsights(proposer, { verdicts: [], proposal, validationResult: 'PASS' })
  check('checking the same task again records nothing new', again.proposedInsightId === insightId)
  const repeat = await recordTaskInsights(task('Repeat'), { verdicts: [], proposal, validationResult: 'PASS' })
  check('the same practice from another run is not recorded twice', repeat.proposedInsightId === null && repeat.duplicateOf === insightId)

  const stored = await loadInsightView(key.userId, insightId)
  check('a new insight is a candidate', stored.status === 'CANDIDATE' && stored.evaluation.runs.length === 0)
  check('a candidate is offered to the next brief', (await insightsForBrief(key.userId, 'verify')).candidates.some((item) => item.id === insightId))

  await recordSurfaced(reader, { adopted: [], candidates: [stored] })
  check('what a task was shown is recorded', (await surfacedForTask(key.userId, reader.id)).join() === insightId)

  const verdict = {
    insightId: `[${insightId}]`, verdict: 'APPLIED', why: 'The trigger held.', evidence: 'SUPPORTING',
    wouldContradict: 'The premise test failing after the build.', looked: true, how: 'Ran it first.', found: 'It held.',
  }
  const assessed = await recordTaskInsights(reader, {
    verdicts: [verdict, { ...verdict, insightId: 'I-9999999999' }],
    proposal: null,
    validationResult: 'PASS',
  })
  check('a verdict on a shown insight is recorded; one on an unshown insight is dropped', assessed.assessed === 1, String(assessed.assessed))
  const twice = await recordTaskInsights(reader, { verdicts: [verdict], proposal: null, validationResult: 'PASS' })
  check('a verdict is recorded once per task', twice.assessed === 0)
  const stranger = await recordTaskInsights(task('Stranger'), { verdicts: [verdict], proposal: null, validationResult: 'PASS' })
  check('a task that was not shown the insight cannot add evidence to it', stranger.assessed === 0)

  const after = await loadInsightView(key.userId, insightId)
  check('the tested support is counted', after.evaluation.runs.length === 1 && after.assessments[0]?.counted === true)

  const decision = { userId: key.userId, projectId: key.projectId, insightId }
  await throws('the store refuses adoption below the bar', () => decideInsight({ ...decision, decision: 'ADOPT' }), 'reached the bar')
  await decideInsight({ ...decision, decision: 'NOT_NOW' })
  check('the owner can defer', (await loadInsightView(key.userId, insightId)).status === 'NOT_NOW')
  await decideInsight({ ...decision, decision: 'REJECT', reason: 'verify' })
  check('the owner can reject', (await loadInsightView(key.userId, insightId)).status === 'REJECTED')
  check('a rejected insight leaves the brief', !(await insightsForBrief(key.userId, 'verify')).candidates.some((item) => item.id === insightId))
  await throws('a rejected insight cannot be withdrawn', () => decideInsight({ ...decision, decision: 'WITHDRAW' }), 'adopted guidance')

  const route = await resolveModelOutsideFamilies(key.userId, ['anthropic'])
  console.log(`  second opinion would run on: ${route?.modelId ?? 'no model outside the family is reachable'}`)
  check('the second opinion never comes from an excluded family', route === null || modelFamily(route.modelId) !== 'anthropic')
} finally {
  // The store has no delete path; these rows are the script's own.
  if (created.length > 0) {
    await db.delete(kaizenInsightEvents).where(inArray(kaizenInsightEvents.insightId, created))
    for (const id of created) await db.delete(kaizenInsights).where(eq(kaizenInsights.id, id))
  }
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
