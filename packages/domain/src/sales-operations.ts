import type { AuditAction, AuditEntry } from './audit'
import type { WorkspacePermission } from './authorization'

export const SALES_CONTRACT = '2026-10-22.sales-operations.v1'

export const SALES_KINDS = [
  'mailbox',
  'template',
  'exclusion',
  'message',
  'conversation',
  'chat_message',
  'telephony_config',
  'call',
  'sequence',
  'sequence_step',
  'enrollment',
  'task_item',
  'call_task',
  'meeting',
  'playbook',
  'playbook_run',
  'field_value',
  'score_rule',
  'score',
  'goal',
  'forecast_item',
  'forecast_commit',
  'idempotency',
] as const
export type SalesKind = (typeof SALES_KINDS)[number]

export const FORECAST_CATEGORIES = ['pipeline', 'best_case', 'commit', 'closed'] as const
export type ForecastCategory = (typeof FORECAST_CATEGORIES)[number]

const BILLING_SUBJECTS = new Set([
  'aera_subscription',
  'billing',
  'revenue_control',
  'revenue_control_projection',
])

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const CURRENCY = /^[A-Z]{3}$/
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const ID = /^[A-Za-z0-9:_-]{1,120}$/

export class SalesCommandError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    readonly code: string,
  ) {
    super(code)
  }
}

export type SalesRecord = {
  id: string
  kind: SalesKind
  status: string | null
  ownerId: string | null
  subjectType: string | null
  subjectId: string | null
  currency: string | null
  amountMinor: number | null
  periodStart: string | null
  periodEnd: string | null
  searchText: string
  createdAt: string
  updatedAt: string
  payload: Record<string, unknown>
}

export type SalesQuery = {
  kind: SalesKind
  status: string | null
  ownerId: string | null
  subjectType: string | null
  subjectId: string | null
  q: string | null
  periodStart: string | null
  periodEnd: string | null
  cursor: string | null
  limit: number
}

export type SalesWriter = {
  get(id: string): Promise<SalesRecord | null>
  insert(record: SalesRecord): Promise<void>
  replace(record: SalesRecord): Promise<void>
  query(query: SalesQuery): Promise<{ items: SalesRecord[]; nextCursor: string | null }>
}

export type CommandCtx = {
  writer: SalesWriter
  audit: (entry: Omit<AuditEntry, 'workspaceId'>) => Promise<void>
  actorId: string
  now: string
  permissions: readonly WorkspacePermission[]
  origin: 'user' | 'integration'
}

export type CommandBody = {
  action: string
  sent: boolean
  applied: boolean
  auditEventId: string | null
  code: string | null
  record: SalesRecord | null
  preview: { text: string; unresolved: string[] } | null
  dispatch: { messageId: string; to: string; subject: string; text: string } | null
}

function emptyQuery(kind: SalesKind, limit = 50): SalesQuery {
  return {
    kind,
    status: null,
    ownerId: null,
    subjectType: null,
    subjectId: null,
    q: null,
    periodStart: null,
    periodEnd: null,
    cursor: null,
    limit,
  }
}

export function encodeSalesCursor(updatedAt: string, id: string): string {
  return `${updatedAt}~${id}`
}

export function decodeSalesCursor(cursor: string): { updatedAt: string; id: string } | null {
  const split = cursor.split('~')
  const updatedAt = split[0]
  const id = split[1]
  if (!updatedAt || !id || split.length !== 2) return null
  return { updatedAt, id }
}

function matches(row: SalesRecord, query: SalesQuery): boolean {
  if (row.kind !== query.kind) return false
  if (query.status && row.status !== query.status) return false
  if (query.ownerId && row.ownerId !== query.ownerId) return false
  if (query.subjectType && row.subjectType !== query.subjectType) return false
  if (query.subjectId && row.subjectId !== query.subjectId) return false
  if (query.q && !row.searchText.includes(query.q.toLowerCase())) return false
  if (query.periodStart || query.periodEnd) {
    if (!row.periodStart) return false
    if (query.periodStart && row.periodStart < query.periodStart) return false
    if (query.periodEnd && row.periodStart >= query.periodEnd) return false
  }
  return true
}

/** Server-side filter, sort, and cursor page. Both stores call this so they agree. */
export function pageSalesRecords(
  rows: readonly SalesRecord[],
  query: SalesQuery,
): { items: SalesRecord[]; nextCursor: string | null } {
  if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 50) {
    throw new SalesCommandError(400, 'INVALID_CURSOR')
  }
  const sorted = rows
    .filter((row) => matches(row, query))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id))
  let start = 0
  if (query.cursor) {
    const decoded = decodeSalesCursor(query.cursor)
    if (!decoded) throw new SalesCommandError(400, 'INVALID_CURSOR')
    const index = sorted.findIndex(
      (row) => row.updatedAt === decoded.updatedAt && row.id === decoded.id,
    )
    if (index < 0) throw new SalesCommandError(400, 'INVALID_CURSOR')
    start = index + 1
  }
  const items = sorted.slice(start, start + query.limit)
  const last = items[items.length - 1]
  const nextCursor =
    last && start + items.length < sorted.length ? encodeSalesCursor(last.updatedAt, last.id) : null
  return { items, nextCursor }
}

export async function listAll(writer: SalesWriter, query: SalesQuery): Promise<SalesRecord[]> {
  const items: SalesRecord[] = []
  let cursor: string | null = null
  for (let page = 0; page < 200; page += 1) {
    const result = await writer.query({ ...query, cursor, limit: 50 })
    items.push(...result.items)
    if (!result.nextCursor) return items
    cursor = result.nextCursor
  }
  return items
}

function deny(permission: WorkspacePermission, ctx: CommandCtx) {
  if (!ctx.permissions.includes(permission)) throw new SalesCommandError(403, 'PERMISSION_DENIED')
}

function human(origin: unknown) {
  if (origin !== 'user') throw new SalesCommandError(403, 'SILENT_AI_MUTATION_FORBIDDEN')
}

function confirm(value: unknown) {
  if (value !== true) throw new SalesCommandError(400, 'CONFIRMATION_REQUIRED')
}

function text(value: unknown, max: number): string {
  if (typeof value !== 'string') throw new SalesCommandError(400, 'INVALID_BODY')
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > max) throw new SalesCommandError(400, 'INVALID_BODY')
  return trimmed
}

function optionalText(value: unknown, max: number): string | null {
  if (value === undefined || value === null || value === '') return null
  return text(value, max)
}

function iso(value: unknown): string {
  if (typeof value !== 'string' || !ISO.test(value))
    throw new SalesCommandError(400, 'INVALID_BODY')
  return value
}

function currency(value: unknown): string {
  if (typeof value !== 'string' || !CURRENCY.test(value))
    throw new SalesCommandError(400, 'INVALID_BODY')
  return value
}

function optionalCurrency(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null
  return currency(value)
}

function minor(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0)
    throw new SalesCommandError(400, 'INVALID_BODY')
  return value
}

function optionalMinor(value: unknown): number | null {
  if (value === undefined || value === null) return null
  return minor(value)
}

function idOf(value: unknown): string {
  if (typeof value !== 'string' || !ID.test(value)) throw new SalesCommandError(400, 'INVALID_BODY')
  return value
}

function optionalId(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null
  return idOf(value)
}

function bool(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new SalesCommandError(400, 'INVALID_BODY')
  return value
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 50) throw new SalesCommandError(400, 'INVALID_BODY')
  return value.map((item) => text(item, 200))
}

function variables(value: unknown): Record<string, string> {
  if (value === undefined || value === null) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new SalesCommandError(400, 'INVALID_BODY')
  const out: Record<string, string> = {}
  for (const [key, item] of Object.entries(value)) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,40}$/.test(key)) throw new SalesCommandError(400, 'INVALID_BODY')
    out[key] = text(item, 2_000)
  }
  return out
}

function objectBody(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new SalesCommandError(400, 'INVALID_BODY')
  return value as Record<string, unknown>
}

let idSequence = 0
function newId(prefix: string): string {
  idSequence += 1
  return `${prefix}_${idSequence.toString(36)}_${Math.random().toString(36).slice(2, 12)}`
}

function base(
  kind: SalesKind,
  id: string,
  now: string,
  patch: Omit<Partial<SalesRecord>, 'createdAt'> & {
    payload: Record<string, unknown>
    searchText: string
    createdAt?: string | undefined
  },
): SalesRecord {
  return {
    id,
    kind,
    status: patch.status ?? null,
    ownerId: patch.ownerId ?? null,
    subjectType: patch.subjectType ?? null,
    subjectId: patch.subjectId ?? null,
    currency: patch.currency ?? null,
    amountMinor: patch.amountMinor ?? null,
    periodStart: patch.periodStart ?? null,
    periodEnd: patch.periodEnd ?? null,
    searchText: patch.searchText.toLowerCase(),
    createdAt: patch.createdAt ?? now,
    updatedAt: now,
    payload: patch.payload,
  }
}

