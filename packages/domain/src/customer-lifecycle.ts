/**
 * Customer lifecycle (marketing + service). Figures come from stored rows.
 * A missing input stays null. A send or spend is not a success until a provider
 * event and an audit id both exist.
 */

export const LIFECYCLE_CONTRACT_VERSION = '2026-10-22'

export const RESOURCE_KINDS = [
  'form_automation',
  'form_submission',
  'marketing_email',
  'email_variant',
  'campaign',
  'ads_audience',
  'social_post',
  'journey',
  'cta',
  'sms',
  'marketing_event',
  'intent_signal',
  'article',
  'agent',
  'sla_policy',
  'attribution',
] as const
export type ResourceKind = (typeof RESOURCE_KINDS)[number]

export const MARKETING_KINDS = [
  'segment',
  'form_automation',
  'form_submission',
  'marketing_email',
  'email_variant',
  'campaign',
  'ads_audience',
  'social_post',
  'journey',
  'cta',
  'sms',
  'marketing_event',
  'intent_signal',
  'attribution',
] as const

export const SERVICE_KINDS = [
  'ticket',
  'agent',
  'sla_policy',
  'article',
  'feedback',
  'health_factor',
] as const

export type LifecycleArea = 'marketing' | 'service'
export type FeedbackKind = 'nps' | 'csat' | 'ces'
export type EffectStatus = 'queued' | 'accepted' | 'not_configured'
export type DangerousAction =
  | 'marketing_email.send'
  | 'marketing_email.ab_start'
  | 'ads.audience_sync'
  | 'social.publish'
  | 'sms.send'
  | 'feedback.nps_send'
  | 'feedback.csat_send'
  | 'journey.enroll'

const MESSAGE_ACTIONS = new Set<DangerousAction>([
  'marketing_email.send',
  'marketing_email.ab_start',
  'social.publish',
  'sms.send',
  'feedback.nps_send',
  'feedback.csat_send',
  'journey.enroll',
])

export const ACTION_CONFIRMATION: Record<DangerousAction, 'SEND' | 'SPEND'> = {
  'marketing_email.send': 'SEND',
  'marketing_email.ab_start': 'SEND',
  'ads.audience_sync': 'SPEND',
  'social.publish': 'SEND',
  'sms.send': 'SEND',
  'feedback.nps_send': 'SEND',
  'feedback.csat_send': 'SEND',
  'journey.enroll': 'SEND',
}

export function actionEffect(action: DangerousAction): 'message' | 'spend' {
  return action === 'ads.audience_sync' ? 'spend' : 'message'
}

export function isDangerousAction(value: string): value is DangerousAction {
  return value in ACTION_CONFIRMATION
}

export function isResourceKind(value: string): value is ResourceKind {
  return (RESOURCE_KINDS as readonly string[]).includes(value)
}

export class LifecycleValidationError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

export type SegmentRule =
  | { op: 'eq'; field: string; value: string }
  | { op: 'all'; rules: SegmentRule[] }
  | { op: 'any'; rules: SegmentRule[] }

export type LifecycleSubject = {
  id: string
  displayName: string
  attributes: Record<string, string>
  updatedAt: string
}

export type LifecycleSegment = {
  id: string
  name: string
  mode: 'static' | 'dynamic'
  rules: SegmentRule | null
  updatedAt: string
}

export type SegmentMember = {
  segmentId: string
  subjectId: string
  ruleId: string | null
  evaluatedAt: string
}

export type LifecycleResource = {
  id: string
  kind: ResourceKind
  name: string
  status: string
  updatedAt: string
  formId: string | null
  parentId: string | null
  variantKey: string | null
  goal: string | null
  budgetMinor: number | null
  currency: string | null
  channel: string | null
  skill: string | null
  capacity: number | null
  durationSeconds: number | null
  body: string | null
  tokens: string[] | null
  assets: string[] | null
  periodStart: string | null
  periodEnd: string | null
  coverageBps: number | null
  source: string | null
  publishState: 'draft' | 'published' | null
}

export type LifecycleTicket = {
  id: string
  subject: string
  status: string
  channel: string
  customerId: string
  assigneeId: string | null
  skill: string | null
  openedAt: string
  dueAt: string | null
  closedAt: string | null
}

export type TicketMessage = {
  id: string
  ticketId: string
  channel: string
  body: string
  at: string
}

export type FeedbackResponse = {
  id: string
  kind: FeedbackKind
  score: number
  ticketId: string | null
  subjectId: string | null
  respondedAt: string
}

export type HealthFactor = {
  id: string
  subjectId: string
  factor: string
  evidence: string
  weight: number
  recordedAt: string
}

