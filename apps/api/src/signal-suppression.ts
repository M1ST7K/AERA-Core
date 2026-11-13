import { randomUUID } from 'node:crypto'
import type { StaleDeal, WorkspacePermission, WorkspaceRole } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { HttpError, jsonObject, type Env } from './http'

/**
 * Exclusion criteria and suppression lists for signals (Telegram/MAX alerts) and the daily
 * summary. Two kinds of entries:
 *  - `event`: one concrete event key the team closed or excluded («больше не присылать»). It is
 *    remembered for good, so a recurring event that was already handled is never re-sent.
 *  - `rule`: criteria (signal type, pipeline, stage, owner, source, amount below a limit) that
 *    exclude every matching event, now and later.
 * Entries can expire. Suppressed events are still visible in the cabinet: only delivery stops.
 */

export const SUPPRESSION_COLLECTION = 'signal_suppression'
const MAX_ENTRIES = 500

export const SIGNAL_TYPES = [
  'stale_deal',
  'call_without_deal',
  'client_risk',
  'business_signal',
  'data_problem',
  'next_step',
  'other',
] as const
export type SignalType = (typeof SIGNAL_TYPES)[number]

export const SUPPRESSION_REASONS = ['closed', 'excluded', 'not_relevant', 'duplicate'] as const
export type SuppressionReason = (typeof SUPPRESSION_REASONS)[number]

export type SuppressionMatch = {
  signal?: SignalType
  pipelineId?: string
  stageId?: string
  ownerId?: string
  connectionId?: string
  /** Exclude deals whose expected value is known and below this amount (minor units). */
  belowAmountMinor?: number
}

export type SignalSuppression = {
  id: string
  kind: 'event' | 'rule'
  eventKey: string | null
  match: SuppressionMatch | null
  reason: SuppressionReason
  note: string | null
  expiresAt: string | null
  createdBy: string
  createdAt: string
}

/** What a delivery path knows about one event. Unknown attributes never match a rule. */
export type SignalEvent = {
  key: string
  signal?: SignalType
  pipelineId?: string | null
  stageId?: string | null
  ownerId?: string | null
  connectionId?: string | null
  amountMinor?: number | null
}

export function signalTypeOfKey(key: string): SignalType {
  if (key.startsWith('stale:')) return 'stale_deal'
  if (key.startsWith('call:')) return 'call_without_deal'
  if (key.startsWith('risk:') || key.includes(':churn:') || key.startsWith('client-risk'))
    return 'client_risk'
  if (key.startsWith('signal:')) return 'business_signal'
  if (key.startsWith('issue:') || key.startsWith('connection:')) return 'data_problem'
  if (key.startsWith('next:')) return 'next_step'
  return 'other'
}

const ID = /^[A-Za-z0-9:_./@#-]{1,200}$/

function str(value: unknown, max = 200): string | undefined {
  return typeof value === 'string' && value.trim() && value.length <= max ? value.trim() : undefined
}

export function parseSuppressionInput(
  body: Record<string, unknown>,
  at: Date,
): Omit<SignalSuppression, 'id' | 'createdBy' | 'createdAt'> {
  const fail = (field: string): never => {
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { [field]: 'INVALID' })
  }
  const kind = body['kind'] === 'rule' ? 'rule' : body['kind'] === 'event' ? 'event' : fail('kind')
  const reason = SUPPRESSION_REASONS.includes(body['reason'] as SuppressionReason)
    ? (body['reason'] as SuppressionReason)
    : 'excluded'
  const note =
    body['note'] === undefined || body['note'] === null
      ? null
      : (str(body['note'], 280) ?? fail('note'))
  let expiresAt: string | null = null
  if (body['expiresAt'] !== undefined && body['expiresAt'] !== null) {
    const ms = typeof body['expiresAt'] === 'string' ? Date.parse(body['expiresAt']) : NaN
    if (!Number.isFinite(ms) || ms <= at.getTime()) fail('expiresAt')
    expiresAt = new Date(ms).toISOString()
  }
  if (kind === 'event') {
    const eventKey = str(body['eventKey'])
    if (!eventKey || !ID.test(eventKey)) fail('eventKey')
    return { kind, eventKey: eventKey!, match: null, reason, note, expiresAt }
  }
  const raw = body['match']
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('match')
  const m = raw as Record<string, unknown>
  const match: SuppressionMatch = {}
  if (m['signal'] !== undefined) {
    if (!SIGNAL_TYPES.includes(m['signal'] as SignalType)) fail('match.signal')
    match.signal = m['signal'] as SignalType
  }
  for (const field of ['pipelineId', 'stageId', 'ownerId', 'connectionId'] as const) {
    if (m[field] === undefined) continue
    const value = str(m[field])
    if (!value || !ID.test(value)) fail(`match.${field}`)
    match[field] = value!
  }
  if (m['belowAmountMinor'] !== undefined) {
    const value = m['belowAmountMinor']
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)
      fail('match.belowAmountMinor')
    match.belowAmountMinor = value as number
  }
  // A rule without a single criterion would silence everything: never allowed.
  if (Object.keys(match).length === 0) fail('match')
  return { kind, eventKey: null, match, reason, note, expiresAt }
}