async function writeAudit(
  ctx: CommandCtx,
  action: AuditAction,
  targetType: string,
  targetId: string,
  details: Record<string, string | number | boolean | null>,
): Promise<string> {
  const id = newId('aud')
  await ctx.audit({
    id,
    actorId: ctx.actorId,
    action,
    targetType,
    targetId,
    at: ctx.now,
    details: { ...details, origin: ctx.origin },
  })
  return id
}

function body(action: string, patch: Partial<CommandBody> = {}): CommandBody {
  return {
    action,
    sent: false,
    applied: false,
    auditEventId: null,
    code: null,
    record: null,
    preview: null,
    dispatch: null,
    ...patch,
  }
}

export function renderTemplate(
  source: string,
  values: Record<string, string>,
): { text: string; unresolved: string[] } {
  const unresolved = new Set<string>()
  const text = source.replace(/\{\{\s*([a-zA-Z][a-zA-Z0-9_]*)\s*\}\}/g, (_match, name: string) => {
    const value = values[name]
    if (value === undefined) {
      unresolved.add(name)
      return `{{${name}}}`
    }
    return value
  })
  return { text, unresolved: [...unresolved] }
}

function payloadString(record: SalesRecord, key: string): string | null {
  const value = record.payload[key]
  return typeof value === 'string' ? value : null
}

function payloadNumber(record: SalesRecord, key: string): number | null {
  const value = record.payload[key]
  return typeof value === 'number' && Number.isInteger(value) ? value : null
}

async function existingOrNull(writer: SalesWriter, id: string | null): Promise<SalesRecord | null> {
  if (!id) return null
  return writer.get(id)
}

export function summarizeMoney(rows: readonly SalesRecord[]): {
  valueMinor: number | null
  currency: string | null
  availability: 'available' | 'unavailable'
  reason: string | null
  knownCount: number
  unknownCount: number
  recordIds: string[]
  freshness: string | null
} {
  const recordIds = rows.map((row) => row.id)
  const freshness = rows.reduce<string | null>(
    (latest, row) => (latest === null || row.updatedAt > latest ? row.updatedAt : latest),
    null,
  )
  if (rows.length === 0) {
    return {
      valueMinor: null,
      currency: null,
      availability: 'unavailable',
      reason: 'no_records',
      knownCount: 0,
      unknownCount: 0,
      recordIds,
      freshness,
    }
  }
  const currencies = new Set(
    rows.map((row) => row.currency).filter((item): item is string => !!item),
  )
  const unknownCount = rows.filter(
    (row) => row.amountMinor === null || row.currency === null,
  ).length
  const knownCount = rows.length - unknownCount
  if (currencies.size > 1) {
    return {
      valueMinor: null,
      currency: null,
      availability: 'unavailable',
      reason: 'currency_mismatch',
      knownCount,
      unknownCount,
      recordIds,
      freshness,
    }
  }
  if (unknownCount > 0) {
    return {
      valueMinor: null,
      currency: [...currencies][0] ?? null,
      availability: 'unavailable',
      reason: 'incomplete_amounts',
      knownCount,
      unknownCount,
      recordIds,
      freshness,
    }
  }
  return {
    valueMinor: rows.reduce((sum, row) => sum + (row.amountMinor ?? 0), 0),
    currency: [...currencies][0] ?? null,
    availability: 'available',
    reason: null,
    knownCount,
    unknownCount: 0,
    recordIds,
    freshness,
  }
}

export function rollupForecast(items: readonly SalesRecord[], commits: readonly SalesRecord[]) {
  const categories = Object.fromEntries(
    FORECAST_CATEGORIES.map((category) => [
      category,
      summarizeMoney(items.filter((row) => payloadString(row, 'category') === category)),
    ]),
  )
  return {
    categories,
    manualCommits: commits.map((row) => ({
      id: row.id,
      amountMinor: row.amountMinor,
      currency: row.currency,
      periodStart: row.periodStart,
      periodEnd: row.periodEnd,
      freshness: row.updatedAt,
      note: payloadString(row, 'note'),
      recordIds: Array.isArray(row.payload['itemIds'])
        ? row.payload['itemIds'].filter((item): item is string => typeof item === 'string')
        : [],
      availability: row.amountMinor === null ? 'unavailable' : 'available',
    })),
    blendedTotal: null,
  }
}

export async function readSalesSection(
  writer: SalesWriter,
  input: {
    section: string
    kind: string | null
    cursor: string | null
    q: string | null
    status: string | null
    ownerId: string | null
    periodStart: string | null
    periodEnd: string | null
    limit: number
  },
  now: string,
) {
  const sections: Record<string, SalesKind[]> = {
    communications: ['mailbox', 'template', 'exclusion', 'message'],
    chat: ['conversation', 'chat_message'],
    calls: ['telephony_config', 'call'],
    sequences: ['sequence', 'sequence_step', 'enrollment', 'task_item', 'call_task'],
    meetings: ['meeting'],
    playbooks: ['playbook', 'playbook_run', 'field_value'],
    scoring: ['score_rule', 'score'],
    goals: ['goal'],
    forecast: ['forecast_item', 'forecast_commit'],
  }
  const kinds = sections[input.section]
  if (!kinds) throw new SalesCommandError(400, 'INVALID_SECTION')
  const lists: Record<string, { items: SalesRecord[]; nextCursor: string | null }> = {}
  for (const kind of kinds) {
    lists[kind] = await writer.query({
      kind,
      status: input.status,
      ownerId: input.ownerId,
      subjectType: null,
      subjectId: null,
      q: input.q,
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
      cursor: input.kind === kind ? input.cursor : null,
      limit: input.limit,
    })
  }
  const messages = await listAll(writer, { ...emptyQuery('message'), status: 'failed' })
  const dispatching = await listAll(writer, { ...emptyQuery('message'), status: 'dispatching' })
  const conversations = await listAll(writer, { ...emptyQuery('conversation'), status: 'open' })
  const enrollments = await listAll(writer, { ...emptyQuery('enrollment'), status: 'active' })
  const meetings = await listAll(writer, { ...emptyQuery('meeting'), status: 'scheduled' })
  const attention = [
    messages.length > 0 ? 'messages_failed' : null,
    dispatching.length > 0 ? 'dispatch_incomplete' : null,
    conversations.some((row) => payloadString(row, 'assigneeUserId') === null)
      ? 'conversations_unassigned'
      : null,
    enrollments.some((row) => (payloadString(row, 'nextDueAt') ?? '') <= now) ? 'steps_due' : null,
    meetings.some((row) => {
      const due = payloadString(row, 'reminderDueAt')
      return due !== null && due <= now && payloadString(row, 'reminderStatus') === 'scheduled'
    })
      ? 'reminders_due'
      : null,
  ].filter((item): item is string => item !== null)

  let forecast = null
  if (input.section === 'forecast') {
    const items = await listAll(writer, {
      ...emptyQuery('forecast_item'),
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
    })
    const commits = await listAll(writer, {
      ...emptyQuery('forecast_commit'),
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
    })
    forecast = input.periodStart && input.periodEnd ? rollupForecast(items, commits) : null
  }

  let goals = null
  if (input.section === 'goals') {
    const goalRows = await listAll(writer, {
      ...emptyQuery('goal'),
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
    })
    goals = await Promise.all(goalRows.map((goal) => goalProgress(writer, goal)))
  }

  const itemCount = Object.values(lists).reduce((sum, page) => sum + page.items.length, 0)
  return {
    contract: SALES_CONTRACT,
    section: input.section,
    generatedAt: now,
    attention,
    lists,
    forecast,
    goals,
    empty: itemCount === 0,
    period:
      input.section === 'forecast' && (!input.periodStart || !input.periodEnd)
        ? { valueMinor: null, reason: 'period_required' }
        : null,
  }
}