export type LifecycleEffect = {
  id: string
  resourceId: string
  action: DangerousAction
  idempotencyKey: string
  status: EffectStatus
  confirmation: 'SEND' | 'SPEND'
  actorId: string
  auditId: string
  providerEventId: string | null
  createdAt: string
}

export type ProviderEvent = {
  id: string
  resourceId: string
  kind: 'acceptance' | 'ad_spend' | 'payment'
  amountMinor: number | null
  currency: string | null
  occurredAt: string
}

export type PortalGrant = {
  id: string
  customerId: string
  tokenHash: string
  expiresAt: string
}

const ID = /^[A-Za-z0-9_-]{1,80}$/

export function assertId(value: string): void {
  if (!ID.test(value)) throw new LifecycleValidationError('INVALID_ID')
}

function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
    throw new LifecycleValidationError('OUT_OF_RANGE')
  return value
}

export function feedbackScore(kind: FeedbackKind, score: unknown): number {
  if (kind === 'nps') return integer(score, 0, 10)
  if (kind === 'csat') return integer(score, 1, 5)
  return integer(score, 1, 7)
}

export function parseSegmentRule(value: unknown): SegmentRule {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new LifecycleValidationError('INVALID_RULE')
  const record = value as Record<string, unknown>
  if (record['op'] === 'eq') {
    if (typeof record['field'] !== 'string' || typeof record['value'] !== 'string')
      throw new LifecycleValidationError('INVALID_RULE')
    if (!record['field'] || record['field'].length > 80 || record['value'].length > 200)
      throw new LifecycleValidationError('INVALID_RULE')
    return { op: 'eq', field: record['field'], value: record['value'] }
  }
  if (record['op'] === 'all' || record['op'] === 'any') {
    if (!Array.isArray(record['rules']) || record['rules'].length === 0)
      throw new LifecycleValidationError('INVALID_RULE')
    return { op: record['op'], rules: record['rules'].map(parseSegmentRule) }
  }
  throw new LifecycleValidationError('INVALID_RULE')
}

export function subjectMatches(rule: SegmentRule, attributes: Record<string, string>): boolean {
  if (rule.op === 'eq') return attributes[rule.field] === rule.value
  if (rule.op === 'all') return rule.rules.every((item) => subjectMatches(item, attributes))
  return rule.rules.some((item) => subjectMatches(item, attributes))
}

/** Membership is the subjects the stored rule selects. There is no stored headcount. */
export function dynamicMembers(
  segment: LifecycleSegment,
  subjects: LifecycleSubject[],
  at: string,
): SegmentMember[] {
  if (segment.mode !== 'dynamic' || !segment.rules) return []
  return subjects
    .filter((subject) => subjectMatches(segment.rules!, subject.attributes))
    .map((subject) => ({
      segmentId: segment.id,
      subjectId: subject.id,
      ruleId: 'rule',
      evaluatedAt: at,
    }))
}

export function breachState(
  ticket: Pick<LifecycleTicket, 'dueAt' | 'closedAt'>,
  now: string,
): boolean | null {
  if (!ticket.dueAt) return null
  const due = Date.parse(ticket.dueAt)
  if (Number.isNaN(due)) return null
  if (ticket.closedAt) {
    const closed = Date.parse(ticket.closedAt)
    if (Number.isNaN(closed)) return null
    return closed > due
  }
  const at = Date.parse(now)
  if (Number.isNaN(at)) return null
  return at > due
}

export function chooseAssignee(input: {
  skill: string | null
  agents: Array<Pick<LifecycleResource, 'id' | 'skill' | 'capacity'>>
  openByAgent: ReadonlyMap<string, number>
}): string | null {
  const candidates = input.agents.filter((agent) => {
    if (agent.capacity === null) return false
    if (input.skill && agent.skill !== input.skill) return false
    return (input.openByAgent.get(agent.id) ?? 0) < agent.capacity
  })
  return candidates[0]?.id ?? null
}

export function averageScore(scores: number[]): number | null {
  if (scores.length === 0) return null
  const total = scores.reduce((sum, score) => sum + score, 0)
  return total / scores.length
}

/**
 * NPS index is the share of promoters (9–10) minus the share of detractors (0–6), in percentage points.
 * Passives (7–8) count in the denominator. The response row keeps the 0–10 answer, not this index.
 */
export function npsIndex(scores: number[]): number | null {
  if (scores.length === 0) return null
  let promoters = 0
  let detractors = 0
  for (const score of scores) {
    if (score >= 9) promoters += 1
    else if (score <= 6) detractors += 1
  }
  return ((promoters - detractors) / scores.length) * 100
}

