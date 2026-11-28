// Editorial cycle (docs/media/EDITORIAL_POLICY §5, PRODUCTION_PROTOCOL §1, §4; skills aera-content-cycle,
// aera-blind-edit). Every material: create → SMM / client / viewer critique → fix → recheck → visual QA of the
// actual file. Max three rounds per run, then HOLD with a blocker and a proposal. APPROVED is the owner's.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

export const STATUSES = [
  'DRAFT',
  'REVIEWED',
  'APPROVED',
  'PRODUCTION',
  'RENDER_QA',
  'RELEASE_READY',
  'PUBLISHED',
  'MEASURED',
  'HOLD',
]
export const ROLES = ['smm', 'client', 'viewer']
export const MAX_ROUNDS = 3
const SEVERITIES = ['critical', 'major', 'minor']

export function emptyCycles() {
  return { version: 1, records: {} }
}

export function fileSha(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function blocking(defect) {
  return defect.severity === 'critical' || defect.severity === 'major'
}

// Problems of one round; empty means the round is a complete critique → fix → recheck loop.
export function roundProblems(round, author) {
  const p = []
  const all = []
  for (const role of ROLES) {
    const c = round.critiques?.[role]
    if (!c) {
      p.push(`critique ${role} missing`)
      continue
    }
    if (!c.reviewer) p.push(`critique ${role}: reviewer missing`)
    const defects = c.defects ?? []
    if (!defects.length && (c.no_defect_reason ?? '').length < 20)
      p.push(`critique ${role}: no concrete defect and no reasoned "no defect" note`)
    for (const d of defects) {
      if (!d.id || !d.locator || !d.issue)
        p.push(`critique ${role}: defect needs id, locator and issue`)
      if (!SEVERITIES.includes(d.severity)) p.push(`critique ${role}: severity of ${d.id}`)
      all.push(d)
    }
  }
  if (!round.critiques || ROLES.every((r) => round.critiques[r]?.reviewer === author))
    p.push(
      'all three critiques are self-review: record at least one separate reviewer or mark self_review',
    )
  const changes = round.fix?.changes ?? []
  const fixed = new Set(changes.map((c) => c.defect))
  const deferred = new Set((round.fix?.deferred ?? []).map((c) => c.defect))
  for (const d of all.filter(blocking))
    if (!fixed.has(d.id) && !deferred.has(d.id))
      p.push(`defect ${d.id} (${d.severity}) neither fixed nor deferred with a reason`)
  if (all.length && !round.fix?.revision) p.push('fix: revised version id missing')
  const rc = round.recheck
  if (!rc) p.push('recheck of the revised version missing')
  else {
    if (!rc.reviewer) p.push('recheck: reviewer missing')
    if (rc.revision !== round.fix?.revision) p.push('recheck must read the revised version')
    const seen = new Set([...(rc.resolved ?? []), ...(rc.remaining ?? [])])
    for (const d of all.filter(blocking))
      if (!seen.has(d.id)) p.push(`recheck does not rule on ${d.id}`)
  }
  return p
}

export function remainingBlocking(record) {
  const last = record.rounds.at(-1)
  if (!last?.recheck) return []
  const sev = {}
  for (const role of ROLES)
    for (const d of last.critiques?.[role]?.defects ?? []) sev[d.id] = d.severity
  for (const d of last.recheck.new_defects ?? []) sev[d.id] = d.severity
  return [
    ...(last.recheck.remaining ?? []),
    ...(last.recheck.new_defects ?? []).map((d) => d.id),
  ].filter((id) => ['critical', 'major'].includes(sev[id]))
}

export function addRound(store, contentId, round, now, meta = {}) {
  const rec = (store.records[contentId] ??= {
    content_id: contentId,
    kind: meta.kind ?? null,
    author: meta.author ?? null,
    status: 'DRAFT',
    rounds: [],
    evidence: [],
    product: [],
    visual_qa: [],
    approvals: [],
    blockers: [],
    history: [],
  })
  if (rec.status === 'HOLD')
    throw new Error(`HOLD ${contentId}: resolve the blocker first (cycle:resume)`)
  if (rec.rounds.length >= MAX_ROUNDS)
    throw new Error(
      `MAX_ROUNDS ${contentId}: ${MAX_ROUNDS} rounds done this run; HOLD with blocker`,
    )
  const problems = roundProblems(round, rec.author)
  if (problems.length) throw new Error(`ROUND_INCOMPLETE ${contentId}: ${problems.join('; ')}`)
  rec.rounds.push({ n: rec.rounds.length + 1, at: now, ...round })
  const left = remainingBlocking(rec)
  if (!left.length) setStatus(rec, 'REVIEWED', now, 'round closed without critical/major defects')
  else if (rec.rounds.length >= MAX_ROUNDS)
    setStatus(rec, 'HOLD', now, `after ${MAX_ROUNDS} rounds still open: ${left.join(', ')}`)
  return rec
}

function setStatus(rec, to, now, note) {
  rec.history.push({ at: now, from: rec.status, to, note })
  rec.status = to
}

export function hold(store, contentId, { reason, proposal }, now) {
  const rec = store.records[contentId]
  if (!rec) throw new Error(`UNKNOWN ${contentId}`)
  if (!reason || !proposal) throw new Error('HOLD needs a reason and a proposed solution')
  rec.blockers.push({ at: now, reason, proposal })
  setStatus(rec, 'HOLD', now, reason)
  return rec
}

export function resume(store, contentId, evidence, now) {
  const rec = store.records[contentId]
  if (rec?.status !== 'HOLD') throw new Error(`${contentId} is not on HOLD`)
  if (!evidence) throw new Error('resume needs new evidence or an owner decision')
  rec.rounds = []
  setStatus(rec, 'DRAFT', now, `resumed: ${evidence}`)
  return rec
}

// Visual QA of the actual exported file: the hash pins exactly what was checked.
export function visualQa(store, contentId, qa, now, { fileExists, sha } = {}) {
  const rec = store.records[contentId]
  if (!rec) throw new Error(`UNKNOWN ${contentId}`)
  if (!qa.file || (fileExists && !fileExists(qa.file))) throw new Error(`file missing: ${qa.file}`)
  if (!qa.reviewer || !(qa.checks ?? []).length)
    throw new Error('visual QA needs reviewer and checks')
  const entry = { at: now, ...qa, sha256: sha ? sha(qa.file) : qa.sha256 }
  rec.visual_qa.push(entry)
  if (
    qa.result === 'pass' &&
    ['REVIEWED', 'APPROVED', 'PRODUCTION'].includes(rec.status) &&
    !rec.approvals.length
  )
    setStatus(rec, 'RENDER_QA', now, `visual QA pass ${entry.sha256.slice(0, 12)}`)
  return rec
}

// Only the owner approves; the approval names the exact file hash that was shown.
export function approve(store, contentId, { by, sha256, evidence }, now) {
  const rec = store.records[contentId]
  if (!rec) throw new Error(`UNKNOWN ${contentId}`)
  if (by !== 'owner') throw new Error('APPROVED is set only by the owner')
  if (!evidence) throw new Error('approval needs the owner message/evidence')
  if (!rec.visual_qa.some((q) => q.sha256 === sha256 && q.result === 'pass'))
    throw new Error('approval must reference a visual-QA-passed file hash')
  rec.approvals.push({ at: now, by, sha256, evidence })
  setStatus(rec, 'APPROVED', now, evidence)
  return rec
}

export function releaseProblems(rec) {
  const p = []
  if (!rec) return ['no editorial cycle record']
  if (rec.status === 'HOLD') p.push(`HOLD: ${rec.blockers.at(-1)?.reason ?? 'unresolved'}`)
  if (!rec.rounds.length) p.push('no critique → fix → recheck round')
  if (remainingBlocking(rec).length) p.push(`open defects: ${remainingBlocking(rec).join(', ')}`)
  const qa = rec.visual_qa.filter((q) => q.result === 'pass').at(-1)
  if (!qa) p.push('no visual QA pass on the actual file')
  const ok = rec.approvals.at(-1)
  if (!ok) p.push('no owner approval')
  else if (qa && ok.sha256 !== qa.sha256)
    p.push('approved file differs from the last QA-passed file')
  for (const e of rec.evidence)
    if (!['verified', 'illustrative'].includes(e.status)) p.push(`claim not verified: ${e.claim}`)
  for (const e of rec.evidence)
    if (e.status === 'illustrative' && !e.labelled)
      p.push(`illustrative example not labelled: ${e.claim}`)
  for (const pr of rec.product)
    if (pr.status !== 'verified') p.push(`product claim without proof: ${pr.claim}`)
  return p
}

export function markReleaseReady(store, contentId, now) {
  const rec = store.records[contentId]
  const p = releaseProblems(rec)
  if (p.length) throw new Error(`NOT_RELEASE_READY ${contentId}: ${p.join('; ')}`)
  setStatus(rec, 'RELEASE_READY', now, 'all gates passed')
  return rec
}