async function goalProgress(writer: SalesWriter, goal: SalesRecord) {
  const metric = payloadString(goal, 'metric')
  const periodStart = goal.periodStart
  const periodEnd = goal.periodEnd
  const ownerId = goal.ownerId
  const scope = payloadString(goal, 'scope')
  if (metric === 'calls_logged' || metric === 'meetings_held') {
    const kind = metric === 'calls_logged' ? 'call' : 'meeting'
    const rows = await listAll(writer, {
      ...emptyQuery(kind),
      periodStart,
      periodEnd,
      ownerId: scope === 'user' ? ownerId : null,
    })
    return {
      goal,
      progress: {
        target: goal.amountMinor,
        actual: rows.length,
        unit: 'count' as const,
        currency: null,
        availability: 'available' as const,
        reason: null,
        recordIds: rows.map((row) => row.id),
      },
    }
  }
  const items = await listAll(writer, {
    ...emptyQuery('forecast_item'),
    periodStart,
    periodEnd,
    ownerId: scope === 'user' ? ownerId : null,
  })
  const closed = items.filter((row) => payloadString(row, 'category') === 'closed')
  const summary = summarizeMoney(
    goal.currency ? closed.filter((row) => row.currency === goal.currency) : closed,
  )
  return {
    goal,
    progress: {
      target: goal.amountMinor,
      actual: summary.valueMinor,
      unit: 'minor' as const,
      currency: summary.currency ?? goal.currency,
      availability: summary.availability,
      reason: summary.reason ?? (goal.amountMinor === null ? 'target_unknown' : null),
      recordIds: summary.recordIds,
    },
  }
}

function rejectBilling(subjectType: string) {
  if (BILLING_SUBJECTS.has(subjectType)) throw new SalesCommandError(400, 'BILLING_MIX_FORBIDDEN')
}

async function saveRecord(ctx: CommandCtx, record: SalesRecord, previous: SalesRecord | null) {
  if (previous) await ctx.writer.replace({ ...record, createdAt: previous.createdAt })
  else await ctx.writer.insert(record)
}

export async function executeSalesCommand(
  ctx: CommandCtx,
  raw: unknown,
): Promise<{ status: 200; body: CommandBody }> {
  const input = objectBody(raw)
  human(input['origin'])
  const action = text(input['action'], 80)
  if (input['aiText'] !== undefined || input['narrative'] !== undefined) {
    throw new SalesCommandError(400, 'AI_SCORE_NOT_EVIDENCE')
  }
  const result = await runAction(ctx, action, input)
  return { status: 200, body: result }
}

async function runAction(
  ctx: CommandCtx,
  action: string,
  input: Record<string, unknown>,
): Promise<CommandBody> {
  switch (action) {
    case 'save_mailbox':
      return saveMailbox(ctx, input)
    case 'save_template':
      return saveTemplate(ctx, input)
    case 'save_exclusion':
      return saveExclusion(ctx, input)
    case 'preview_message':
      return previewMessage(ctx, input)
    case 'queue_message':
      return queueMessage(ctx, input)
    case 'begin_send':
      return beginSend(ctx, input)
    case 'finish_send':
      return finishSend(ctx, input)
    case 'release_dispatch':
      return releaseDispatch(ctx, input)
    case 'save_conversation':
      return saveConversation(ctx, input)
    case 'assign_conversation':
      return assignConversation(ctx, input)
    case 'close_conversation':
      return closeConversation(ctx, input)
    case 'record_chat_message':
      return recordChat(ctx, input)
    case 'close_due_conversations':
      return closeDue(ctx, input)
    case 'save_telephony':
      return saveTelephony(ctx, input)
    case 'log_call':
      return logCall(ctx, input, 'user')
    case 'save_sequence':
      return saveSequence(ctx, input)
    case 'preview_sequence':
      return previewSequence(ctx, input)
    case 'enroll_sequence':
      return enrollSequence(ctx, input)
    case 'unenroll_sequence':
      return unenroll(ctx, input, 'operator')
    case 'run_due_steps':
      return runDueSteps(ctx, input)
    case 'save_meeting':
      return saveMeeting(ctx, input)
    case 'cancel_meeting':
      return cancelMeeting(ctx, input)
    case 'mark_due_reminders':
      return markReminders(ctx, input)
    case 'save_playbook':
      return savePlaybook(ctx, input)
    case 'run_playbook_step':
      return runPlaybook(ctx, input)
    case 'save_score_rule':
      return saveScoreRule(ctx, input)
    case 'apply_score':
      return applyScore(ctx, input)
    case 'save_goal':
      return saveGoal(ctx, input)
    case 'save_forecast_item':
      return saveForecastItem(ctx, input)
    case 'commit_forecast':
      return commitForecast(ctx, input)
    default:
      throw new SalesCommandError(400, 'INVALID_ACTION')
  }
}

async function saveMailbox(ctx: CommandCtx, input: Record<string, unknown>): Promise<CommandBody> {
  const scope = text(input['scope'], 20)
  if (scope !== 'personal' && scope !== 'team') throw new SalesCommandError(400, 'INVALID_BODY')
  deny(scope === 'team' ? 'sales.manage' : 'sales.write', ctx)
  const id = optionalId(input['id']) ?? newId('mbx')
  const previous = await existingOrNull(ctx.writer, input['id'] === undefined ? null : id)
  if (previous && previous.kind !== 'mailbox') throw new SalesCommandError(404, 'NOT_FOUND')
  const address = text(input['address'], 320).toLowerCase()
  if (!EMAIL.test(address)) throw new SalesCommandError(400, 'INVALID_BODY')
  const members = scope === 'team' ? stringList(input['memberUserIds']) : [ctx.actorId]
  const record = base('mailbox', id, ctx.now, {
    status: 'active',
    ownerId: ctx.actorId,
    searchText: `${text(input['name'], 200)} ${address}`,
    createdAt: previous?.createdAt,
    payload: {
      name: text(input['name'], 200),
      scope,
      address,
      memberUserIds: members,
      signature: optionalText(input['signature'], 4_000),
    },
  })
  await saveRecord(ctx, record, previous)
  const auditEventId = await writeAudit(ctx, 'sales_mailbox_saved', 'mailbox', id, {
    scope,
    address,
  })
  return body('save_mailbox', { applied: true, auditEventId, record })
}

async function saveTemplate(ctx: CommandCtx, input: Record<string, unknown>): Promise<CommandBody> {
  deny('sales.write', ctx)
  const kind = text(input['kind'], 20)
  if (kind !== 'template' && kind !== 'snippet') throw new SalesCommandError(400, 'INVALID_BODY')
  const id = optionalId(input['id']) ?? newId('tpl')
  const previous = await existingOrNull(ctx.writer, optionalId(input['id']))
  if (previous && previous.kind !== 'template') throw new SalesCommandError(404, 'NOT_FOUND')
  const source = text(input['body'], 20_000)
  const names = stringList(input['variables'] ?? [])
  const record = base('template', id, ctx.now, {
    status: 'active',
    ownerId: ctx.actorId,
    searchText: `${text(input['name'], 200)} ${source}`,
    createdAt: previous?.createdAt,
    payload: { name: text(input['name'], 200), templateKind: kind, body: source, variables: names },
  })
  await saveRecord(ctx, record, previous)
  const auditEventId = await writeAudit(ctx, 'sales_template_saved', 'template', id, { kind })
  return body('save_template', { applied: true, auditEventId, record })
}

async function saveExclusion(
  ctx: CommandCtx,
  input: Record<string, unknown>,
): Promise<CommandBody> {
  deny('sales.manage', ctx)
  const address = text(input['address'], 320).toLowerCase()
  if (!EMAIL.test(address)) throw new SalesCommandError(400, 'INVALID_BODY')
  const id = optionalId(input['id']) ?? newId('ex')
  const previous = await existingOrNull(ctx.writer, optionalId(input['id']))
  const record = base('exclusion', id, ctx.now, {
    status: 'active',
    searchText: address,
    createdAt: previous?.createdAt,
    payload: { address, reason: text(input['reason'], 500) },
  })
  await saveRecord(ctx, record, previous)
  const auditEventId = await writeAudit(ctx, 'sales_exclusion_saved', 'exclusion', id, { address })
  return body('save_exclusion', { applied: true, auditEventId, record })
}

async function exclusions(writer: SalesWriter): Promise<Set<string>> {
  const rows = await listAll(writer, { ...emptyQuery('exclusion'), status: 'active' })
  return new Set(
    rows.map((row) => payloadString(row, 'address')).filter((item): item is string => !!item),
  )
}

async function previewMessage(
  ctx: CommandCtx,
  input: Record<string, unknown>,
): Promise<CommandBody> {
  deny('sales.read', ctx)
  const rendered = renderTemplate(text(input['body'], 20_000), variables(input['variables']))
  return body('preview_message', { preview: rendered, code: 'PREVIEW' })
}

