// Publication ledger (spec §9): one record per slot, explicit state machine, idempotency key,
// bounded retries and "published only with a confirmed external id".
import { createHash } from 'node:crypto'
import { diversityProblems } from './diversity.mjs'
import { ROUTES } from './references.mjs'
import { productionProblems } from './humor.mjs'
import { releaseProblems } from './cycle.mjs'

export const STATES = [
  'research',
  'draft',
  'review',
  'ready',
  'scheduled',
  'publishing',
  'published',
  'failed',
  'skipped',
]

const NEXT = {
  research: ['draft', 'skipped'],
  draft: ['review', 'skipped'],
  review: ['draft', 'ready', 'skipped'],
  ready: ['scheduled', 'publishing', 'review', 'skipped'],
  scheduled: ['publishing', 'published', 'failed', 'ready', 'skipped'],
  publishing: ['published', 'failed'],
  failed: ['ready', 'publishing', 'skipped'],
  published: [],
  skipped: [],
}

export const MAX_ATTEMPTS = 3
export const PUBLISHING_TIMEOUT_MS = 15 * 60 * 1000

export function idempotencyKey(slotId, variantId) {
  return createHash('sha256').update(`${slotId}|${variantId}`).digest('hex').slice(0, 24)
}

export function emptyLedger() {
  return { version: 1, slots: {} }
}

function record(ledger, slotId) {
  const entry = ledger.slots[slotId]
  if (!entry) throw new Error(`UNKNOWN_SLOT ${slotId}`)
  return entry
}

function move(entry, to, now, note) {
  if (!NEXT[entry.state].includes(to))
    throw new Error(`BAD_TRANSITION ${entry.slot_id}: ${entry.state} -> ${to}`)
  entry.history.push({ at: now, from: entry.state, to, ...(note ? { note } : {}) })
  entry.state = to
}

export function ensureSlots(ledger, slots) {
  let added = 0
  for (const slot of slots) {
    if (ledger.slots[slot.slot_id]) continue
    ledger.slots[slot.slot_id] = {
      ...slot,
      state: 'research',
      variant_id: null,
      idempotencyKey: null,
      attempts: 0,
      asset: null,
      gate: null,
      external_id: null,
      url: null,
      publishedAt: null,
      reason: null,
      history: [],
    }
    added += 1
  }
  return added
}

// Pre-flight gate (spec §9 "Перед отправкой"). Returns a list of problems; empty means pass.
export const STATIC_KINDS = ['morning', 'evening', 'short']

export function gateProblems(
  entry,
  { now, trend, registry, calibration, fileExists, humor, channelPolicy, cycles } = {},
) {
  const problems = []
  const v = entry.variant ?? {}
  if (!entry.variant_id) problems.push('no variant attached')
  const policy = channelPolicy?.[entry.channel]
  if (typeof policy === 'string' && /^(hold|removed|not used)/.test(policy))
    problems.push(`channel ${entry.channel}: ${policy}`)
  if (!v.text && entry.kind !== 'video') problems.push('no text')
  if (entry.requiresImage && !entry.asset?.url)
    problems.push('image required for every static post')
  if (entry.requiresCover && !entry.asset?.url) problems.push('video master/cover missing')
  if (entry.asset && !entry.asset.rights) problems.push('asset rights not recorded')
  if (v.route === 'curate')
    problems.push('curate is research-only: reposting/forwarding other authors is forbidden')
  // docs/media (28.11): a V7 material is published only after its editorial cycle reached RELEASE_READY.
  if (cycles && entry.planKind) {
    const rec = cycles.records[entry.content_id]
    if (rec?.status !== 'RELEASE_READY')
      for (const p of releaseProblems(rec))
        problems.push(`editorial cycle ${entry.content_id}: ${p}`)
  }
  const isStatic = STATIC_KINDS.includes(entry.kind) && !entry.planKind
  if (isStatic) {
    // Spec §0.1: every standalone static post passes the editorial review and the diversity gate.
    // Spec §0.1 reset: every static material declares its route; a curated item needs a permalink and rights;
    // a remix must name the new conflict (not a swapped noun); the image must exist as a real file.
    if (!ROUTES.includes(v.route)) problems.push(`route must be one of ${ROUTES.join('|')}`)
    if (v.route === 'remix' && !v.new_conflict)
      problems.push('remix must state its new human conflict, not a substituted object')
    if (v.route !== 'curate' && v.image_path && fileExists && !fileExists(v.image_path))
      problems.push(`image file missing: ${v.image_path}`)
    // HUMOR ENGINE: an original/remix joke must come from a concept that passed all stages.
    if (humor && v.route !== 'curate' && (entry.humor || v.kind === 'humor')) {
      const c = humor.concepts.find((x) => x.concept_id === v.humor_id)
      if (!c) problems.push('humor engine: no humor_id for an original/remix joke')
      else
        for (const p of productionProblems(c, { fileExists })) problems.push(`humor engine: ${p}`)
    }
    if (v.review_status === 'rejected')
      problems.push(`rejected in review: ${(v.reason_codes ?? []).join(', ') || 'no reason'}`)
    if (calibration?.active && v.ownerApproval !== 'approved')
      problems.push('calibration: explicit owner approval required')
    if (!v.meta)
      problems.push('editorial meta missing (format_family, visual_family, topic_family, …)')
    else if (registry) {
      const candidate = { ...v.meta, platform: entry.channel, at: entry.dueAt, text: v.text }
      for (const p of diversityProblems(registry, candidate)) problems.push(`diversity: ${p}`)
    }
  }
  if (entry.humor || isStatic) {
    const score = v.antiCringe
    if (!score) problems.push('anti-cringe review missing')
    else {
      const values = Object.values(score.criteria ?? {})
      const total = values.reduce((a, b) => a + b, 0)
      if (values.length !== 5) problems.push('anti-cringe needs 5 criteria')
      if (values.includes(0)) problems.push('anti-cringe has a zero criterion')
      if (total < 8) problems.push(`anti-cringe ${total}/10 < 8`)
      if (score.reviewer && score.reviewer === v.author)
        problems.push('anti-cringe reviewer must differ from author')
    }
  }
  if (trend) {
    if (trend.expiresAt && now && trend.expiresAt < now)
      problems.push(`trend ${trend.trend_id} expired ${trend.expiresAt}`)
    if (trend.factCheck === 'failed') problems.push(`trend ${trend.trend_id} failed fact check`)
  }
  return problems
}