function parseStored(doc: Record<string, unknown>): SignalSuppression | null {
  const kind = doc['kind']
  if (kind !== 'event' && kind !== 'rule') return null
  return {
    id: String(doc['id'] ?? ''),
    kind,
    eventKey: typeof doc['eventKey'] === 'string' ? doc['eventKey'] : null,
    match:
      doc['match'] && typeof doc['match'] === 'object' ? (doc['match'] as SuppressionMatch) : null,
    reason: (SUPPRESSION_REASONS as readonly string[]).includes(String(doc['reason']))
      ? (doc['reason'] as SuppressionReason)
      : 'excluded',
    note: typeof doc['note'] === 'string' ? doc['note'] : null,
    expiresAt: typeof doc['expiresAt'] === 'string' ? doc['expiresAt'] : null,
    createdBy: String(doc['createdBy'] ?? ''),
    createdAt: String(doc['createdAt'] ?? ''),
  }
}

export async function listSuppressions(repo: WorkspaceRepository): Promise<SignalSuppression[]> {
  return (await repo.listWorkspaceDocuments(SUPPRESSION_COLLECTION))
    .map((d) => parseStored({ ...d.doc, id: d.id }))
    .filter((s): s is SignalSuppression => s !== null)
}

export function ruleMatches(match: SuppressionMatch, event: SignalEvent): boolean {
  const signal = event.signal ?? signalTypeOfKey(event.key)
  if (match.signal && match.signal !== signal) return false
  for (const field of ['pipelineId', 'stageId', 'ownerId', 'connectionId'] as const) {
    if (match[field] !== undefined && event[field] !== match[field]) return false
  }
  if (match.belowAmountMinor !== undefined) {
    // Unknown is not zero: a deal without a known value is never excluded by amount.
    if (event.amountMinor === null || event.amountMinor === undefined) return false
    if (event.amountMinor >= match.belowAmountMinor) return false
  }
  return true
}

export type SuppressionMatcher = {
  isSuppressed(event: SignalEvent): boolean
  /** Key-only check for delivery paths that know nothing but the alert key. */
  isKeySuppressed(key: string): boolean
  entries: readonly SignalSuppression[]
}

export function suppressionMatcher(
  entries: readonly SignalSuppression[],
  at: Date,
): SuppressionMatcher {
  const active = entries.filter((e) => !e.expiresAt || Date.parse(e.expiresAt) > at.getTime())
  const keys = new Set(
    active.flatMap((e) => (e.kind === 'event' && e.eventKey ? [e.eventKey] : [])),
  )
  const rules = active.flatMap((e) => (e.kind === 'rule' && e.match ? [e.match] : []))
  const isSuppressed = (event: SignalEvent) =>
    keys.has(event.key) || rules.some((rule) => ruleMatches(rule, event))
  return {
    entries: active,
    isSuppressed,
    isKeySuppressed: (key) => isSuppressed({ key }),
  }
}