async function queueMessage(ctx: CommandCtx, input: Record<string, unknown>): Promise<CommandBody> {
  deny('sales.write', ctx)
  const mailbox = await ctx.writer.get(idOf(input['mailboxId']))
  if (!mailbox || mailbox.kind !== 'mailbox') throw new SalesCommandError(404, 'MAILBOX_NOT_FOUND')
  assertMailbox(ctx, mailbox)
  const id = optionalId(input['id']) ?? newId('msg')
  const previous = await existingOrNull(ctx.writer, optionalId(input['id']))
  if (previous && (previous.kind !== 'message' || previous.status === 'sent')) {
    throw new SalesCommandError(409, 'MESSAGE_LOCKED')
  }
  const to = text(input['to'], 320).toLowerCase()
  if (!EMAIL.test(to)) throw new SalesCommandError(400, 'INVALID_BODY')
  const rendered = renderTemplate(text(input['body'], 20_000), variables(input['variables']))
  const blocked = (await exclusions(ctx.writer)).has(to)
  const record = base('message', id, ctx.now, {
    status: blocked ? 'failed' : 'draft',
    ownerId: ctx.actorId,
    subjectType: optionalText(input['subjectType'], 40),
    subjectId: optionalText(input['subjectId'], 120),
    searchText: `${to} ${text(input['subject'], 300)}`,
    createdAt: previous?.createdAt,
    payload: {
      mailboxId: mailbox.id,
      to,
      subject: text(input['subject'], 300),
      body: rendered.text,
      threadId: optionalText(input['threadId'], 120) ?? id,
      templateId: optionalId(input['templateId']),
      unresolved: rendered.unresolved,
      failureReason: blocked ? 'excluded' : null,
      acceptanceId: null,
      acceptedAt: null,
      attachments: attachments(input['attachments']),
    },
  })
  if (input['subjectType']) rejectBilling(text(input['subjectType'], 40))
  await saveRecord(ctx, record, previous)
  const auditEventId = await writeAudit(
    ctx,
    blocked ? 'sales_message_failed' : 'sales_message_queued',
    'message',
    id,
    { status: record.status, reason: blocked ? 'excluded' : 'draft' },
  )
  return body('queue_message', {
    applied: true,
    auditEventId,
    record,
    code: blocked ? 'excluded' : null,
  })
}

function attachments(value: unknown): { name: string; byteSize: number; digest: string }[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > 10) throw new SalesCommandError(400, 'INVALID_BODY')
  return value.map((item) => {
    const row = objectBody(item)
    const digest = text(row['digest'], 128)
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new SalesCommandError(400, 'INVALID_BODY')
    return { name: text(row['name'], 200), byteSize: minor(row['byteSize']), digest }
  })
}

function assertMailbox(ctx: CommandCtx, mailbox: SalesRecord) {
  const members = Array.isArray(mailbox.payload['memberUserIds'])
    ? mailbox.payload['memberUserIds'].filter((item): item is string => typeof item === 'string')
    : []
  const allowed =
    mailbox.ownerId === ctx.actorId ||
    members.includes(ctx.actorId) ||
    ctx.permissions.includes('sales.manage')
  if (!allowed) throw new SalesCommandError(403, 'MAILBOX_FORBIDDEN')
}

async function beginSend(ctx: CommandCtx, input: Record<string, unknown>): Promise<CommandBody> {
  deny('sales.send', ctx)
  confirm(input['confirm'])
  const message = await ctx.writer.get(idOf(input['messageId']))
  if (!message || message.kind !== 'message') throw new SalesCommandError(404, 'NOT_FOUND')
  if (message.status === 'sent' && payloadString(message, 'acceptanceId')) {
    return body('begin_send', { sent: true, applied: true, record: message, code: 'ALREADY_SENT' })
  }
  if (message.status === 'dispatching') {
    throw new SalesCommandError(409, 'DISPATCH_IN_PROGRESS')
  }
  const mailbox = await ctx.writer.get(payloadString(message, 'mailboxId') ?? '')
  if (!mailbox) throw new SalesCommandError(404, 'MAILBOX_NOT_FOUND')
  assertMailbox(ctx, mailbox)
  const to = payloadString(message, 'to') ?? ''
  if (!EMAIL.test(to)) {
    const failed = {
      ...message,
      status: 'failed',
      updatedAt: ctx.now,
      payload: { ...message.payload, failureReason: 'recipient_required', acceptanceId: null },
    }
    await ctx.writer.replace(failed)
    const auditEventId = await writeAudit(ctx, 'sales_message_failed', 'message', message.id, {
      reason: 'recipient_required',
    })
    return body('begin_send', {
      applied: true,
      auditEventId,
      record: failed,
      code: 'recipient_required',
    })
  }
  if ((await exclusions(ctx.writer)).has(to)) {
    const failed = {
      ...message,
      status: 'failed',
      updatedAt: ctx.now,
      payload: { ...message.payload, failureReason: 'excluded' },
    }
    await ctx.writer.replace(failed)
    const auditEventId = await writeAudit(ctx, 'sales_message_failed', 'message', message.id, {
      reason: 'excluded',
    })
    return body('begin_send', { applied: true, auditEventId, record: failed, code: 'excluded' })
  }
  const unresolved = message.payload['unresolved']
  if (Array.isArray(unresolved) && unresolved.length > 0) {
    throw new SalesCommandError(400, 'UNRESOLVED_VARIABLES')
  }
  if (input['transportConfigured'] !== true) {
    const queued = {
      ...message,
      status: 'queued',
      updatedAt: ctx.now,
      payload: { ...message.payload, failureReason: 'transport_unavailable', acceptanceId: null },
    }
    await ctx.writer.replace(queued)
    const auditEventId = await writeAudit(ctx, 'sales_message_queued', 'message', message.id, {
      reason: 'transport_unavailable',
    })
    return body('begin_send', {
      applied: true,
      auditEventId,
      record: queued,
      code: 'transport_unavailable',
    })
  }
  const dispatching = {
    ...message,
    status: 'dispatching',
    updatedAt: ctx.now,
    payload: { ...message.payload, failureReason: null },
  }
  await ctx.writer.replace(dispatching)
  const auditEventId = await writeAudit(ctx, 'sales_message_queued', 'message', message.id, {
    reason: 'dispatching',
  })
  return body('begin_send', {
    applied: true,
    auditEventId,
    record: dispatching,
    dispatch: {
      messageId: message.id,
      to,
      subject: payloadString(message, 'subject') ?? '',
      text: payloadString(message, 'body') ?? '',
    },
  })
}

async function finishSend(ctx: CommandCtx, input: Record<string, unknown>): Promise<CommandBody> {
  deny('sales.send', ctx)
  const message = await ctx.writer.get(idOf(input['messageId']))
  if (!message || message.kind !== 'message' || message.status !== 'dispatching') {
    throw new SalesCommandError(409, 'DISPATCH_IN_PROGRESS')
  }
  const accepted = input['accepted'] === true
  const acceptanceId = optionalText(input['acceptanceId'], 200)
  if (accepted) {
    if (!acceptanceId) throw new SalesCommandError(400, 'ACCEPTANCE_REQUIRED')
    const sent = {
      ...message,
      status: 'sent',
      updatedAt: ctx.now,
      payload: {
        ...message.payload,
        acceptanceId,
        acceptedAt: ctx.now,
        failureReason: null,
      },
    }
    await ctx.writer.replace(sent)
    const auditEventId = await writeAudit(ctx, 'sales_message_sent', 'message', message.id, {
      acceptanceId,
    })
    return body('finish_send', { sent: true, applied: true, auditEventId, record: sent })
  }
  const reason = text(input['reason'], 200)
  const failed = {
    ...message,
    status: 'failed',
    updatedAt: ctx.now,
    payload: { ...message.payload, failureReason: reason, acceptanceId: null, acceptedAt: null },
  }
  await ctx.writer.replace(failed)
  const auditEventId = await writeAudit(ctx, 'sales_message_failed', 'message', message.id, {
    reason,
  })
  return body('finish_send', { applied: true, auditEventId, record: failed, code: reason })
}

async function releaseDispatch(
  ctx: CommandCtx,
  input: Record<string, unknown>,
): Promise<CommandBody> {
  deny('sales.send', ctx)
  confirm(input['confirm'])
  const message = await ctx.writer.get(idOf(input['messageId']))
  if (!message || message.status !== 'dispatching') throw new SalesCommandError(404, 'NOT_FOUND')
  const failed = {
    ...message,
    status: 'failed',
    updatedAt: ctx.now,
    payload: { ...message.payload, failureReason: 'dispatch_incomplete', acceptanceId: null },
  }
  await ctx.writer.replace(failed)
  const auditEventId = await writeAudit(ctx, 'sales_message_failed', 'message', message.id, {
    reason: 'dispatch_incomplete',
  })
  return body('release_dispatch', {
    applied: true,
    auditEventId,
    record: failed,
    code: 'dispatch_incomplete',
  })
}