export function attachVariant(ledger, slotId, variant, now) {
  const entry = record(ledger, slotId)
  if (['publishing', 'published', 'skipped'].includes(entry.state))
    throw new Error(`LOCKED_SLOT ${slotId} is ${entry.state}`)
  entry.variant_id = variant.variant_id
  entry.variant = variant
  entry.asset = variant.asset ?? null
  entry.idempotencyKey = idempotencyKey(slotId, variant.variant_id)
  if (entry.state === 'research') move(entry, 'draft', now)
  if (entry.state === 'draft') move(entry, 'review', now)
  return entry
}

export function markReady(ledger, slotId, now, context = {}) {
  const entry = record(ledger, slotId)
  const problems = gateProblems(entry, { now, ...context })
  entry.gate = { at: now, problems }
  if (problems.length) throw new Error(`GATE_FAILED ${slotId}: ${problems.join('; ')}`)
  move(entry, 'ready', now)
  return entry
}

// Claim before calling a publishing API. Refuses duplicates: a slot that is already published,
// or whose previous attempt timed out without a known result, must be reconciled first.
export function claim(ledger, slotId, now) {
  const entry = record(ledger, slotId)
  if (entry.state === 'published')
    throw new Error(`DUPLICATE ${slotId} already published as ${entry.external_id}`)
  if (entry.state === 'publishing') {
    const started = Date.parse(entry.history.at(-1).at)
    if (Date.parse(now) - started < PUBLISHING_TIMEOUT_MS) throw new Error(`IN_FLIGHT ${slotId}`)
    throw new Error(
      `RECONCILE_REQUIRED ${slotId}: publishing timed out; check platform history before retrying`,
    )
  }
  if (entry.state === 'failed' && entry.attempts >= MAX_ATTEMPTS)
    throw new Error(`RETRY_EXHAUSTED ${slotId}`)
  if (!['ready', 'scheduled', 'failed'].includes(entry.state))
    throw new Error(`NOT_READY ${slotId} is ${entry.state}`)
  entry.attempts += 1
  move(entry, 'publishing', now, `attempt ${entry.attempts} key ${entry.idempotencyKey}`)
  return entry
}

export function markScheduled(ledger, slotId, now, schedulerRef) {
  const entry = record(ledger, slotId)
  entry.schedulerRef = schedulerRef
  move(entry, 'scheduled', now, schedulerRef)
  return entry
}

export function confirm(ledger, slotId, { externalId, url, publishedAt }, now) {
  const entry = record(ledger, slotId)
  if (!externalId)
    throw new Error(`NO_EXTERNAL_ID ${slotId}: published requires platform confirmation`)
  const clash = Object.values(ledger.slots).find(
    (s) => s.external_id === externalId && s.slot_id !== slotId,
  )
  if (clash) throw new Error(`EXTERNAL_ID_REUSED ${externalId} already belongs to ${clash.slot_id}`)
  if (entry.state === 'published' && entry.external_id === externalId) return entry
  entry.external_id = externalId
  entry.url = url ?? null
  entry.publishedAt = publishedAt ?? now
  move(entry, 'published', now)
  return entry
}

export function fail(ledger, slotId, reason, now) {
  const entry = record(ledger, slotId)
  entry.reason = reason
  move(entry, 'failed', now, reason)
  return entry
}

export function skip(ledger, slotId, reason, now) {
  const entry = record(ledger, slotId)
  if (!reason) throw new Error('skip needs a reason')
  entry.reason = reason
  move(entry, 'skipped', now, reason)
  return entry
}

// Resolve a timed-out publish using the platform history: found → published, absent → failed.
export function reconcile(ledger, slotId, found, now) {
  const entry = record(ledger, slotId)
  if (entry.state !== 'publishing') return entry
  if (found) return confirm(ledger, slotId, found, now)
  return fail(ledger, slotId, 'timeout: not found in platform history', now)
}

// Cross-posting of one episode is three independent slots; this reports partial success.
export function crossPostStatus(ledger, contentId) {
  const group = Object.values(ledger.slots).filter((s) => s.content_id === contentId)
  const published = group.filter((s) => s.state === 'published').map((s) => s.channel)
  const pending = group.filter((s) => s.state !== 'published').map((s) => `${s.channel}:${s.state}`)
  return {
    contentId,
    total: group.length,
    published,
    pending,
    partial: published.length > 0 && pending.length > 0,
  }
}
