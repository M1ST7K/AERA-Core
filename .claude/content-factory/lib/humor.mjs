// HUMOR ENGINE v1.0 (spec 0.1 + owner directive 28.11). One record per comedic concept; the stages are data so the
// ledger can refuse a joke that skipped them. The engine never certifies "funny": only owner labels and audience
// metrics do, and the experiment log compares it with plain generation on the same task and budget.
import { createHash } from 'node:crypto'

export const BRANCHES = [
  'observational',
  'satire',
  'absurdism',
  'post-irony',
  'anti-humor',
  'deadpan',
  'social',
  'visual',
  'cultural-remix',
]
export const OPERATORS = [
  'misdirection',
  'literalization',
  'escalation',
  'anthropomorphism',
  'status-reversal',
  'juxtaposition',
  'overstatement',
  'understatement',
  'rule-of-three',
  'recontextualization',
  'dramatic-irony',
  'hidden-motivation',
  'register-shift',
  'anti-climax',
  'visual-contradiction',
  'comic-specificity',
  'callback',
  'absurd-logic',
  'taboo-tension',
  'parody',
]
export const FILTER_TESTS = [
  'predictability',
  'substitution',
  'compression',
  'explanation',
  'novelty',
  'specificity',
  'logic',
  'visual',
  'natural_language',
  'punchline',
  'context',
  'meme_dna',
  // v1.1 (owner 28.11): no forced puns, no jargon for its own sake, don't spoil an already funny fact, keep it short
  'forced_pun',
  'jargon',
  'news_already_funny',
  'brevity',
]
export const MAX_PUNCH_WORDS = 14
export const MAX_TEXT_WORDS = 30
export const FRESH_DAYS = 10
export const LAYOUTS = [
  'text-only',
  'tweet-style',
  'caption-over-image',
  'image-only',
  'two-panel',
  'chat',
  'notice',
  'ui-screen',
  'list',
  'video',
]
export const FORMATS = [
  'photo',
  'chat',
  'collage',
  'carousel',
  'visual-scene',
  'parody',
  'screen-meme',
  'short-text',
  'video',
  'absurd-visual',
  'reaction-meme',
  'found-artifact',
]

export function emptyHumor() {
  return { version: 1, concepts: [], experiments: [] }
}

const filled = (v) => typeof v === 'string' && v.trim().length > 0

// Stages 1–4: a concept exists only with a real observation and a stated contradiction.
export function premiseProblems(c) {
  const p = []
  if (!filled(c.observation?.text)) p.push('stage 1: observation missing')
  if (!/^https:\/\/\S+/.test(c.observation?.source_url ?? ''))
    p.push('stage 1: observation needs a source_url (no invented facts or trends)')
  for (const k of ['reality', 'expectation', 'contradiction', 'unspoken_truth', 'specific_detail'])
    if (!filled(c.premise?.[k])) p.push(`stage 2: premise.${k} missing`)
  for (const k of ['target_assumption', 'connector', 'reinterpretation'])
    if (!filled(c.assumption_map?.[k])) p.push(`stage 3: assumption_map.${k} missing`)
  const ops = c.operators ?? []
  if (!ops.length) p.push('stage 4: no comedic operator')
  if (ops.length > 3) p.push('stage 4: more than 3 operators — pick the strongest, not all')
  for (const o of ops) if (!OPERATORS.includes(o)) p.push(`stage 4: unknown operator ${o}`)
  if (!BRANCHES.includes(c.branch)) p.push(`stage 5: unknown branch ${c.branch}`)
  if (c.format && !c.premise_locked_at)
    p.push('stage 8: format chosen before the premise was locked')
  return p
}

// Stage 6: every test recorded; predictability is decided by a separate predictor, never by the author.
export function filterProblems(c) {
  const p = []
  const f = c.filter ?? {}
  for (const t of FILTER_TESTS) {
    if (!f[t] || !['pass', 'fail'].includes(f[t].result)) p.push(`stage 6: ${t} not recorded`)
    else if (f[t].result === 'fail')
      p.push(`stage 6: failed ${t}${f[t].note ? ` (${f[t].note})` : ''}`)
  }
  const pr = c.predictability
  if (!pr?.predictor || !Array.isArray(pr.guesses) || !pr.guesses.length)
    p.push('stage 6: predictability needs guesses from a separate predictor branch')
  else if (pr.predictor === c.author) p.push('stage 6: predictor must not be the author')
  else if (pr.guessed && c.branch !== 'anti-humor')
    p.push('stage 6: predictor guessed the punchline — find a less obvious direction')
  return p
}

const words = (t) => (t ?? '').split(/\s+/).filter(Boolean).length