async function saveConversation(
  ctx: CommandCtx,
  input: Record<string, unknown>,
): Promise<CommandBody> {
  deny('sales.write', ctx)
  const subjectType = text(input['subjectType'], 40)
  rejectBilling(subjectType)
  const subjectId = text(input['subjectId'], 120)
  const id = optionalId(input['id']) ?? newId('chat')
  const previous = await existingOrNull(ctx.writer, optionalId(input['id']))
  const record = base('conversation', id, ctx.now, {
    status: 'open',
    ownerId: ctx.actorId,
    subjectType,
    subjectId,
    searchText: `${subjectType} ${subjectId}`,
    createdAt: previous?.createdAt,
    payload: {
      channel: 'messaging',
      assigneeUserId: optionalId(input['assigneeUserId']),
      autoCloseAfterMinutes: optionalMinor(input['autoCloseAfterMinutes']),
    },
  })
  await saveRecord(ctx, record, previous)
  const auditEventId = await writeAudit(ctx, 'sales_conversation_assigned', 'conversation', id, {
    assignee: payloadString(record, 'assigneeUserId'),
  })
  return body('save_conversation', { applied: true, auditEventId, record })
}

async function assignConversation(
  ctx: CommandCtx,
  input: Record<string, unknown>,
): Promise<CommandBody> {
  deny('sales.write', ctx)
  confirm(input['confirm'])
  const conversation = await required(ctx, idOf(input['conversationId']), 'conversation')
  const assignee = idOf(input['assigneeUserId'])
  const record = {
    ...conversation,
    updatedAt: ctx.now,
    payload: { ...conversation.payload, assigneeUserId: assignee },
  }
  await ctx.writer.replace(record)
  const auditEventId = await writeAudit(
    ctx,
    'sales_conversation_assigned',
    'conversation',
    record.id,
    {
      assignee,
      before: payloadString(conversation, 'assigneeUserId'),
    },
  )
  return body('assign_conversation', { applied: true, auditEventId, record })
}

async function closeConversation(
  ctx: CommandCtx,
  input: Record<string, unknown>,
): Promise<CommandBody> {
  deny('sales.write', ctx)
  confirm(input['confirm'])
  const conversation = await required(ctx, idOf(input['conversationId']), 'conversation')
  const record = { ...conversation, status: 'closed', updatedAt: ctx.now }
  await ctx.writer.replace(record)
  const auditEventId = await writeAudit(
    ctx,
    'sales_conversation_closed',
    'conversation',
    record.id,
    {
      status: 'closed',
    },
  )
  return body('close_conversation', { applied: true, auditEventId, record })
}

async function recordChat(ctx: CommandCtx, input: Record<string, unknown>): Promise<CommandBody> {
  deny('sales.write', ctx)
  const conversation = await required(ctx, idOf(input['conversationId']), 'conversation')
  const direction = text(input['direction'], 20)
  if (direction !== 'inbound' && direction !== 'outbound')
    throw new SalesCommandError(400, 'INVALID_BODY')
  const id = newId('cmsg')
  const record = base('chat_message', id, ctx.now, {
    status: 'recorded',
    ownerId: ctx.actorId,
    subjectType: conversation.subjectType,
    subjectId: conversation.subjectId,
    searchText: text(input['body'], 20_000),
    payload: {
      conversationId: conversation.id,
      body: text(input['body'], 20_000),
      direction,
      delivery: 'recorded',
      acceptanceId: null,
    },
  })
  await ctx.writer.insert(record)
  const auditEventId = await writeAudit(ctx, 'sales_chat_recorded', 'chat_message', id, {
    delivery: 'recorded',
    direction,
  })
  return body('record_chat_message', { applied: true, auditEventId, record, code: 'recorded' })
}

async function closeDue(ctx: CommandCtx, input: Record<string, unknown>): Promise<CommandBody> {
  deny('sales.write', ctx)
  confirm(input['confirm'])
  const rows = await listAll(ctx.writer, { ...emptyQuery('conversation'), status: 'open' })
  let closed = 0
  let auditEventId: string | null = null
  for (const row of rows) {
    const minutes = payloadNumber(row, 'autoCloseAfterMinutes')
    if (minutes === null) continue
    const due = new Date(row.updatedAt).getTime() + minutes * 60_000
    if (due > new Date(ctx.now).getTime()) continue
    await ctx.writer.replace({ ...row, status: 'closed', updatedAt: ctx.now })
    auditEventId = await writeAudit(ctx, 'sales_conversation_closed', 'conversation', row.id, {
      reason: 'auto_close_due',
    })
    closed += 1
  }
  return body('close_due_conversations', {
    applied: closed > 0,
    auditEventId,
    code: String(closed),
  })
}

async function saveTelephony(
  ctx: CommandCtx,
  input: Record<string, unknown>,
): Promise<CommandBody> {
  deny('sales.manage', ctx)
  const tokenHash = text(input['tokenHash'], 128)
  const previous = await ctx.writer.get('telephony')
  const record = base('telephony_config', 'telephony', ctx.now, {
    status: 'active',
    ownerId: ctx.actorId,
    searchText: text(input['displayName'], 200),
    createdAt: previous?.createdAt,
    payload: { displayName: text(input['displayName'], 200), tokenHash, channel: 'telephony' },
  })
  await saveRecord(ctx, record, previous)
  const auditEventId = await writeAudit(
    ctx,
    'sales_provider_event',
    'telephony_config',
    'telephony',
    {
      configured: true,
    },
  )
  return body('save_telephony', { applied: true, auditEventId, record })
}

async function logCall(
  ctx: CommandCtx,
  input: Record<string, unknown>,
  source: 'user' | 'webhook',
): Promise<CommandBody> {
  if (source === 'user') {
    deny('sales.write', ctx)
    confirm(input['confirm'])
  }
  const direction = text(input['direction'], 20)
  const outcome = text(input['outcome'], 20)
  if (
    (direction !== 'inbound' && direction !== 'outbound') ||
    !['answered', 'missed', 'voicemail', 'failed'].includes(outcome)
  ) {
    throw new SalesCommandError(400, 'INVALID_BODY')
  }
  const subjectType = text(input['subjectType'], 40)
  rejectBilling(subjectType)
  const occurredAt = iso(input['occurredAt'])
  const duration = optionalMinor(input['durationSeconds'])
  const id = newId('call')
  const record = base('call', id, ctx.now, {
    status: outcome,
    ownerId: source === 'user' ? ctx.actorId : text(input['ownerUserId'], 120),
    subjectType,
    subjectId: text(input['subjectId'], 120),
    periodStart: occurredAt,
    periodEnd: occurredAt,
    searchText: `${direction} ${outcome} ${subjectType}`,
    payload: { direction, outcome, durationSeconds: duration, source, occurredAt },
  })
  await ctx.writer.insert(record)
  const auditEventId = await writeAudit(ctx, 'sales_call_logged', 'call', id, {
    direction,
    outcome,
    source,
    durationSeconds: duration,
  })
  return body('log_call', { applied: true, auditEventId, record })
}

async function saveSequence(ctx: CommandCtx, input: Record<string, unknown>): Promise<CommandBody> {
  deny('sales.manage', ctx)
  const id = optionalId(input['id']) ?? newId('seq')
  const previous = await existingOrNull(ctx.writer, optionalId(input['id']))
  const steps = objectList(input['steps'])
  if (steps.length < 1 || steps.length > 30) throw new SalesCommandError(400, 'INVALID_BODY')
  const record = base('sequence', id, ctx.now, {
    status: 'active',
    ownerId: ctx.actorId,
    searchText: text(input['name'], 200),
    createdAt: previous?.createdAt,
    payload: {
      name: text(input['name'], 200),
      unenrollOnReply: bool(input['unenrollOnReply']),
      unenrollOnMeeting: bool(input['unenrollOnMeeting']),
    },
  })
  await saveRecord(ctx, record, previous)
  const existingSteps = await listAll(ctx.writer, emptyQuery('sequence_step'))
  for (const step of existingSteps.filter((row) => payloadString(row, 'sequenceId') === id)) {
    await ctx.writer.replace({ ...step, status: 'retired', updatedAt: ctx.now })
  }
  let position = 0
  for (const step of steps) {
    const stepKind = text(step['stepKind'], 20)
    if (!['email', 'task', 'call'].includes(stepKind))
      throw new SalesCommandError(400, 'INVALID_BODY')
    position += 1
    await ctx.writer.insert(
      base('sequence_step', newId('step'), ctx.now, {
        status: 'active',
        searchText: stepKind,
        payload: {
          sequenceId: id,
          position,
          stepKind,
          delayMinutes: minor(step['delayMinutes']),
          body: text(step['body'], 20_000),
          templateId: optionalId(step['templateId']),
        },
      }),
    )
  }
  const auditEventId = await writeAudit(ctx, 'sales_sequence_saved', 'sequence', id, {
    steps: position,
  })
  return body('save_sequence', { applied: true, auditEventId, record })
}