/** Health is the mean of stored factor weights that carry evidence. Revenue is not an input. */
export function healthFromFactors(factors: HealthFactor[]): number | null {
  const usable = factors.filter((factor) => factor.evidence.trim().length > 0)
  if (usable.length === 0) return null
  return averageScore(usable.map((factor) => factor.weight))
}

export function budgetSpent(events: ProviderEvent[], currency: string | null): number | null {
  const spends = events.filter((event) => event.kind === 'ad_spend' || event.kind === 'payment')
  if (spends.length === 0 || !currency) return null
  if (spends.some((event) => event.amountMinor === null || event.currency !== currency)) return null
  return spends.reduce((sum, event) => sum + (event.amountMinor ?? 0), 0)
}

export function effectResult(effect: LifecycleEffect, events: ProviderEvent[]) {
  const acceptance = events.find(
    (event) => event.kind === 'acceptance' && event.id === effect.providerEventId,
  )
  const spend = events.find(
    (event) =>
      (event.kind === 'ad_spend' || event.kind === 'payment') &&
      event.id === effect.providerEventId,
  )
  const audited = effect.auditId.length > 0
  const sent =
    audited &&
    effect.status === 'accepted' &&
    MESSAGE_ACTIONS.has(effect.action) &&
    acceptance !== undefined
  const spendAuthorized =
    audited &&
    effect.status === 'accepted' &&
    effect.action === 'ads.audience_sync' &&
    spend !== undefined
  return {
    ok: audited,
    status: effect.status,
    sent,
    spendAuthorized,
    auditId: audited ? effect.auditId : null,
  }
}

export type ListedRow = {
  id: string
  kind: string
  name: string
  status: string
  updatedAt: string
  metrics: Record<string, number | null>
  actions: DangerousAction[]
}

export function actionsForKind(kind: string): DangerousAction[] {
  if (kind === 'marketing_email') return ['marketing_email.send']
  if (kind === 'email_variant') return ['marketing_email.ab_start']
  if (kind === 'ads_audience') return ['ads.audience_sync']
  if (kind === 'social_post') return ['social.publish']
  if (kind === 'sms') return ['sms.send']
  if (kind === 'journey') return ['journey.enroll']
  if (kind === 'feedback' || kind === 'nps') return ['feedback.nps_send', 'feedback.csat_send']
  return []
}

export function pageRows(
  rows: ListedRow[],
  query: { q: string | null; sort: 'updatedAt' | 'name'; cursor: string | null; limit: number },
): { rows: ListedRow[]; nextCursor: string | null } {
  const filtered = query.q
    ? rows.filter((row) => row.name.toLowerCase().includes(query.q!.toLowerCase()))
    : rows
  const sorted = [...filtered].sort((a, b) => {
    const primary =
      query.sort === 'name' ? a.name.localeCompare(b.name) : b.updatedAt.localeCompare(a.updatedAt)
    return primary || a.id.localeCompare(b.id)
  })
  const start = query.cursor ? sorted.findIndex((row) => row.id === query.cursor) + 1 : 0
  const page = sorted.slice(Math.max(start, 0), Math.max(start, 0) + query.limit)
  const last = page.at(-1)
  const more = last ? sorted.findIndex((row) => row.id === last.id) < sorted.length - 1 : false
  return { rows: page, nextCursor: more && last ? last.id : null }
}

export function serviceAnalytics(input: {
  tickets: LifecycleTicket[]
  feedback: FeedbackResponse[]
  now: string
}) {
  const open = input.tickets.filter((ticket) => ticket.status !== 'closed')
  const breached = input.tickets.filter((ticket) => breachState(ticket, input.now) === true)
  const unscheduled = input.tickets.filter((ticket) => breachState(ticket, input.now) === null)
  const ofKind = (kind: FeedbackKind) => input.feedback.filter((item) => item.kind === kind)
  const aggregate = (kind: FeedbackKind) => {
    const rows = ofKind(kind)
    return { value: averageScore(rows.map((row) => row.score)), ids: rows.map((row) => row.id) }
  }
  const npsRows = ofKind('nps')
  return {
    openTickets: { value: open.length, ids: open.map((ticket) => ticket.id) },
    breachedSla: {
      value: breached.length,
      ids: breached.map((ticket) => ticket.id),
      unscheduledIds: unscheduled.map((ticket) => ticket.id),
    },
    nps: { value: npsIndex(npsRows.map((row) => row.score)), ids: npsRows.map((row) => row.id) },
    csat: aggregate('csat'),
    ces: aggregate('ces'),
  }
}

export function defaultResourceStatus(kind: ResourceKind): string {
  if (kind === 'ads_audience') return 'not_configured'
  return 'draft'
}