export async function loadSuppressionMatcher(
  repo: Pick<WorkspaceRepository, 'listWorkspaceDocuments'>,
  at: Date,
): Promise<SuppressionMatcher> {
  try {
    return suppressionMatcher(await listSuppressions(repo as WorkspaceRepository), at)
  } catch {
    // A store without documents (old test doubles) suppresses nothing.
    return suppressionMatcher([], at)
  }
}

export function staleDealEvent(deal: StaleDeal, key: string): SignalEvent {
  return {
    key,
    signal: 'stale_deal',
    pipelineId: deal.pipelineId,
    stageId: deal.stageId,
    ownerId: deal.ownerId,
    connectionId: deal.connectionId,
    amountMinor: deal.expectedValueMinor,
  }
}

export async function addSuppression(
  repo: WorkspaceRepository,
  input: Omit<SignalSuppression, 'id' | 'createdAt'>,
  at: Date,
): Promise<SignalSuppression> {
  const existing = await listSuppressions(repo)
  if (input.kind === 'event') {
    const same = existing.find((e) => e.kind === 'event' && e.eventKey === input.eventKey)
    if (same) return same
  }
  if (existing.length >= MAX_ENTRIES)
    throw new HttpError(409, 'LIMIT_REACHED', 'errors.limitReached')
  const entry: SignalSuppression = {
    ...input,
    id: `sup_${randomUUID()}`,
    createdAt: at.toISOString(),
  }
  await repo.putWorkspaceDocument({
    workspaceId: repo.workspaceId,
    collection: SUPPRESSION_COLLECTION,
    id: entry.id,
    doc: { ...entry },
    createdAt: entry.createdAt,
    updatedAt: entry.createdAt,
  })
  await repo.appendAudit({
    id: `audit_${randomUUID()}`,
    actorId: input.createdBy,
    action: 'signal_suppression_changed',
    targetType: 'signal_suppression',
    targetId: entry.id,
    at: entry.createdAt,
    details: { change: 'added', kind: entry.kind, reason: entry.reason },
  })
  return entry
}

type Access = (
  c: Context<Env>,
  permission?: WorkspacePermission,
) => Promise<{ repo: WorkspaceRepository; role: WorkspaceRole }>

export function registerSignalSuppressionRoutes(
  app: Hono<Env>,
  deps: { access: Access; now: () => Date },
) {
  app.get('/workspaces/:workspaceId/signal-suppressions', async (c) => {
    const { repo } = await deps.access(c, 'sales.read')
    const at = deps.now()
    const entries = await listSuppressions(repo)
    return c.json({
      suppressions: entries.map((e) => ({
        ...e,
        active: !e.expiresAt || Date.parse(e.expiresAt) > at.getTime(),
      })),
      signalTypes: SIGNAL_TYPES,
      reasons: SUPPRESSION_REASONS,
    })
  })

  app.post('/workspaces/:workspaceId/signal-suppressions', async (c) => {
    const { repo } = await deps.access(c, 'sales.write')
    const at = deps.now()
    const parsed = parseSuppressionInput(await jsonObject(c), at)
    const entry = await addSuppression(repo, { ...parsed, createdBy: c.get('userId') }, at)
    return c.json({ suppression: entry }, 201)
  })

  app.delete('/workspaces/:workspaceId/signal-suppressions/:id', async (c) => {
    const { repo } = await deps.access(c, 'sales.write')
    const id = c.req.param('id') ?? ''
    const removed = await repo.deleteWorkspaceDocument(SUPPRESSION_COLLECTION, id)
    if (!removed) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    await repo.appendAudit({
      id: `audit_${randomUUID()}`,
      actorId: c.get('userId'),
      action: 'signal_suppression_changed',
      targetType: 'signal_suppression',
      targetId: id,
      at: deps.now().toISOString(),
      details: { change: 'removed' },
    })
    return c.body(null, 204)
  })
}