function objectList(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new SalesCommandError(400, 'INVALID_BODY')
  return value.map((item) => objectBody(item))
}

async function previewSequence(
  ctx: CommandCtx,
  input: Record<string, unknown>,
): Promise<CommandBody> {
  deny('sales.read', ctx)
  const sequence = await required(ctx, idOf(input['sequenceId']), 'sequence')
  const steps = (
    await listAll(ctx.writer, { ...emptyQuery('sequence_step'), status: 'active' })
  ).filter((row) => payloadString(row, 'sequenceId') === sequence.id)
  const rendered = steps
    .sort((a, b) => (payloadNumber(a, 'position') ?? 0) - (payloadNumber(b, 'position') ?? 0))
    .map(
      (step) =>
        renderTemplate(payloadString(step, 'body') ?? '', variables(input['variables'])).text,
    )
  return body('preview_sequence', {
    preview: { text: rendered.join('\n---\n'), unresolved: [] },
    code: 'PREVIEW',
    record: sequence,
  })
}

async function enrollSequence(
  ctx: CommandCtx,
  input: Record<string, unknown>,
): Promise<CommandBody> {
  deny('sales.send', ctx)
  confirm(input['confirm'])
  const sequence = await required(ctx, idOf(input['sequenceId']), 'sequence')
  const subjectType = text(input['subjectType'], 40)
  rejectBilling(subjectType)
  const subjectId = text(input['subjectId'], 120)
  const steps = (await listAll(ctx.writer, { ...emptyQuery('sequence_step'), status: 'active' }))
    .filter((row) => payloadString(row, 'sequenceId') === sequence.id)
    .sort((a, b) => (payloadNumber(a, 'position') ?? 0) - (payloadNumber(b, 'position') ?? 0))
  const first = steps[0]
  if (!first) throw new SalesCommandError(409, 'SEQUENCE_EMPTY')
  const delay = payloadNumber(first, 'delayMinutes') ?? 0
  const due = new Date(new Date(ctx.now).getTime() + delay * 60_000).toISOString()
  const id = `enroll_${sequence.id}_${subjectType}_${subjectId}`.slice(0, 120)
  const previous = await ctx.writer.get(id)
  const record = base('enrollment', id, ctx.now, {
    status: 'active',
    ownerId: ctx.actorId,
    subjectType,
    subjectId,
    searchText: `${sequence.id} ${subjectId}`,
    createdAt: previous?.createdAt,
    payload: {
      sequenceId: sequence.id,
      mailboxId: optionalId(input['mailboxId']),
      nextStepPosition: 1,
      nextDueAt: due,
      unenrollReason: null,
    },
  })
  await saveRecord(ctx, record, previous)
  const auditEventId = await writeAudit(ctx, 'sales_sequence_enrolled', 'enrollment', id, {
    sequenceId: sequence.id,
    subjectType,
    subjectId,
  })
  return body('enroll_sequence', { applied: true, auditEventId, record })
}

async function unenroll(
  ctx: CommandCtx,
  input: Record<string, unknown>,
  source: string,
): Promise<CommandBody> {
  if (source === 'operator') {
    deny('sales.send', ctx)
    confirm(input['confirm'])
  }
  const enrollment = await required(ctx, idOf(input['enrollmentId']), 'enrollment')
  const reason = text(input['reason'], 200)
  const record = {
    ...enrollment,
    status: 'unenrolled',
    updatedAt: ctx.now,
    payload: { ...enrollment.payload, unenrollReason: reason },
  }
  await ctx.writer.replace(record)
  const auditEventId = await writeAudit(ctx, 'sales_sequence_unenrolled', 'enrollment', record.id, {
    reason,
  })
  return body('unenroll_sequence', { applied: true, auditEventId, record })
}

async function runDueSteps(ctx: CommandCtx, input: Record<string, unknown>): Promise<CommandBody> {
  deny('sales.send', ctx)
  confirm(input['confirm'])
  const enrollments = await listAll(ctx.writer, { ...emptyQuery('enrollment'), status: 'active' })
  let created = 0
  let auditEventId: string | null = null
  for (const enrollment of enrollments) {
    const due = payloadString(enrollment, 'nextDueAt')
    if (!due || due > ctx.now) continue
    const position = payloadNumber(enrollment, 'nextStepPosition') ?? 1
    const steps = (
      await listAll(ctx.writer, { ...emptyQuery('sequence_step'), status: 'active' })
    ).filter((row) => payloadString(row, 'sequenceId') === payloadString(enrollment, 'sequenceId'))
    const step = steps.find((row) => payloadNumber(row, 'position') === position)
    if (!step) {
      await ctx.writer.replace({ ...enrollment, status: 'completed', updatedAt: ctx.now })
      continue
    }
    const stepKind = payloadString(step, 'stepKind')
    const queueId = newId('queue')
    if (stepKind === 'email') {
      const mailboxId = payloadString(enrollment, 'mailboxId')
      if (!mailboxId) throw new SalesCommandError(409, 'MAILBOX_REQUIRED')
      await ctx.writer.insert(
        base('message', queueId, ctx.now, {
          status: 'queued',
          ownerId: ctx.actorId,
          subjectType: enrollment.subjectType,
          subjectId: enrollment.subjectId,
          searchText: payloadString(step, 'body') ?? '',
          payload: {
            mailboxId,
            to: null,
            subject: 'sequence',
            body: payloadString(step, 'body'),
            threadId: queueId,
            unresolved: [],
            failureReason: 'recipient_required',
            acceptanceId: null,
            acceptedAt: null,
            sequenceEnrollmentId: enrollment.id,
          },
        }),
      )
    } else if (stepKind === 'task') {
      await ctx.writer.insert(
        base('task_item', queueId, ctx.now, {
          status: 'open',
          ownerId: ctx.actorId,
          subjectType: enrollment.subjectType,
          subjectId: enrollment.subjectId,
          searchText: payloadString(step, 'body') ?? '',
          payload: { body: payloadString(step, 'body'), enrollmentId: enrollment.id },
        }),
      )
    } else {
      await ctx.writer.insert(
        base('call_task', queueId, ctx.now, {
          status: 'open',
          ownerId: ctx.actorId,
          subjectType: enrollment.subjectType,
          subjectId: enrollment.subjectId,
          searchText: payloadString(step, 'body') ?? '',
          payload: { body: payloadString(step, 'body'), enrollmentId: enrollment.id },
        }),
      )
    }
    const next = steps.find((row) => payloadNumber(row, 'position') === position + 1)
    if (!next) {
      await ctx.writer.replace({ ...enrollment, status: 'completed', updatedAt: ctx.now })
    } else {
      const delay = payloadNumber(next, 'delayMinutes') ?? 0
      const nextDue = new Date(new Date(ctx.now).getTime() + delay * 60_000).toISOString()
      await ctx.writer.replace({
        ...enrollment,
        updatedAt: ctx.now,
        payload: { ...enrollment.payload, nextStepPosition: position + 1, nextDueAt: nextDue },
      })
    }
    auditEventId = await writeAudit(ctx, 'sales_step_queued', 'enrollment', enrollment.id, {
      stepKind: stepKind ?? 'unknown',
      queueId,
      sent: false,
    })
    created += 1
  }
  return body('run_due_steps', { applied: created > 0, auditEventId, code: String(created) })
}

async function saveMeeting(ctx: CommandCtx, input: Record<string, unknown>): Promise<CommandBody> {
  deny('sales.write', ctx)
  const kind = text(input['kind'], 20)
  if (!['one_to_one', 'group', 'round_robin'].includes(kind))
    throw new SalesCommandError(400, 'INVALID_BODY')
  const startsAt = iso(input['startsAt'])
  const endsAt = iso(input['endsAt'])
  const reminderMinutes = minor(input['reminderMinutes'])
  const reminderDueAt = new Date(
    new Date(startsAt).getTime() - reminderMinutes * 60_000,
  ).toISOString()
  const subjectType = optionalText(input['subjectType'], 40)
  if (subjectType) rejectBilling(subjectType)
  const participants = stringList(input['participantUserIds'] ?? [])
  const robin = stringList(input['roundRobinUserIds'] ?? [])
  const owner =
    kind === 'round_robin'
      ? (robin[
          robin.length === 0
            ? -1
            : hashOwner(text(input['subjectId'] ?? ctx.actorId, 120), robin.length)
        ] ?? ctx.actorId)
      : ctx.actorId
  const id = optionalId(input['id']) ?? newId('mtg')
  const previous = await existingOrNull(ctx.writer, optionalId(input['id']))
  const record = base('meeting', id, ctx.now, {
    status: 'scheduled',
    ownerId: owner,
    subjectType,
    subjectId: optionalText(input['subjectId'], 120),
    periodStart: startsAt,
    periodEnd: endsAt,
    searchText: text(input['title'], 200),
    createdAt: previous?.createdAt,
    payload: {
      kind,
      title: text(input['title'], 200),
      startsAt,
      endsAt,
      participantUserIds: participants,
      roundRobinUserIds: robin,
      reminderDueAt,
      reminderStatus: 'scheduled',
    },
  })
  await saveRecord(ctx, record, previous)
  if (subjectType && record.subjectId) await unenrollForMeeting(ctx, subjectType, record.subjectId)
  const auditEventId = await writeAudit(ctx, 'sales_meeting_scheduled', 'meeting', id, {
    kind,
    reminderDueAt,
  })
  return body('save_meeting', { applied: true, auditEventId, record })
}