// Stages 7–11 before a concept may feed a ledger slot.
export function productionProblems(c, { fileExists, now } = {}) {
  const p = [...premiseProblems(c), ...filterProblems(c)]
  if (c.punchline && words(c.punchline) > MAX_PUNCH_WORDS)
    p.push(`stage 9: punchline ${words(c.punchline)} words > ${MAX_PUNCH_WORDS}`)
  if (c.final_text && words(c.final_text) > MAX_TEXT_WORDS)
    p.push(`stage 9: final text ${words(c.final_text)} words > ${MAX_TEXT_WORDS}`)
  if (!LAYOUTS.includes(c.layout)) p.push(`stage 8: layout missing or unknown (${c.layout})`)
  // facts: every factual claim verified by a separate agent and still fresh
  if (c.observation?.kind !== 'evergreen') {
    const fc = c.fact_check
    if (!fc || fc.status !== 'verified' || !fc.verifier || !(fc.sources ?? []).length)
      p.push('stage 1: factual claim not verified by news-verifier')
    else if (fc.verifier === c.author) p.push('stage 1: verifier must not be the author')
    if (now && c.observation?.date) {
      const age = (Date.parse(now) - Date.parse(c.observation.date)) / 86400000
      if (age > FRESH_DAYS) p.push(`stage 1: news is ${Math.round(age)} days old (> ${FRESH_DAYS})`)
    } else if (!c.observation?.date) p.push('stage 1: observation.date missing (freshness unknown)')
  }
  for (const k of ['first_seen', 'expectation', 'switch'])
    if (!filled(c.timing?.[k])) p.push(`stage 7: timing.${k} missing`)
  if (!FORMATS.includes(c.format)) p.push(`stage 8: format missing or unknown (${c.format})`)
  if (!filled(c.final_text) && c.format !== 'absurd-visual') p.push('stage 9: final_text missing')
  const r = c.blind_review
  if (!r?.reviewer) p.push('stage 10: blind review missing')
  else {
    if (r.reviewer === c.author) p.push('stage 10: reviewer must differ from author')
    if (r.saw_author_rationale) p.push('stage 10: reviewer saw the author rationale')
    if (r.verdict !== 'keep') p.push(`stage 10: blind review verdict ${r.verdict}`)
  }
  if (!c.production?.image_path) p.push('stage 11: no rendered file')
  else if (fileExists && !fileExists(c.production.image_path))
    p.push(`stage 11: rendered file missing ${c.production.image_path}`)
  if (!c.production?.post_render_review) p.push('stage 11: editorial check after render missing')
  return p
}

export function addConcept(store, concept, now) {
  const id =
    concept.concept_id ??
    `H-${createHash('sha256').update(`${concept.run_id}|${concept.observation?.text}|${concept.assumption_map?.reinterpretation}`).digest('hex').slice(0, 8)}`
  if (store.concepts.some((c) => c.concept_id === id)) throw new Error(`DUPLICATE_CONCEPT ${id}`)
  const c = { ...concept, concept_id: id, created_at: now, audience: null, owner_label: null }
  if (!premiseProblems({ ...c, format: undefined }).length) c.premise_locked_at = now
  store.concepts.push(c)
  return c
}

export function updateConcept(store, id, patch, now) {
  const c = store.concepts.find((x) => x.concept_id === id)
  if (!c) throw new Error(`UNKNOWN_CONCEPT ${id}`)
  if (patch.owner_label !== undefined || patch.audience !== undefined)
    throw new Error('owner_label/audience are set only by the owner or by metrics')
  Object.assign(c, patch, { updated_at: now })
  if (!c.premise_locked_at && !premiseProblems({ ...c, format: undefined }).length)
    c.premise_locked_at = now
  return c
}

// Stage 5/6 summary for a run: how many concepts per branch, how many survive the filter.
export function runSummary(store, runId) {
  const cs = store.concepts.filter((c) => c.run_id === runId)
  const branches = new Set(cs.map((c) => c.branch))
  return {
    run_id: runId,
    concepts: cs.length,
    branches: branches.size,
    premise_ok: cs.filter((c) => !premiseProblems(c).length).length,
    filter_ok: cs.filter((c) => !premiseProblems(c).length && !filterProblems(c).length).length,
    produced: cs.filter((c) => !productionProblems(c).length).length,
    warnings: [
      ...(cs.length < 12 ? [`only ${cs.length} concepts (aim 12–24)`] : []),
      ...(branches.size < 4 ? [`only ${branches.size} branches`] : []),
    ],
  }
}

// A batch of finals must not repeat one layout (owner 28.11: "новость сверху, фото посередине, шутка снизу").
export function batchProblems(concepts) {
  const p = []
  const seen = {}
  for (const c of concepts) {
    seen[c.layout] = (seen[c.layout] ?? 0) + 1
  }
  for (const [layout, n] of Object.entries(seen))
    if (n > 1) p.push(`batch: layout ${layout} used ${n} times`)
  const ops = {}
  for (const c of concepts) for (const o of c.operators ?? []) ops[o] = (ops[o] ?? 0) + 1
  const top = Object.entries(ops).sort((a, b) => b[1] - a[1])[0]
  if (top && concepts.length >= 3 && top[1] === concepts.length)
    p.push(`batch: every final uses operator ${top[0]}`)
  return p
}

// Stage 12: engine vs plain generation on the same task and budget; no claim without owner/audience data.
export function compareArms(experiment) {
  const arm = (name) => {
    const items = experiment.items.filter((i) => i.arm === name)
    const labeled = items.filter((i) => i.owner_label)
    const fwd = labeled.filter((i) => i.owner_label === 'forward').length
    return { n: items.length, labeled: labeled.length, forward: fwd }
  }
  const engine = arm('engine')
  const baseline = arm('baseline')
  const sameBudget = engine.n === baseline.n
  let verdict = 'not enough data'
  if (!sameBudget) verdict = 'invalid: arms have different budgets'
  else if (engine.labeled === engine.n && baseline.labeled === baseline.n && engine.n >= 3)
    verdict =
      engine.forward > baseline.forward
        ? 'engine ahead on this sample (not proof)'
        : engine.forward < baseline.forward
          ? 'baseline ahead on this sample'
          : 'no difference on this sample'
  return { task: experiment.task, engine, baseline, verdict }
}
