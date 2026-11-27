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

// Stages 7–11 before a concept may feed a ledger slot.
export function productionProblems(c, { fileExists } = {}) {
  const p = [...premiseProblems(c), ...filterProblems(c)]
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