function hashOwner(value: string, size: number): number {
  let hash = 0
  for (const char of value) hash = (hash + char.charCodeAt(0)) % size
  return hash
}

async function unenrollForMeeting(ctx: CommandCtx, subjectType: string, subjectId: string) {
  const sequences = await listAll(ctx.writer, { ...emptyQuery('sequence'), status: 'active' })
  const flagged = new Set(
    sequences.filter((row) => row.payload['unenrollOnMeeting'] === true).map((row) => row.id),
  )
  const enrollments = await listAll(ctx.writer, {
    ...emptyQuery('enrollment'),
    status: 'active',
    subjectType,
    subjectId,
  })
  for (const enrollment of enrollments) {
    if (!flagged.has(payloadString(enrollment, 'sequenceId') ?? '')) continue
    await ctx.writer.replace({
      ...enrollment,
      status: 'unenrolled',
      updatedAt: ctx.now,
      payload: { ...enrollment.payload, unenrollReason: 'meeting_scheduled' },
    })
    await writeAudit(ctx, 'sales_sequence_unenrolled', 'enrollment', enrollment.id, {
      reason: 'meeting_scheduled',
    })
  }
}

async function cancelMeeting(
  ctx: CommandCtx,
  input: Record<string, unknown>,
): Promise<CommandBody> {
  deny('sales.write', ctx)
  confirm(input['confirm'])
  const meeting = await required(ctx, idOf(input['meetingId']), 'meeting')
  const record = { ...meeting, status: 'cancelled', updatedAt: ctx.now }
  await ctx.writer.replace(record)
  const auditEventId = await writeAudit(ctx, 'sales_meeting_cancelled', 'meeting', meeting.id, {
    status: 'cancelled',
  })
  return body('cancel_meeting', { applied: true, auditEventId, record })
}

async function markReminders(
  ctx: CommandCtx,
  input: Record<string, unknown>,
): Promise<CommandBody> {
  deny('sales.write', ctx)
  confirm(input['confirm'])
  const meetings = await listAll(ctx.writer, { ...emptyQuery('meeting'), status: 'scheduled' })
  let marked = 0
  for (const meeting of meetings) {
    const due = payloadString(meeting, 'reminderDueAt')
    if (!due || due > ctx.now || payloadString(meeting, 'reminderStatus') !== 'scheduled') continue
    await ctx.writer.replace({
      ...meeting,
      updatedAt: ctx.now,
      payload: { ...meeting.payload, reminderStatus: 'due' },
    })
    marked += 1
  }
  return body('mark_due_reminders', { applied: marked > 0, code: String(marked) })
}

async function savePlaybook(ctx: CommandCtx, input: Record<string, unknown>): Promise<CommandBody> {
  deny('sales.manage', ctx)
  const steps = objectList(input['steps']).map((step) => ({
    id: optionalId(step['id']) ?? newId('pbstep'),
    label: text(step['label'], 200),
    fieldKey: text(step['fieldKey'], 80),
  }))
  if (steps.length < 1) throw new SalesCommandError(400, 'INVALID_BODY')
  const id = optionalId(input['id']) ?? newId('pb')
  const previous = await existingOrNull(ctx.writer, optionalId(input['id']))
  const record = base('playbook', id, ctx.now, {
    status: 'active',
    ownerId: ctx.actorId,
    searchText: text(input['name'], 200),
    createdAt: previous?.createdAt,
    payload: { name: text(input['name'], 200), steps },
  })
  await saveRecord(ctx, record, previous)
  const auditEventId = await writeAudit(ctx, 'sales_playbook_saved', 'playbook', id, {
    steps: steps.length,
  })
  return body('save_playbook', { applied: true, auditEventId, record })
}

async function runPlaybook(ctx: CommandCtx, input: Record<string, unknown>): Promise<CommandBody> {
  deny('sales.write', ctx)
  confirm(input['confirm'])
  const playbook = await required(ctx, idOf(input['playbookId']), 'playbook')
  const stepId = idOf(input['stepId'])
  const steps = Array.isArray(playbook.payload['steps']) ? playbook.payload['steps'] : []
  const step = steps.find(
    (item): item is Record<string, unknown> =>
      !!item && typeof item === 'object' && (item as Record<string, unknown>)['id'] === stepId,
  )
  if (!step) throw new SalesCommandError(404, 'NOT_FOUND')
  const fieldKey = text(step['fieldKey'], 80)
  const subjectType = text(input['subjectType'], 40)
  rejectBilling(subjectType)
  const subjectId = text(input['subjectId'], 120)
  const value = text(input['value'], 2_000)
  const fieldId = `field_${subjectType}_${subjectId}_${fieldKey}`.slice(0, 120)
  const previous = await ctx.writer.get(fieldId)
  const before = previous ? payloadString(previous, 'value') : null
  const field = base('field_value', fieldId, ctx.now, {
    status: 'active',
    subjectType,
    subjectId,
    searchText: `${fieldKey} ${value}`,
    createdAt: previous?.createdAt,
    payload: { fieldKey, value, playbookId: playbook.id, stepId },
  })
  await saveRecord(ctx, field, previous)
  const run = base('playbook_run', newId('run'), ctx.now, {
    status: 'applied',
    ownerId: ctx.actorId,
    subjectType,
    subjectId,
    searchText: fieldKey,
    payload: { playbookId: playbook.id, stepId, fieldKey, before, after: value },
  })
  await ctx.writer.insert(run)
  const auditEventId = await writeAudit(
    ctx,
    'sales_playbook_field_written',
    'field_value',
    fieldId,
    {
      fieldKey,
      before,
      after: value,
      playbookId: playbook.id,
    },
  )
  return body('run_playbook_step', { applied: true, auditEventId, record: field })
}

async function saveScoreRule(
  ctx: CommandCtx,
  input: Record<string, unknown>,
): Promise<CommandBody> {
  deny('sales.manage', ctx)
  const target = text(input['target'], 20)
  if (target !== 'lead' && target !== 'deal') throw new SalesCommandError(400, 'INVALID_BODY')
  const uncertainty = text(input['uncertainty'], 500)
  const id = optionalId(input['id']) ?? newId('rule')
  const previous = await existingOrNull(ctx.writer, optionalId(input['id']))
  const record = base('score_rule', id, ctx.now, {
    status: 'active',
    searchText: text(input['name'], 200),
    createdAt: previous?.createdAt,
    payload: {
      target,
      name: text(input['name'], 200),
      points: minor(input['points']),
      whenField: text(input['whenField'], 80),
      whenEquals: text(input['whenEquals'], 200),
      uncertainty,
    },
  })
  await saveRecord(ctx, record, previous)
  const auditEventId = await writeAudit(ctx, 'sales_score_recorded', 'score_rule', id, { target })
  return body('save_score_rule', { applied: true, auditEventId, record })
}

async function applyScore(ctx: CommandCtx, input: Record<string, unknown>): Promise<CommandBody> {
  deny('sales.manage', ctx)
  confirm(input['confirm'])
  const rule = await required(ctx, idOf(input['ruleId']), 'score_rule')
  const subjectType = text(input['subjectType'], 40)
  rejectBilling(subjectType)
  const subjectId = text(input['subjectId'], 120)
  const periodStart = iso(input['periodStart'])
  const periodEnd = iso(input['periodEnd'])
  const whenField = payloadString(rule, 'whenField') ?? ''
  const fieldId = `field_${subjectType}_${subjectId}_${whenField}`.slice(0, 120)
  const field = await ctx.writer.get(fieldId)
  const observed = field ? payloadString(field, 'value') : null
  const uncertainty = payloadString(rule, 'uncertainty')
  const evidenceMissing = observed === null || !uncertainty
  const matched = observed !== null && observed === payloadString(rule, 'whenEquals')
  const points = evidenceMissing ? null : matched ? payloadNumber(rule, 'points') : 0
  const id = `score_${rule.id}_${subjectType}_${subjectId}_${periodStart}`.slice(0, 120)
  const previous = await ctx.writer.get(id)
  const record = base('score', id, ctx.now, {
    status: evidenceMissing ? 'unavailable' : 'available',
    subjectType,
    subjectId,
    amountMinor: points,
    periodStart,
    periodEnd,
    searchText: `${payloadString(rule, 'name') ?? ''} ${subjectId}`,
    createdAt: previous?.createdAt,
    payload: {
      target: payloadString(rule, 'target'),
      ruleId: rule.id,
      ruleName: payloadString(rule, 'name'),
      points,
      evidence: { field: whenField, observed },
      uncertainty,
      source: 'rule',
      availability: evidenceMissing ? 'unavailable' : 'available',
    },
  })
  await saveRecord(ctx, record, previous)
  const auditEventId = await writeAudit(ctx, 'sales_score_recorded', 'score', id, {
    ruleId: rule.id,
    points,
    availability: evidenceMissing ? 'unavailable' : 'available',
  })
  return body('apply_score', { applied: true, auditEventId, record })
}

async function saveGoal(ctx: CommandCtx, input: Record<string, unknown>): Promise<CommandBody> {
  deny('sales.manage', ctx)
  confirm(input['confirm'])
  const scope = text(input['scope'], 20)
  if (scope !== 'user' && scope !== 'team') throw new SalesCommandError(400, 'INVALID_BODY')
  const metric = text(input['metric'], 40)
  if (!['closed_forecast', 'calls_logged', 'meetings_held'].includes(metric)) {
    throw new SalesCommandError(400, 'INVALID_BODY')
  }
  const periodStart = iso(input['periodStart'])
  const periodEnd = iso(input['periodEnd'])
  const id = optionalId(input['id']) ?? newId('goal')
  const previous = await existingOrNull(ctx.writer, optionalId(input['id']))
  const ownerId = scope === 'user' ? idOf(input['ownerUserId']) : null
  const record = base('goal', id, ctx.now, {
    status: 'active',
    ownerId,
    currency: optionalCurrency(input['currency']),
    amountMinor: optionalMinor(input['targetMinor']),
    periodStart,
    periodEnd,
    searchText: text(input['name'], 200),
    createdAt: previous?.createdAt,
    payload: { scope, name: text(input['name'], 200), metric },
  })
  await saveRecord(ctx, record, previous)
  const auditEventId = await writeAudit(ctx, 'sales_goal_saved', 'goal', id, {
    metric,
    targetMinor: record.amountMinor,
  })
  return body('save_goal', { applied: true, auditEventId, record })
}

async function saveForecastItem(
  ctx: CommandCtx,
  input: Record<string, unknown>,
): Promise<CommandBody> {
  deny('sales.write', ctx)
  const category = text(input['category'], 20)
  if (!FORECAST_CATEGORIES.includes(category as ForecastCategory)) {
    throw new SalesCommandError(400, 'FORECAST_CATEGORY_FORBIDDEN')
  }
  if (input['blended'] !== undefined || input['total'] !== undefined) {
    throw new SalesCommandError(400, 'BLENDED_TOTAL_FORBIDDEN')
  }
  const subjectType = text(input['subjectType'], 40)
  rejectBilling(subjectType)
  const id = optionalId(input['id']) ?? newId('fc')
  const previous = await existingOrNull(ctx.writer, optionalId(input['id']))
  const amountMinor = optionalMinor(input['amountMinor'])
  const currency = optionalCurrency(input['currency'])
  const record = base('forecast_item', id, ctx.now, {
    status: amountMinor === null || currency === null ? 'unknown' : 'known',
    ownerId: ctx.actorId,
    subjectType,
    subjectId: text(input['subjectId'], 120),
    currency,
    amountMinor,
    periodStart: iso(input['periodStart']),
    periodEnd: iso(input['periodEnd']),
    searchText: `${text(input['stage'], 80)} ${category}`,
    createdAt: previous?.createdAt,
    payload: {
      stage: text(input['stage'], 80),
      category,
      coverage: amountMinor === null ? 'amount_unknown' : 'amount_known',
    },
  })
  await saveRecord(ctx, record, previous)
  const auditEventId = await writeAudit(ctx, 'sales_forecast_item_saved', 'forecast_item', id, {
    category,
    amountMinor,
    currency,
  })
  return body('save_forecast_item', { applied: true, auditEventId, record })
}

async function commitForecast(
  ctx: CommandCtx,
  input: Record<string, unknown>,
): Promise<CommandBody> {
  deny('sales.manage', ctx)
  confirm(input['confirm'])
  if (input['category'] !== undefined && input['category'] !== 'commit') {
    throw new SalesCommandError(400, 'FORECAST_CATEGORY_FORBIDDEN')
  }
  const periodStart = iso(input['periodStart'])
  const periodEnd = iso(input['periodEnd'])
  const items = await listAll(ctx.writer, {
    ...emptyQuery('forecast_item'),
    periodStart,
    periodEnd,
  })
  const id = newId('commit')
  const record = base('forecast_commit', id, ctx.now, {
    status: 'committed',
    ownerId: ctx.actorId,
    currency: currency(input['currency']),
    amountMinor: minor(input['amountMinor']),
    periodStart,
    periodEnd,
    searchText: optionalText(input['note'], 500) ?? '',
    payload: {
      note: optionalText(input['note'], 500),
      itemIds: items.map((row) => row.id),
      category: 'commit',
    },
  })
  await ctx.writer.insert(record)
  const auditEventId = await writeAudit(ctx, 'sales_forecast_committed', 'forecast_commit', id, {
    amountMinor: record.amountMinor,
    currency: record.currency,
    periodStart,
    periodEnd,
  })
  return body('commit_forecast', { applied: true, auditEventId, record })
}

async function required(ctx: CommandCtx, id: string, kind: SalesKind): Promise<SalesRecord> {
  const record = await ctx.writer.get(id)
  if (!record || record.kind !== kind) throw new SalesCommandError(404, 'NOT_FOUND')
  return record
}

export async function applyProviderEvent(
  ctx: CommandCtx,
  input: Record<string, unknown>,
): Promise<{ status: 200; body: CommandBody }> {
  const type = text(input['type'], 40)
  if (type === 'call') {
    const result = await logCall(ctx, input, 'webhook')
    return { status: 200, body: result }
  }
  if (type === 'delivery_accepted') {
    const record = await ctx.writer.get(idOf(input['recordId']))
    const acceptanceId = text(input['acceptanceId'], 200)
    if (!record || (record.kind !== 'chat_message' && record.kind !== 'message')) {
      throw new SalesCommandError(404, 'NOT_FOUND')
    }
    const next = {
      ...record,
      status: record.kind === 'message' ? 'sent' : 'accepted',
      updatedAt: ctx.now,
      payload: { ...record.payload, delivery: 'accepted', acceptanceId, acceptedAt: ctx.now },
    }
    await ctx.writer.replace(next)
    const auditEventId = await writeAudit(ctx, 'sales_provider_event', record.kind, record.id, {
      acceptanceId,
      type,
    })
    return {
      status: 200,
      body: body('delivery_accepted', {
        sent: record.kind === 'message',
        applied: true,
        auditEventId,
        record: next,
      }),
    }
  }
  if (type === 'reply') {
    const subjectType = text(input['subjectType'], 40)
    const subjectId = text(input['subjectId'], 120)
    const sequences = await listAll(ctx.writer, { ...emptyQuery('sequence'), status: 'active' })
    const flagged = new Set(
      sequences.filter((row) => row.payload['unenrollOnReply'] === true).map((row) => row.id),
    )
    const enrollments = await listAll(ctx.writer, {
      ...emptyQuery('enrollment'),
      status: 'active',
      subjectType,
      subjectId,
    })
    let auditEventId: string | null = null
    for (const enrollment of enrollments) {
      if (!flagged.has(payloadString(enrollment, 'sequenceId') ?? '')) continue
      await ctx.writer.replace({
        ...enrollment,
        status: 'unenrolled',
        updatedAt: ctx.now,
        payload: { ...enrollment.payload, unenrollReason: 'reply' },
      })
      auditEventId = await writeAudit(
        ctx,
        'sales_sequence_unenrolled',
        'enrollment',
        enrollment.id,
        {
          reason: 'reply',
        },
      )
    }
    return { status: 200, body: body('reply', { applied: true, auditEventId, code: 'reply' }) }
  }
  throw new SalesCommandError(400, 'INVALID_ACTION')
}

export const SALES_SECTIONS = [
  'communications',
  'chat',
  'calls',
  'sequences',
  'meetings',
  'playbooks',
  'scoring',
  'goals',
  'forecast',
] as const
