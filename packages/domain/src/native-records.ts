import type { AuditAction } from './audit'
import { isCrmEmail, isCrmPhone } from './crm'

/**
 * Native contacts, companies and deals. Deal `amountMinor` is a commercial amount on the
 * record. It is not expected, committed, verified, refunded or subscription revenue.
 */

export const NATIVE_OBJECTS = ['contact', 'company', 'deal', 'pipeline', 'property'] as const
export type NativeObject = (typeof NATIVE_OBJECTS)[number]

export const NATIVE_RELATED = ['contact', 'company', 'deal'] as const
export type NativeRelated = (typeof NATIVE_RELATED)[number]

export const NATIVE_PROPERTY_TYPES = [
  'string',
  'textarea',
  'number',
  'boolean',
  'date',
  'datetime',
  'enum',
  'multi_enum',
  'money',
  'user',
  'email',
  'phone',
  'url',
] as const

/** Types that choose from the definition's options. */
const OPTION_TYPES = new Set<string>(['enum', 'multi_enum'])
export type NativePropertyType = (typeof NATIVE_PROPERTY_TYPES)[number]

export const NATIVE_ASSOCIATION_TYPES = ['contact_company', 'contact_deal', 'company_deal'] as const
export type NativeAssociationType = (typeof NATIVE_ASSOCIATION_TYPES)[number]

export const NATIVE_ORIGINS = ['user', 'workflow', 'integration', 'system', 'AI'] as const
export type NativeOrigin = (typeof NATIVE_ORIGINS)[number]

export const NATIVE_LAYOUTS = ['list', 'board', 'table'] as const
export type NativeLayout = (typeof NATIVE_LAYOUTS)[number]

const ID = /^[A-Za-z0-9_-]{1,80}$/
const CURRENCY = /^[A-Z]{3}$/
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const PHONE = /^[0-9+(). -]{6,40}$/
const DOMAIN =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i
const TAG = /^[\p{L}\p{N} _.-]{1,40}$/u
const KEY = /^[a-z][a-z0-9_]{0,40}$/
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/
const MAX_MINOR = 9_000_000_000_000_000

export class NativeRecordFailure extends Error {
  constructor(
    readonly kind: 'validation' | 'not_found' | 'conflict' | 'unconfirmed' | 'limit',
    readonly code: string,
    readonly fields: Record<string, string> = {},
  ) {
    super(code)
  }
}

export type NativeContact = {
  id: string
  version: number
  displayName: string
  email: string | null
  phone: string | null
  ownerId: string | null
  companyId: string | null
  tags: string[]
  archived: boolean
  deletedAt: string | null
  mergedIntoId: string | null
  createdAt: string
  updatedAt: string
}

export type NativeCompany = {
  id: string
  version: number
  name: string
  domain: string | null
  ownerId: string | null
  tags: string[]
  archived: boolean
  deletedAt: string | null
  mergedIntoId: string | null
  createdAt: string
  updatedAt: string
}

export type NativeDeal = {
  id: string
  version: number
  name: string
  amountMinor: number | null
  currency: string | null
  ownerId: string | null
  pipelineId: string
  stageId: string
  companyId: string | null
  contactId: string | null
  closeDate: string | null
  /** Why the deal was lost; kept only while it sits on a lost stage. */
  lostReason?: string | null
  /** When the deal entered its current stage. */
  stageChangedAt?: string | null
  /** Where the deal came from (сайт, Авито, рекомендация); null = unknown. */
  source?: string | null
  /** Products or services in the deal. While there are any, the amount is their total. */
  lineItems?: NativeLineItem[]
  amountSource?: 'manual' | 'line_items'
  tags: string[]
  archived: boolean
  deletedAt: string | null
  mergedIntoId: string | null
  createdAt: string
  updatedAt: string
}

export type NativeLineItem = {
  id: string
  /** A catalog product the line came from, if any; the name and price stay as they were sold. */
  productId: string | null
  name: string
  quantity: number
  unitPriceMinor: number
  /** Whole percent off this line, 0–100. */
  discountPercent: number
}

const LINE_ITEMS_LIMIT = 100

/** The line's total in minor units, rounded half up after the discount. */
export function nativeLineTotal(
  line: Pick<NativeLineItem, 'quantity' | 'unitPriceMinor' | 'discountPercent'>,
) {
  return Math.round((line.quantity * line.unitPriceMinor * (100 - line.discountPercent)) / 100)
}

function lineItemsOf(
  value: unknown,
  existing: readonly NativeLineItem[],
  ctx: NativeCommandContext,
  fields: Record<string, string>,
): NativeLineItem[] | undefined {
  if (value === undefined) return undefined
  if (value === null) return []
  if (!Array.isArray(value) || value.length > LINE_ITEMS_LIMIT) {
    fields.lineItems = 'INVALID'
    return undefined
  }
  const items: NativeLineItem[] = []
  value.forEach((raw, index) => {
    const item =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : null
    const name = typeof item?.name === 'string' ? item.name.trim() : ''
    const quantity = item?.quantity
    const price = item?.unitPriceMinor
    const discount = item?.discountPercent ?? 0
    const productId =
      typeof item?.productId === 'string' && ID.test(item.productId) ? item.productId : null
    if (!item || !name || name.length > 200)
      fields[`lineItems.${index}.name`] = name ? 'TOO_LONG' : 'REQUIRED'
    if (!Number.isInteger(quantity) || Number(quantity) < 1 || Number(quantity) > 1_000_000)
      fields[`lineItems.${index}.quantity`] = 'INVALID'
    if (!Number.isInteger(price) || Number(price) < 0 || Number(price) > MAX_MINOR)
      fields[`lineItems.${index}.unitPriceMinor`] = 'INVALID_AMOUNT'
    if (!Number.isInteger(discount) || Number(discount) < 0 || Number(discount) > 100)
      fields[`lineItems.${index}.discountPercent`] = 'INVALID'
    const kept =
      typeof item?.id === 'string' ? existing.find((line) => line.id === item.id) : undefined
    items.push({
      id: kept?.id ?? allocate(ctx, 'li'),
      productId,
      name,
      quantity: Number(quantity),
      unitPriceMinor: Number(price),
      discountPercent: Number(discount),
    })
  })
  const total = items.reduce((sum, line) => sum + nativeLineTotal(line), 0)
  if (!Object.keys(fields).some((key) => key.startsWith('lineItems')) && total > MAX_MINOR)
    fields.lineItems = 'TOTAL_TOO_LARGE'
  return items
}

export type NativePipeline = {
  id: string
  version: number
  name: string
  archived: boolean
  deletedAt: string | null
  createdAt: string
  updatedAt: string
}

export type NativeStage = {
  id: string
  pipelineId: string
  version: number
  name: string
  position: number
  /** Where a deal lands: still in work, won or lost. Absent on older rows means open. */
  kind?: NativeStageKind
  /** Deal fields that must be filled before a deal can be on this stage. */
  requiredFields?: string[]
  createdAt: string
  updatedAt: string
}

export const NATIVE_STAGE_KINDS = ['open', 'won', 'lost'] as const
export type NativeStageKind = (typeof NATIVE_STAGE_KINDS)[number]

/** Built-in deal fields a stage can require; anything else must be a deal property key. */
export const STAGE_REQUIRED_BUILTINS = [
  'amount',
  'closeDate',
  'contactId',
  'companyId',
  'ownerId',
  'lostReason',
] as const

function requiredFieldsOf(value: unknown, fields: Record<string, string>): string[] | undefined {
  if (value === undefined) return undefined
  if (value === null) return []
  if (!Array.isArray(value) || value.length > 20) {
    fields.requiredFields = 'INVALID'
    return undefined
  }
  const keys = [...new Set(value.map((item) => (typeof item === 'string' ? item.trim() : '')))]
  if (
    keys.some(
      (key) => !(STAGE_REQUIRED_BUILTINS as readonly string[]).includes(key) && !KEY.test(key),
    )
  ) {
    fields.requiredFields = 'INVALID'
    return undefined
  }
  return keys
}

/** Fields the deal's stage requires that the deal leaves empty, as field errors. */
function missingForStage(
  state: NativeRecordsState,
  deal: Pick<
    NativeDeal,
    'stageId' | 'amountMinor' | 'closeDate' | 'contactId' | 'companyId' | 'ownerId' | 'lostReason'
  >,
  values: readonly Pick<
    NativePropertyValue,
    'key' | 'valueText' | 'valueNumber' | 'valueBoolean' | 'amountMinor'
  >[],
  fields: Record<string, string>,
) {
  const stage = state.stages.find((row) => row.id === deal.stageId)
  for (const key of stage?.requiredFields ?? []) {
    let filled: boolean
    if (key === 'amount') filled = deal.amountMinor !== null && deal.amountMinor !== undefined
    else if (key === 'closeDate') filled = Boolean(deal.closeDate)
    else if (key === 'contactId') filled = Boolean(deal.contactId)
    else if (key === 'companyId') filled = Boolean(deal.companyId)
    else if (key === 'ownerId') filled = Boolean(deal.ownerId)
    else if (key === 'lostReason') filled = stage?.kind !== 'lost' || Boolean(deal.lostReason)
    else {
      const definition = state.properties.find(
        (row) => row.key === key && row.appliesTo === 'deal' && !row.archived,
      )
      if (!definition) continue
      filled = values.some(
        (value) =>
          value.key === key &&
          (value.valueText !== null ||
            value.valueNumber !== null ||
            value.valueBoolean !== null ||
            value.amountMinor !== null),
      )
    }
    if (!filled && !fields[key]) fields[key] = 'REQUIRED_FOR_STAGE'
  }
}

function stageKindOf(value: unknown, fields: Record<string, string>): NativeStageKind | undefined {
  if (value === undefined || value === null) return undefined
  if ((NATIVE_STAGE_KINDS as readonly string[]).includes(String(value)))
    return value as NativeStageKind
  fields.kind = 'INVALID'
  return undefined
}

export type NativePropertyDefinition = {
  id: string
  version: number
  key: string
  label: string
  type: NativePropertyType
  appliesTo: NativeRelated
  required: boolean
  options: string[]
  archived: boolean
  createdAt: string
  updatedAt: string
}

export type NativePropertyValue = {
  definitionId: string
  recordObject: NativeRelated
  recordId: string
  key: string
  type: NativePropertyType
  valueText: string | null
  valueNumber: number | null
  valueBoolean: boolean | null
  amountMinor: number | null
  currency: string | null
}

export type NativeAssociation = {
  id: string
  type: NativeAssociationType
  fromObject: NativeRelated
  fromId: string
  toObject: NativeRelated
  toId: string
  createdAt: string
}

export type NativeSavedView = {
  id: string
  version: number
  object: NativeObject
  name: string
  ownerId: string
  visibility: 'personal' | 'shared'
  filters: NativeViewFilters
  sort: string
  layout: NativeLayout
  columns: string[]
  createdAt: string
  updatedAt: string
}

export type NativeViewFilters = {
  q: string
  ownerId: string | null
  pipelineId: string | null
  stageId: string | null
  companyId: string | null
  contactId: string | null
  tag: string | null
  archived: boolean | null
}

export type NativeMerge = {
  id: string
  object: NativeRelated
  targetId: string
  sourceId: string
  match: string
  actorId: string
  at: string
}

export type NativeAuditEvent = {
  id: string
  actorId: string
  at: string
  action: 'create' | 'update' | 'delete' | 'restore' | 'merge' | 'stage'
  object: string
  objectId: string
  before: unknown
  after: unknown
  origin: NativeOrigin
  correlationId: string | null
}

export type NativeIdempotency = {
  key: string
  route: string
  bodyHash: string
  status: number
  body: unknown
}

export type NativeRecordsState = {
  contacts: NativeContact[]
  companies: NativeCompany[]
  deals: NativeDeal[]
  pipelines: NativePipeline[]
  stages: NativeStage[]
  properties: NativePropertyDefinition[]
  values: NativePropertyValue[]
  associations: NativeAssociation[]
  views: NativeSavedView[]
  merges: NativeMerge[]
  audit: NativeAuditEvent[]
  idempotency: NativeIdempotency[]
}

export type NativeListQuery = {
  limit: number
  cursor: string | null
  sort: string | null
  q: string
  ownerId: string | null
  pipelineId: string | null
  stageId: string | null
  companyId: string | null
  contactId: string | null
  tag: string | null
  /** Deals only: exact source, case-insensitive. */
  source?: string | null
  archived: boolean | null
  deleted: boolean
  viewId: string | null
}

export type NativeCommandContext = {
  now: string
  actorId: string
  origin: NativeOrigin
  confirmed: boolean
  correlationId: string | null
  idempotencyKey: string | null
  route: string
  bodyHash: string
  activeMemberIds: readonly string[]
  allocateId: (prefix: string) => string
  /**
   * The plan's record limits (AERA 2.0 list only). A change may not push contacts + companies or
   * open deals over them; records already over a limit stay readable and editable.
   */
  limits?: NativeRecordLimits | null
}

export type NativeRecordLimits = {
  contacts: number
  openDeals: number
  /** Live pipelines, or null/absent without a limit. */
  pipelines?: number | null
}

/** Live contacts + companies and open (not won, not lost) deals. */
export function nativeRecordCounts(state: NativeRecordsState): {
  contacts: number
  openDeals: number
  pipelines: number
} {
  const live = (row: { archived: boolean; deletedAt: string | null }) =>
    !row.archived && row.deletedAt === null
  const closed = new Set(
    state.stages.filter((stage) => stage.kind === 'won' || stage.kind === 'lost').map((s) => s.id),
  )
  return {
    contacts: state.contacts.filter(live).length + state.companies.filter(live).length,
    openDeals: state.deals.filter((deal) => live(deal) && !closed.has(deal.stageId)).length,
    pipelines: state.pipelines.filter(live).length,
  }
}

function checkLimits(
  before: NativeRecordsState,
  after: NativeRecordsState,
  limits: NativeRecordLimits | null | undefined,
) {
  if (!limits) return
  const was = nativeRecordCounts(before)
  const now = nativeRecordCounts(after)
  if (now.contacts > limits.contacts && now.contacts > was.contacts)
    fail('limit', 'PLAN_LIMIT_CONTACTS', { limit: String(limits.contacts) })
  if (now.openDeals > limits.openDeals && now.openDeals > was.openDeals)
    fail('limit', 'PLAN_LIMIT_OPEN_DEALS', { limit: String(limits.openDeals) })
  // Over a limit, existing records stay readable and editable; only growth is refused.
  if (
    typeof limits.pipelines === 'number' &&
    now.pipelines > limits.pipelines &&
    now.pipelines > was.pipelines
  )
    fail('limit', 'PLAN_LIMIT_PIPELINES', { limit: String(limits.pipelines) })
}

export type NativeRecordsResult =
  | {
      kind: 'list'
      status: number
      body: {
        object: string
        items: unknown[]
        page: { limit: number; nextCursor: string | null }
        /** Deals only: every matching deal, not just this page, so board columns show true totals. */
        totals?: NativeDealTotals
      }
    }
  | { kind: 'entity'; status: number; body: unknown }
  | { kind: 'none'; status: 204; body: null }
  | { kind: 'replay'; status: number; body: unknown }

export type NativeStageTotal = {
  stageId: string
  count: number
  /** Sum per currency; deals without an amount count but add nothing. */
  amounts: Array<{ currency: string; amountMinor: number }>
}

export type NativeDealTotals = { count: number; stages: NativeStageTotal[] }

export function emptyNativeRecordsState(): NativeRecordsState {
  return {
    contacts: [],
    companies: [],
    deals: [],
    pipelines: [],
    stages: [],
    properties: [],
    values: [],
    associations: [],
    views: [],
    merges: [],
    audit: [],
    idempotency: [],
  }
}

export function nativeAuditAction(action: NativeAuditEvent['action']): AuditAction {
  if (action === 'create') return 'native_record_created'
  if (action === 'delete') return 'native_record_deleted'
  if (action === 'restore') return 'native_record_restored'
  if (action === 'merge') return 'native_record_merged'
  return 'native_record_updated'
}

function fail(
  kind: NativeRecordFailure['kind'],
  code: string,
  fields: Record<string, string> = {},
): never {
  throw new NativeRecordFailure(kind, code, fields)
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export function reduceNativeRecords(
  input: NativeRecordsState,
  command: NativeCommand,
  ctx: NativeCommandContext,
): { state: NativeRecordsState; result: NativeRecordsResult } {
  const replay = takeReplay(input, ctx)
  if (replay) return { state: input, result: replay }
  const state = clone(input)
  const result = dispatch(state, command, ctx)
  checkLimits(input, state, ctx.limits)
  // A dry run reports what would happen; the state it worked on is thrown away.
  if (command.type === 'import' && command.dryRun) return { state: input, result }
  remember(state, ctx, result)
  return { state, result }
}

export type NativeCommand =
  | { type: 'list'; object: NativeObject; query: NativeListQuery }
  | { type: 'get'; object: NativeObject; id: string }
  | { type: 'create'; object: NativeObject; body: Record<string, unknown> }
  | { type: 'update'; object: NativeObject; id: string; body: Record<string, unknown> }
  | { type: 'delete'; object: NativeObject; id: string }
  | { type: 'restore'; object: NativeObject; id: string }
  | {
      type: 'stage'
      pipelineId: string
      op: 'create' | 'update' | 'delete'
      id?: string
      body?: Record<string, unknown>
    }
  | {
      type: 'associate'
      op: 'create' | 'delete' | 'list'
      id?: string
      body?: Record<string, unknown>
      query?: NativeListQuery
    }
  | { type: 'duplicates'; object: NativeRelated }
  | { type: 'merge'; object: NativeRelated; targetId: string; body: Record<string, unknown> }
  | {
      type: 'views'
      op: 'list' | 'get' | 'create' | 'update' | 'delete'
      id?: string
      object?: NativeObject | null
      body?: Record<string, unknown>
    }
  | { type: 'audit'; object: NativeObject; id: string; query: NativeListQuery }
  | { type: 'bulk'; object: NativeRelated; body: Record<string, unknown> }
  | { type: 'export'; object: NativeRelated }
  | { type: 'funnel'; query: NativeFunnelQuery }
  | {
      type: 'import'
      object: NativeRelated
      /** Spreadsheet rows already mapped to NATIVE_IMPORT_FIELDS (or `prop:<key>`); raw text. */
      rows: Array<Record<string, string>>
      dryRun: boolean
    }

function dispatch(
  state: NativeRecordsState,
  command: NativeCommand,
  ctx: NativeCommandContext,
): NativeRecordsResult {
  if (
    command.type !== 'list' &&
    command.type !== 'get' &&
    command.type !== 'audit' &&
    command.type !== 'duplicates' &&
    command.type !== 'export' &&
    command.type !== 'funnel' &&
    !(command.type === 'import' && command.dryRun) &&
    !(command.type === 'views' && (command.op === 'list' || command.op === 'get')) &&
    !(command.type === 'associate' && command.op === 'list')
  ) {
    assertOrigin(ctx)
  }
  if (command.type === 'list') return listObjects(state, command.object, command.query, ctx)
  if (command.type === 'get')
    return { kind: 'entity', status: 200, body: detail(state, command.object, command.id) }
  if (command.type === 'create') return createObject(state, command.object, command.body, ctx)
  if (command.type === 'update')
    return updateObject(state, command.object, command.id, command.body, ctx)
  if (command.type === 'delete') return deleteObject(state, command.object, command.id, ctx)
  if (command.type === 'restore') return restoreObject(state, command.object, command.id, ctx)
  if (command.type === 'stage') return stageCommand(state, command, ctx)
  if (command.type === 'associate') return associationCommand(state, command, ctx)
  if (command.type === 'duplicates')
    return {
      kind: 'entity',
      status: 200,
      body: { object: command.object, groups: duplicateGroups(state, command.object) },
    }
  if (command.type === 'merge')
    return mergeObjects(state, command.object, command.targetId, command.body, ctx)
  if (command.type === 'views') return viewCommand(state, command, ctx)
  if (command.type === 'bulk') return bulkCommand(state, command.object, command.body, ctx)
  if (command.type === 'export')
    return { kind: 'entity', status: 200, body: nativeExportTable(state, command.object) }
  if (command.type === 'import') return importCommand(state, command, ctx)
  if (command.type === 'funnel')
    return { kind: 'entity', status: 200, body: nativeFunnel(state, command.query) }
  return listAudit(state, command.object, command.id, command.query)
}

function assertOrigin(ctx: NativeCommandContext) {
  if (ctx.origin === 'AI' && ctx.confirmed !== true) fail('unconfirmed', 'AI_CONFIRMATION_REQUIRED')
}

function takeReplay(
  state: NativeRecordsState,
  ctx: NativeCommandContext,
): NativeRecordsResult | null {
  if (!ctx.idempotencyKey) return null
  const existing = state.idempotency.find(
    (row) => row.key === ctx.idempotencyKey && row.route === ctx.route,
  )
  if (!existing) return null
  if (existing.bodyHash !== ctx.bodyHash) fail('conflict', 'IDEMPOTENCY_CONFLICT')
  return { kind: 'replay', status: existing.status, body: clone(existing.body) }
}

function remember(
  state: NativeRecordsState,
  ctx: NativeCommandContext,
  result: NativeRecordsResult,
) {
  if (!ctx.idempotencyKey || result.kind === 'replay') return
  state.idempotency.push({
    key: ctx.idempotencyKey,
    route: ctx.route,
    bodyHash: ctx.bodyHash,
    status: result.status,
    body: result.kind === 'none' ? null : clone(result.body),
  })
}

function allocate(ctx: NativeCommandContext, prefix: string) {
  return ctx.allocateId(prefix)
}

function stamp(ctx: NativeCommandContext) {
  if (!STAMP.test(ctx.now)) fail('validation', 'VALIDATION_FAILED')
  return ctx.now
}

function audit(
  state: NativeRecordsState,
  ctx: NativeCommandContext,
  action: NativeAuditEvent['action'],
  object: string,
  objectId: string,
  before: unknown,
  after: unknown,
) {
  state.audit.push({
    id: allocate(ctx, 'aud'),
    actorId: ctx.actorId,
    at: stamp(ctx),
    action,
    object,
    objectId,
    before,
    after,
    origin: ctx.origin,
    correlationId: ctx.correlationId,
  })
}

function member(ctx: NativeCommandContext, ownerId: string | null, fields: Record<string, string>) {
  if (!ownerId) return
  if (!ctx.activeMemberIds.includes(ownerId)) fields.ownerId = 'INVALID_ID'
}

function text(value: unknown, max: number) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return ''
  if (trimmed.length > max) return null
  return trimmed
}

function nameOf(body: Record<string, unknown>, key: string, fields: Record<string, string>) {
  const value = text(body[key], 200)
  if (value === undefined || value === '') fields[key] = 'REQUIRED'
  else if (value === null) fields[key] = 'TOO_LONG'
  return typeof value === 'string' ? value : ''
}

function optionalId(body: Record<string, unknown>, key: string, fields: Record<string, string>) {
  if (body[key] === undefined || body[key] === null || body[key] === '') return null
  if (typeof body[key] !== 'string' || !ID.test(body[key])) {
    fields[key] = 'INVALID_ID'
    return null
  }
  return body[key]
}

function tagsOf(body: Record<string, unknown>, fields: Record<string, string>) {
  if (body.tags === undefined) return []
  if (
    !Array.isArray(body.tags) ||
    body.tags.length > 20 ||
    body.tags.some((tag) => typeof tag !== 'string' || !TAG.test(tag))
  ) {
    fields.tags = 'INVALID'
    return []
  }
  return body.tags as string[]
}

function moneyOf(body: Record<string, unknown>, fields: Record<string, string>) {
  const minor = body.amountMinor
  const currency = body.currency
  if (
    (minor === undefined || minor === null) &&
    (currency === undefined || currency === null || currency === '')
  ) {
    return { amountMinor: null as number | null, currency: null as string | null }
  }
  if (!Number.isInteger(minor) || Number(minor) < 0 || Number(minor) > MAX_MINOR)
    fields.amountMinor = 'INVALID_AMOUNT'
  const code = typeof currency === 'string' ? currency.trim().toUpperCase() : ''
  if (!CURRENCY.test(code)) fields.currency = 'INVALID_CURRENCY'
  return {
    amountMinor: fields.amountMinor ? null : Number(minor),
    currency: fields.currency ? null : code,
  }
}

function currencyOf(value: unknown, fields: Record<string, string>) {
  const code = typeof value === 'string' ? value.trim().toUpperCase() : ''
  if (!CURRENCY.test(code)) fields.currency = 'INVALID_CURRENCY'
  return fields.currency ? null : code
}

/** A deal with lines: the amount is their total, in the currency sent or the deal's own. */
function lineMoney(
  body: Record<string, unknown>,
  current: string | null,
  lines: readonly NativeLineItem[],
  fields: Record<string, string>,
) {
  if (body.amountMinor !== undefined && body.amountMinor !== null)
    fields.amountMinor = 'FROM_LINE_ITEMS'
  const currency = currencyOf(body.currency ?? current ?? 'RUB', fields)
  return { amountMinor: lines.reduce((sum, line) => sum + nativeLineTotal(line), 0), currency }
}

function dateOf(value: unknown, fields: Record<string, string>, key: string) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || !validDate(value)) {
    fields[key] = 'INVALID_DATE'
    return null
  }
  return value
}

function validDate(value: string) {
  const match = DATE.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(Date.UTC(year, month - 1, day))
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  )
}

function throwFields(fields: Record<string, string>): void {
  if (Object.keys(fields).length > 0) fail('validation', 'VALIDATION_FAILED', fields)
}

function alive<T extends { deletedAt: string | null }>(rows: T[], deleted: boolean) {
  return rows.filter((row) => (deleted ? row.deletedAt !== null : row.deletedAt === null))
}

function requireRow<T extends { id: string }>(rows: T[], id: string): T {
  const row = rows.find((item) => item.id === id)
  if (!row) fail('not_found', 'RECORD_NOT_FOUND')
  return row
}

function sortsFor(object: NativeObject) {
  if (object === 'contact') return ['displayName', '-displayName', 'updatedAt', '-updatedAt']
  if (object === 'deal')
    return [
      'name',
      '-name',
      'amountMinor',
      '-amountMinor',
      'closeDate',
      '-closeDate',
      'updatedAt',
      '-updatedAt',
    ]
  if (object === 'property') return ['label', '-label', 'key', '-key', 'updatedAt', '-updatedAt']
  return ['name', '-name', 'updatedAt', '-updatedAt']
}

function applyView(
  state: NativeRecordsState,
  object: NativeObject,
  query: NativeListQuery,
  actorId: string,
): NativeListQuery {
  if (!query.viewId) return query
  const view = state.views.find((item) => item.id === query.viewId && item.object === object)
  if (!view || (view.visibility === 'personal' && view.ownerId !== actorId))
    fail('not_found', 'RECORD_NOT_FOUND')
  return {
    ...query,
    q: view.filters.q,
    ownerId: view.filters.ownerId,
    pipelineId: view.filters.pipelineId,
    stageId: view.filters.stageId,
    companyId: view.filters.companyId,
    contactId: view.filters.contactId,
    tag: view.filters.tag,
    archived: view.filters.archived,
    sort: view.sort,
  }
}

function listObjects(
  state: NativeRecordsState,
  object: NativeObject,
  query: NativeListQuery,
  ctx: NativeCommandContext,
): NativeRecordsResult {
  const effective = applyView(state, object, query, ctx.actorId)
  const sort = sortsFor(object).includes(effective.sort ?? '') ? effective.sort! : '-updatedAt'
  const rows = filterRows(state, object, effective)
  const paged = paginate(rows, sort, object, effective.cursor, effective.limit)
  return {
    kind: 'list',
    status: 200,
    body: {
      object,
      items: paged.items.map((row) => summary(state, object, row)),
      page: { limit: effective.limit, nextCursor: paged.nextCursor },
      ...(object === 'deal' ? { totals: dealTotals(rows as NativeDeal[]) } : {}),
    },
  }
}

function dealTotals(rows: readonly NativeDeal[]): NativeDealTotals {
  const byStage = new Map<string, { count: number; amounts: Map<string, number> }>()
  for (const row of rows) {
    const entry = byStage.get(row.stageId) ?? { count: 0, amounts: new Map<string, number>() }
    entry.count += 1
    if (row.amountMinor !== null && row.currency)
      entry.amounts.set(row.currency, (entry.amounts.get(row.currency) ?? 0) + row.amountMinor)
    byStage.set(row.stageId, entry)
  }
  return {
    count: rows.length,
    stages: [...byStage].map(([stageId, entry]) => ({
      stageId,
      count: entry.count,
      amounts: [...entry.amounts]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([currency, amountMinor]) => ({ currency, amountMinor })),
    })),
  }
}

function filterRows(
  state: NativeRecordsState,
  object: NativeObject,
  query: NativeListQuery,
): Array<{ id: string; updatedAt: string }> {
  const q = query.q.trim().toLowerCase()
  // Custom field values are searched too (amoCRM finds a company by its ИНН); built only for a query.
  const fieldText = q ? valueTextIndex(state) : null
  const match = (parts: Array<string | null | undefined>, tags: string[], id?: string) => {
    if (!q) return true
    const extra = id ? (fieldText?.get(id) ?? '') : ''
    return [...parts, ...tags, extra].join(' ').toLowerCase().includes(q)
  }
  const owned = (ownerId: string | null) => !query.ownerId || ownerId === query.ownerId
  const tagged = (tags: string[]) => !query.tag || tags.includes(query.tag)
  const archived = (value: boolean) => query.archived === null || value === query.archived
  if (object === 'contact') {
    return alive(state.contacts, query.deleted).filter(
      (row) =>
        owned(row.ownerId) &&
        tagged(row.tags) &&
        archived(row.archived) &&
        (!query.companyId || row.companyId === query.companyId) &&
        match([row.displayName, row.email, row.phone], row.tags, row.id),
    )
  }
  if (object === 'company') {
    return alive(state.companies, query.deleted).filter(
      (row) =>
        owned(row.ownerId) &&
        tagged(row.tags) &&
        archived(row.archived) &&
        match([row.name, row.domain], row.tags, row.id),
    )
  }
  if (object === 'deal') {
    return alive(state.deals, query.deleted).filter(
      (row) =>
        owned(row.ownerId) &&
        tagged(row.tags) &&
        archived(row.archived) &&
        (!query.pipelineId || row.pipelineId === query.pipelineId) &&
        (!query.stageId || row.stageId === query.stageId) &&
        (!query.companyId || row.companyId === query.companyId) &&
        (!query.contactId || row.contactId === query.contactId) &&
        (!query.source || (row.source ?? '').toLowerCase() === query.source.toLowerCase()) &&
        match([row.name, row.source], row.tags, row.id),
    )
  }
  if (object === 'pipeline')
    return alive(state.pipelines, query.deleted).filter(
      (row) => archived(row.archived) && match([row.name], []),
    )
  return state.properties.filter((row) => archived(row.archived) && match([row.label, row.key], []))
}

function sortValue(_object: NativeObject, row: { id: string }, sort: string) {
  const key = sort.replace(/^-/, '')
  const record = row as Record<string, unknown>
  if (key === 'amountMinor')
    return record.amountMinor === null || record.amountMinor === undefined
      ? ''
      : String(record.amountMinor).padStart(16, '0')
  const value = record[key]
  return value === null || value === undefined ? '' : String(value)
}

function paginate(
  rows: Array<{ id: string; updatedAt: string }>,
  sort: string,
  object: NativeObject,
  cursor: string | null,
  limit: number,
) {
  const desc = sort.startsWith('-')
  // Dates and padded amounts sort as plain strings; only names need the locale (and it is slow).
  const plain = /^-?(updatedAt|createdAt|amountMinor|closeDate)$/.test(sort)
  const compare = (a: string, b: string) =>
    plain ? (a < b ? -1 : a > b ? 1 : 0) : a.localeCompare(b)
  const keyed = rows.map((row) => ({ row, key: sortValue(object, row, sort) }))
  const sorted = keyed
    .sort((left, right) => {
      const compared = compare(left.key, right.key)
      if (compared !== 0) return desc ? -compared : compared
      return desc
        ? right.row.id.localeCompare(left.row.id)
        : left.row.id.localeCompare(right.row.id)
    })
    .map((item) => item.row)
  let start = 0
  if (cursor) {
    const parsed = decodeCursor(cursor)
    if (!parsed || parsed.sort !== sort)
      fail('validation', 'VALIDATION_FAILED', { cursor: 'INVALID' })
    const index = sorted.findIndex((row) => row.id === parsed.id)
    if (index < 0) fail('validation', 'VALIDATION_FAILED', { cursor: 'INVALID' })
    start = index + 1
  }
  const items = sorted.slice(start, start + limit)
  const last = items[items.length - 1]
  const nextCursor = start + limit < sorted.length && last ? encodeCursor(sort, last.id) : null
  return { items, nextCursor }
}

function encodeCursor(sort: string, id: string) {
  return `${sort}~${id}`
}

function decodeCursor(cursor: string): { sort: string; id: string } | null {
  const index = cursor.indexOf('~')
  if (index <= 0) return null
  const sort = cursor.slice(0, index)
  const id = cursor.slice(index + 1)
  if (!ID.test(id)) return null
  return { sort, id }
}

function summary(state: NativeRecordsState, object: NativeObject, row: { id: string }) {
  if (object === 'contact') return contactSummary(requireRow(state.contacts, row.id))
  if (object === 'company') return companySummary(requireRow(state.companies, row.id))
  if (object === 'deal') return dealListItem(state, requireRow(state.deals, row.id))
  if (object === 'pipeline') return pipelineSummary(state, requireRow(state.pipelines, row.id))
  return propertySummary(requireRow(state.properties, row.id))
}

function contactSummary(row: NativeContact) {
  return {
    object: 'contact' as const,
    id: row.id,
    version: row.version,
    displayName: row.displayName,
    email: row.email,
    phone: row.phone,
    ownerId: row.ownerId,
    companyId: row.companyId,
    tags: row.tags,
    archived: row.archived,
    deletedAt: row.deletedAt,
    mergedIntoId: row.mergedIntoId,
    updatedAt: row.updatedAt,
  }
}

function companySummary(row: NativeCompany) {
  return {
    object: 'company' as const,
    id: row.id,
    version: row.version,
    name: row.name,
    domain: row.domain,
    ownerId: row.ownerId,
    tags: row.tags,
    archived: row.archived,
    deletedAt: row.deletedAt,
    mergedIntoId: row.mergedIntoId,
    updatedAt: row.updatedAt,
  }
}

/** A list row: the summary plus linked names, so a board card needs no extra lookups. */
function dealListItem(state: NativeRecordsState, row: NativeDeal) {
  const company = row.companyId
    ? state.companies.find((item) => item.id === row.companyId && !item.deletedAt)
    : undefined
  const contact = row.contactId
    ? state.contacts.find((item) => item.id === row.contactId && !item.deletedAt)
    : undefined
  return {
    ...dealSummary(row),
    companyName: company?.name ?? null,
    contactName: contact?.displayName ?? null,
  }
}

function dealSummary(row: NativeDeal) {
  return {
    object: 'deal' as const,
    id: row.id,
    version: row.version,
    name: row.name,
    amountMinor: row.amountMinor,
    currency: row.currency,
    ownerId: row.ownerId,
    pipelineId: row.pipelineId,
    stageId: row.stageId,
    companyId: row.companyId,
    contactId: row.contactId,
    closeDate: row.closeDate,
    lostReason: row.lostReason ?? null,
    stageChangedAt: row.stageChangedAt ?? null,
    source: row.source ?? null,
    amountSource: row.amountSource ?? 'manual',
    tags: row.tags,
    archived: row.archived,
    deletedAt: row.deletedAt,
    mergedIntoId: row.mergedIntoId,
    updatedAt: row.updatedAt,
  }
}

function pipelineSummary(state: NativeRecordsState, row: NativePipeline) {
  return {
    object: 'pipeline' as const,
    id: row.id,
    version: row.version,
    name: row.name,
    archived: row.archived,
    deletedAt: row.deletedAt,
    updatedAt: row.updatedAt,
    stages: stagesOf(state, row.id),
  }
}

function propertySummary(row: NativePropertyDefinition) {
  return {
    object: 'property' as const,
    id: row.id,
    version: row.version,
    key: row.key,
    label: row.label,
    type: row.type,
    appliesTo: row.appliesTo,
    required: row.required,
    options: row.options,
    archived: row.archived,
    updatedAt: row.updatedAt,
  }
}

function stagesOf(state: NativeRecordsState, pipelineId: string) {
  return state.stages
    .filter((stage) => stage.pipelineId === pipelineId)
    .sort((left, right) => left.position - right.position || left.id.localeCompare(right.id))
    .map((stage) => ({
      id: stage.id,
      name: stage.name,
      position: stage.position,
      version: stage.version,
      kind: stage.kind ?? 'open',
      requiredFields: stage.requiredFields ?? [],
    }))
}

function detail(state: NativeRecordsState, object: NativeObject, id: string) {
  const base = summary(state, object, { id })
  const related = object === 'contact' || object === 'company' || object === 'deal' ? object : null
  return {
    ...base,
    properties: related ? valuesFor(state, related, id) : [],
    associations: related
      ? state.associations.filter(
          (link) =>
            (link.fromObject === related && link.fromId === id) ||
            (link.toObject === related && link.toId === id),
        )
      : [],
    audit: state.audit
      .filter((event) => event.object === object && event.objectId === id)
      .map(auditDto),
    merges: related
      ? state.merges.filter(
          (item) => item.object === related && (item.targetId === id || item.sourceId === id),
        )
      : [],
    ...(object === 'pipeline' ? { stages: stagesOf(state, id) } : {}),
    ...(object === 'deal'
      ? {
          linked: dealLinks(state, id),
          lineItems: (state.deals.find((row) => row.id === id)?.lineItems ?? []).map((line) => ({
            ...line,
            totalMinor: nativeLineTotal(line),
          })),
        }
      : {}),
    ...(object === 'contact' ? { linked: contactLinks(state, id) } : {}),
  }
}

/** The deal card's client and company side panel: how to reach them, without a second request. */
/** A contact card shows the person's company, the way a deal card shows its client. */
function contactLinks(state: NativeRecordsState, id: string) {
  const row = state.contacts.find((item) => item.id === id)
  const company = row?.companyId
    ? state.companies.find((item) => item.id === row.companyId && !item.deletedAt)
    : undefined
  return {
    company: company ? { id: company.id, name: company.name, domain: company.domain } : null,
    contact: null,
  }
}

function dealLinks(state: NativeRecordsState, id: string) {
  const row = state.deals.find((item) => item.id === id)
  const company = row?.companyId
    ? state.companies.find((item) => item.id === row.companyId && !item.deletedAt)
    : undefined
  const contact = row?.contactId
    ? state.contacts.find((item) => item.id === row.contactId && !item.deletedAt)
    : undefined
  return {
    company: company ? { id: company.id, name: company.name, domain: company.domain } : null,
    contact: contact
      ? {
          id: contact.id,
          name: contact.displayName,
          email: contact.email,
          phone: contact.phone,
          companyId: contact.companyId,
        }
      : null,
  }
}

/** Searchable text of every record's custom field values, by record id. */
/** A deal's source: trimmed free text up to 120 characters; empty or null clears it. */
function dealSource(value: unknown, fields: Record<string, string>): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') {
    fields.source = 'INVALID'
    return null
  }
  const text = value.trim()
  if (text.length > 120) fields.source = 'TOO_LONG'
  return text ? text.slice(0, 120) : null
}

function valueTextIndex(state: NativeRecordsState) {
  const out = new Map<string, string>()
  for (const value of state.values) {
    const text = valueCell(value)
    if (!text) continue
    out.set(value.recordId, `${out.get(value.recordId) ?? ''} ${text}`)
  }
  return out
}

/** One custom field value as plain text, the way a spreadsheet cell shows it. */
function valueCell(value: NativePropertyValue): string {
  if (value.type === 'multi_enum') return multiValues(value.valueText).join(', ')
  if (value.type === 'money')
    return value.amountMinor === null
      ? ''
      : `${(value.amountMinor / 100).toFixed(2)}${value.currency ? ` ${value.currency}` : ''}`
  if (value.valueBoolean !== null) return value.valueBoolean ? 'да' : 'нет'
  if (value.valueNumber !== null) return String(value.valueNumber)
  return value.valueText ?? ''
}

/**
 * The whole CRM table of one object for a CSV/XLSX file: every live record (not deleted, not
 * merged away), linked names, and one column per custom field. Unknown stays an empty cell.
 */
/** Stage names that mean the deal is over: checked lost first («Неуспешно» is not a win). */
const IMPORT_LOST_STAGE = /не\s*реализ|неусп|отказ|проигр|провал|\blost\b|закрыт[а-я]*\s+(и\s+)?не/i
const IMPORT_WON_STAGE = /успе|выигр|\bwon\b|реализовано/i

export function nativeExportTable(
  state: NativeRecordsState,
  object: NativeRelated,
): { columns: string[]; rows: string[][] } {
  const definitions = state.properties.filter((row) => row.appliesTo === object && !row.archived)
  const values = new Map<string, NativePropertyValue>()
  for (const value of state.values)
    if (value.recordObject === object) values.set(`${value.recordId}:${value.definitionId}`, value)
  const custom = (id: string) =>
    definitions.map((definition) => {
      const value = values.get(`${id}:${definition.id}`)
      return value ? valueCell(value) : ''
    })
  const live = <T extends { deletedAt: string | null; mergedIntoId: string | null }>(rows: T[]) =>
    rows.filter((row) => !row.deletedAt && !row.mergedIntoId)
  const companyName = new Map(state.companies.map((row) => [row.id, row.name]))
  const contactName = new Map(state.contacts.map((row) => [row.id, row.displayName]))
  const tail = definitions.map((definition) => definition.label)
  if (object === 'contact')
    return {
      columns: [
        'id',
        'Имя',
        'Email',
        'Телефон',
        'Компания',
        'Ответственный',
        'Теги',
        'Создан',
        'Изменён',
        ...tail,
      ],
      rows: live(state.contacts).map((row) => [
        row.id,
        row.displayName,
        row.email ?? '',
        row.phone ?? '',
        row.companyId ? (companyName.get(row.companyId) ?? '') : '',
        row.ownerId ?? '',
        row.tags.join(', '),
        row.createdAt,
        row.updatedAt,
        ...custom(row.id),
      ]),
    }
  if (object === 'company')
    return {
      columns: ['id', 'Название', 'Домен', 'Ответственный', 'Теги', 'Создана', 'Изменена', ...tail],
      rows: live(state.companies).map((row) => [
        row.id,
        row.name,
        row.domain ?? '',
        row.ownerId ?? '',
        row.tags.join(', '),
        row.createdAt,
        row.updatedAt,
        ...custom(row.id),
      ]),
    }
  const pipelineName = new Map(state.pipelines.map((row) => [row.id, row.name]))
  const stageName = new Map(state.stages.map((row) => [row.id, row.name]))
  return {
    columns: [
      'id',
      'Название',
      'Сумма',
      'Валюта',
      'Воронка',
      'Этап',
      'Источник',
      'Компания',
      'Контакт',
      'Ответственный',
      'Дата закрытия',
      'Причина отказа',
      'Теги',
      'Создана',
      'Изменена',
      ...tail,
    ],
    rows: live(state.deals).map((row) => [
      row.id,
      row.name,
      row.amountMinor === null ? '' : (row.amountMinor / 100).toFixed(2),
      row.currency ?? '',
      pipelineName.get(row.pipelineId) ?? '',
      stageName.get(row.stageId) ?? '',
      row.source ?? '',
      row.companyId ? (companyName.get(row.companyId) ?? '') : '',
      row.contactId ? (contactName.get(row.contactId) ?? '') : '',
      row.ownerId ?? '',
      row.closeDate ?? '',
      row.lostReason ?? '',
      row.tags.join(', '),
      row.createdAt,
      row.updatedAt,
      ...custom(row.id),
    ]),
  }
}

function valuesFor(state: NativeRecordsState, object: NativeRelated, id: string) {
  return state.values
    .filter((value) => value.recordObject === object && value.recordId === id)
    .map((value) => ({
      definitionId: value.definitionId,
      key: value.key,
      type: value.type,
      value:
        value.type === 'multi_enum'
          ? multiValues(value.valueText)
          : (value.valueBoolean ?? value.valueNumber ?? value.valueText),
      ...(value.type === 'money'
        ? { amountMinor: value.amountMinor, currency: value.currency }
        : {}),
    }))
}

export function multiValues(text: string | null): string[] {
  if (!text) return []
  try {
    const parsed: unknown = JSON.parse(text)
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : []
  } catch {
    return []
  }
}

function auditDto(event: NativeAuditEvent) {
  return {
    id: event.id,
    actorId: event.actorId,
    at: event.at,
    action: event.action,
    object: event.object,
    objectId: event.objectId,
    before: event.before,
    after: event.after,
    origin: event.origin,
    correlationId: event.correlationId,
  }
}

function createObject(
  state: NativeRecordsState,
  object: NativeObject,
  body: Record<string, unknown>,
  ctx: NativeCommandContext,
): NativeRecordsResult {
  const now = stamp(ctx)
  if (object === 'contact') {
    const fields: Record<string, string> = {}
    const displayName = nameOf(body, 'displayName', fields)
    const email = optionalEmail(body, fields)
    const phone = optionalPhone(body, fields)
    const ownerId = optionalId(body, 'ownerId', fields)
    const companyId = optionalId(body, 'companyId', fields)
    member(ctx, ownerId, fields)
    if (companyId && !state.companies.some((row) => row.id === companyId && !row.deletedAt))
      fields.companyId = 'INVALID_ID'
    const tags = tagsOf(body, fields)
    const values = readValues(state, 'contact', body, fields, true, [])
    throwFields(fields)
    const row: NativeContact = {
      id: allocate(ctx, 'cnt'),
      version: 1,
      displayName,
      email,
      phone,
      ownerId,
      companyId,
      tags,
      archived: false,
      deletedAt: null,
      mergedIntoId: null,
      createdAt: now,
      updatedAt: now,
    }
    state.contacts.push(row)
    state.values.push(...values.map((value) => ({ ...value, recordId: row.id })))
    audit(state, ctx, 'create', 'contact', row.id, null, contactSummary(row))
    return { kind: 'entity', status: 201, body: detail(state, 'contact', row.id) }
  }
  if (object === 'company') {
    const fields: Record<string, string> = {}
    const name = nameOf(body, 'name', fields)
    const domain = optionalDomain(body, fields)
    const ownerId = optionalId(body, 'ownerId', fields)
    member(ctx, ownerId, fields)
    const tags = tagsOf(body, fields)
    const values = readValues(state, 'company', body, fields, true, [])
    throwFields(fields)
    const row: NativeCompany = {
      id: allocate(ctx, 'com'),
      version: 1,
      name,
      domain,
      ownerId,
      tags,
      archived: false,
      deletedAt: null,
      mergedIntoId: null,
      createdAt: now,
      updatedAt: now,
    }
    state.companies.push(row)
    state.values.push(...values.map((value) => ({ ...value, recordId: row.id })))
    audit(state, ctx, 'create', 'company', row.id, null, companySummary(row))
    return { kind: 'entity', status: 201, body: detail(state, 'company', row.id) }
  }
  if (object === 'deal') {
    const fields: Record<string, string> = {}
    const name = nameOf(body, 'name', fields)
    const lineItems = lineItemsOf(body.lineItems, [], ctx, fields) ?? []
    const money =
      lineItems.length > 0 ? lineMoney(body, null, lineItems, fields) : moneyOf(body, fields)
    const ownerId = optionalId(body, 'ownerId', fields)
    const pipelineId = optionalId(body, 'pipelineId', fields)
    const stageId = optionalId(body, 'stageId', fields)
    const companyId = optionalId(body, 'companyId', fields)
    const contactId = optionalId(body, 'contactId', fields)
    const closeDate = dateOf(body.closeDate, fields, 'closeDate')
    member(ctx, ownerId, fields)
    if (!pipelineId || !state.pipelines.some((row) => row.id === pipelineId && !row.deletedAt))
      fields.pipelineId = 'INVALID_ID'
    const stage = state.stages.find((row) => row.id === stageId && row.pipelineId === pipelineId)
    if (!stage) fields.stageId = 'INVALID_ID'
    if (companyId && !state.companies.some((row) => row.id === companyId && !row.deletedAt))
      fields.companyId = 'INVALID_ID'
    if (contactId && !state.contacts.some((row) => row.id === contactId && !row.deletedAt))
      fields.contactId = 'INVALID_ID'
    const tags = tagsOf(body, fields)
    const values = readValues(state, 'deal', body, fields, true, [])
    if (stage)
      missingForStage(
        state,
        {
          stageId: stage.id,
          amountMinor: money.amountMinor,
          closeDate,
          contactId,
          companyId,
          ownerId,
          lostReason: null,
        },
        values,
        fields,
      )
    throwFields(fields)
    const row: NativeDeal = {
      id: allocate(ctx, 'deal'),
      version: 1,
      name,
      amountMinor: money.amountMinor,
      currency: money.currency,
      ownerId,
      pipelineId: pipelineId!,
      stageId: stageId!,
      companyId,
      contactId,
      closeDate,
      source: dealSource(body.source, fields),
      ...(lineItems.length > 0 ? { lineItems, amountSource: 'line_items' as const } : {}),
      tags,
      archived: false,
      deletedAt: null,
      mergedIntoId: null,
      createdAt: now,
      updatedAt: now,
    }
    state.deals.push(row)
    state.values.push(...values.map((value) => ({ ...value, recordId: row.id })))
    audit(state, ctx, 'create', 'deal', row.id, null, dealSummary(row))
    return { kind: 'entity', status: 201, body: detail(state, 'deal', row.id) }
  }
  if (object === 'pipeline') return createPipeline(state, body, ctx)
  return createProperty(state, body, ctx)
}

function createPipeline(
  state: NativeRecordsState,
  body: Record<string, unknown>,
  ctx: NativeCommandContext,
): NativeRecordsResult {
  const fields: Record<string, string> = {}
  const name = nameOf(body, 'name', fields)
  const stageNames = Array.isArray(body.stages) ? body.stages : []
  if (
    stageNames.length > 30 ||
    stageNames.some(
      (stage) =>
        !stage ||
        typeof stage !== 'object' ||
        typeof (stage as { name?: unknown }).name !== 'string',
    )
  )
    fields.stages = 'INVALID'
  throwFields(fields)
  const now = stamp(ctx)
  const row: NativePipeline = {
    id: allocate(ctx, 'pipe'),
    version: 1,
    name,
    archived: false,
    deletedAt: null,
    createdAt: now,
    updatedAt: now,
  }
  state.pipelines.push(row)
  stageNames.forEach((stage, index) => {
    const item = stage as {
      name: string
      position?: unknown
      kind?: unknown
      requiredFields?: unknown
    }
    const position = Number.isInteger(item.position) ? Number(item.position) : index
    const kind = stageKindOf(item.kind, {})
    const requiredFields = requiredFieldsOf(item.requiredFields, {})
    state.stages.push({
      id: allocate(ctx, 'stg'),
      pipelineId: row.id,
      version: 1,
      name: item.name.trim(),
      position,
      ...(kind ? { kind } : {}),
      ...(requiredFields?.length ? { requiredFields } : {}),
      createdAt: now,
      updatedAt: now,
    })
  })
  audit(state, ctx, 'create', 'pipeline', row.id, null, pipelineSummary(state, row))
  return { kind: 'entity', status: 201, body: detail(state, 'pipeline', row.id) }
}

function createProperty(
  state: NativeRecordsState,
  body: Record<string, unknown>,
  ctx: NativeCommandContext,
): NativeRecordsResult {
  const fields: Record<string, string> = {}
  const label = nameOf(body, 'label', fields)
  const key = typeof body.key === 'string' && KEY.test(body.key) ? body.key : ''
  if (!key) fields.key = 'INVALID_KEY'
  const type = (NATIVE_PROPERTY_TYPES as readonly string[]).includes(String(body.type))
    ? (body.type as NativePropertyType)
    : null
  if (!type) fields.type = 'INVALID_TYPE'
  const appliesTo = (NATIVE_RELATED as readonly string[]).includes(String(body.appliesTo))
    ? (body.appliesTo as NativeRelated)
    : null
  if (!appliesTo) fields.appliesTo = 'INVALID'
  const options =
    Array.isArray(body.options) &&
    body.options.every(
      (option) => typeof option === 'string' && option.length > 0 && option.length <= 80,
    )
      ? body.options
      : null
  if (OPTION_TYPES.has(String(type)) && (!options || options.length === 0))
    fields.options = 'REQUIRED'
  if (!OPTION_TYPES.has(String(type)) && body.options !== undefined && options === null)
    fields.options = 'INVALID'
  if (
    key &&
    appliesTo &&
    state.properties.some((row) => row.key === key && row.appliesTo === appliesTo && !row.archived)
  )
    fields.key = 'INVALID_KEY'
  throwFields(fields)
  const now = stamp(ctx)
  const row: NativePropertyDefinition = {
    id: allocate(ctx, 'prop'),
    version: 1,
    key,
    label,
    type: type!,
    appliesTo: appliesTo!,
    required: body.required === true,
    options: options ?? [],
    archived: false,
    createdAt: now,
    updatedAt: now,
  }
  state.properties.push(row)
  audit(state, ctx, 'create', 'property', row.id, null, propertySummary(row))
  return { kind: 'entity', status: 201, body: detail(state, 'property', row.id) }
}

function optionalEmail(body: Record<string, unknown>, fields: Record<string, string>) {
  if (body.email === undefined || body.email === null || body.email === '') return null
  if (typeof body.email !== 'string' || !EMAIL.test(body.email) || body.email.length > 254) {
    fields.email = 'INVALID_EMAIL'
    return null
  }
  return body.email.trim().toLowerCase()
}

function optionalPhone(body: Record<string, unknown>, fields: Record<string, string>) {
  if (body.phone === undefined || body.phone === null || body.phone === '') return null
  if (typeof body.phone !== 'string' || !PHONE.test(body.phone)) {
    fields.phone = 'INVALID'
    return null
  }
  return body.phone.trim()
}

function optionalDomain(body: Record<string, unknown>, fields: Record<string, string>) {
  if (body.domain === undefined || body.domain === null || body.domain === '') return null
  const domain = typeof body.domain === 'string' ? body.domain.trim().toLowerCase() : ''
  if (!DOMAIN.test(domain)) {
    fields.domain = 'INVALID'
    return null
  }
  return domain
}

function readValues(
  state: NativeRecordsState,
  object: NativeRelated,
  body: Record<string, unknown>,
  fields: Record<string, string>,
  creating: boolean,
  existing: NativePropertyValue[],
) {
  const incoming = body.properties
  const sent = new Map<string, unknown>()
  if (incoming !== undefined) {
    if (!Array.isArray(incoming)) fields.properties = 'INVALID'
    else {
      for (const item of incoming) {
        if (
          !item ||
          typeof item !== 'object' ||
          typeof (item as { key?: unknown }).key !== 'string'
        )
          fields.properties = 'INVALID'
        else sent.set((item as { key: string }).key, (item as { value?: unknown }).value ?? item)
      }
    }
  }
  const definitions = state.properties.filter((row) => row.appliesTo === object && !row.archived)
  const next: NativePropertyValue[] = []
  for (const definition of definitions) {
    const raw = sent.has(definition.key) ? sent.get(definition.key) : undefined
    const previous = existing.find((value) => value.definitionId === definition.id)
    if (raw === undefined && !creating) {
      if (previous) next.push(previous)
      else if (definition.required && incoming !== undefined) fields[definition.key] = 'REQUIRED'
      continue
    }
    if (raw === undefined && creating) {
      if (definition.required) fields[definition.key] = 'REQUIRED'
      continue
    }
    const parsed = parseProperty(definition, raw)
    if (!parsed) fields[definition.key] = 'INVALID'
    else next.push({ ...parsed, recordId: previous?.recordId ?? '' })
  }
  return next
}

function parseProperty(
  definition: NativePropertyDefinition,
  raw: unknown,
): Omit<NativePropertyValue, 'recordId'> | null {
  const base = {
    definitionId: definition.id,
    recordObject: definition.appliesTo,
    key: definition.key,
    type: definition.type,
    valueText: null,
    valueNumber: null,
    valueBoolean: null,
    amountMinor: null,
    currency: null,
  }
  if (definition.type === 'string') {
    if (typeof raw !== 'string' || raw.length > 2_000) return null
    return { ...base, valueText: raw }
  }
  if (definition.type === 'textarea') {
    if (typeof raw !== 'string' || raw.length > 10_000) return null
    return { ...base, valueText: raw }
  }
  if (definition.type === 'datetime') {
    if (
      typeof raw !== 'string' ||
      Number.isNaN(Date.parse(raw)) ||
      !/T.*(Z|[+-]\d{2}:\d{2})$/.test(raw)
    )
      return null
    return { ...base, valueText: new Date(raw).toISOString() }
  }
  if (definition.type === 'multi_enum') {
    // Stored as a JSON array in valueText; the CRM projection writes it back as an array.
    if (
      !Array.isArray(raw) ||
      raw.length > definition.options.length ||
      raw.some((item) => typeof item !== 'string' || !definition.options.includes(item)) ||
      new Set(raw).size !== raw.length
    )
      return null
    return { ...base, valueText: JSON.stringify(raw) }
  }
  if (definition.type === 'user') {
    if (typeof raw !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(raw)) return null
    return { ...base, valueText: raw }
  }
  if (definition.type === 'email') {
    if (!isCrmEmail(raw)) return null
    return { ...base, valueText: raw.trim().toLowerCase() }
  }
  if (definition.type === 'phone') {
    if (!isCrmPhone(raw)) return null
    return { ...base, valueText: raw.trim() }
  }
  if (definition.type === 'url') {
    if (typeof raw !== 'string' || raw.length > 2_048 || !/^https?:\/\/[^\s]+$/i.test(raw.trim()))
      return null
    return { ...base, valueText: raw.trim() }
  }
  if (definition.type === 'number') {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return null
    return { ...base, valueNumber: raw }
  }
  if (definition.type === 'boolean') {
    if (typeof raw !== 'boolean') return null
    return { ...base, valueBoolean: raw }
  }
  if (definition.type === 'date') {
    if (typeof raw !== 'string' || !validDate(raw)) return null
    return { ...base, valueText: raw }
  }
  if (definition.type === 'enum') {
    if (typeof raw !== 'string' || !definition.options.includes(raw)) return null
    return { ...base, valueText: raw }
  }
  if (!raw || typeof raw !== 'object') return null
  const money = raw as { amountMinor?: unknown; currency?: unknown; value?: unknown }
  const source =
    money.amountMinor === undefined && money.value && typeof money.value === 'object'
      ? (money.value as { amountMinor?: unknown; currency?: unknown })
      : money
  if (!Number.isInteger(source.amountMinor) || Number(source.amountMinor) < 0) return null
  if (typeof source.currency !== 'string' || !CURRENCY.test(source.currency.toUpperCase()))
    return null
  return {
    ...base,
    amountMinor: Number(source.amountMinor),
    currency: source.currency.toUpperCase(),
  }
}

function updateObject(
  state: NativeRecordsState,
  object: NativeObject,
  id: string,
  body: Record<string, unknown>,
  ctx: NativeCommandContext,
): NativeRecordsResult {
  const now = stamp(ctx)
  if (object === 'contact') return updateContact(state, id, body, ctx, now)
  if (object === 'company') return updateCompany(state, id, body, ctx, now)
  if (object === 'deal') return updateDeal(state, id, body, ctx, now)
  if (object === 'pipeline') return updatePipeline(state, id, body, ctx, now)
  return updateProperty(state, id, body, ctx, now)
}

function versionOf(body: Record<string, unknown>, current: number, fields: Record<string, string>) {
  if (!Number.isInteger(body.version) || Number(body.version) !== current)
    fields.version = 'VERSION_CONFLICT'
}

function updateContact(
  state: NativeRecordsState,
  id: string,
  body: Record<string, unknown>,
  ctx: NativeCommandContext,
  now: string,
): NativeRecordsResult {
  const row = requireRow(state.contacts, id)
  if (row.deletedAt) fail('not_found', 'RECORD_NOT_FOUND')
  const fields: Record<string, string> = {}
  versionOf(body, row.version, fields)
  if (fields.version) fail('conflict', 'VERSION_CONFLICT')
  const before = contactSummary(row)
  if (body.displayName !== undefined) row.displayName = nameOf(body, 'displayName', fields)
  if (body.email !== undefined) row.email = optionalEmail(body, fields)
  if (body.phone !== undefined) row.phone = optionalPhone(body, fields)
  if (body.ownerId !== undefined) {
    row.ownerId = optionalId(body, 'ownerId', fields)
    member(ctx, row.ownerId, fields)
  }
  if (body.companyId !== undefined) {
    row.companyId = optionalId(body, 'companyId', fields)
    if (
      row.companyId &&
      !state.companies.some((company) => company.id === row.companyId && !company.deletedAt)
    )
      fields.companyId = 'INVALID_ID'
  }
  if (body.tags !== undefined) row.tags = tagsOf(body, fields)
  if (body.archived !== undefined) {
    if (typeof body.archived !== 'boolean') fields.archived = 'INVALID'
    else row.archived = body.archived
  }
  const existing = state.values.filter(
    (value) => value.recordObject === 'contact' && value.recordId === id,
  )
  const values = readValues(state, 'contact', body, fields, false, existing)
  throwFields(fields)
  if (body.properties !== undefined)
    state.values = state.values
      .filter((value) => !(value.recordObject === 'contact' && value.recordId === id))
      .concat(values.map((value) => ({ ...value, recordId: id })))
  row.version += 1
  row.updatedAt = now
  audit(state, ctx, 'update', 'contact', id, before, contactSummary(row))
  return { kind: 'entity', status: 200, body: detail(state, 'contact', id) }
}

function updateCompany(
  state: NativeRecordsState,
  id: string,
  body: Record<string, unknown>,
  ctx: NativeCommandContext,
  now: string,
): NativeRecordsResult {
  const row = requireRow(state.companies, id)
  if (row.deletedAt) fail('not_found', 'RECORD_NOT_FOUND')
  const fields: Record<string, string> = {}
  versionOf(body, row.version, fields)
  if (fields.version) fail('conflict', 'VERSION_CONFLICT')
  const before = companySummary(row)
  if (body.name !== undefined) row.name = nameOf(body, 'name', fields)
  if (body.domain !== undefined) row.domain = optionalDomain(body, fields)
  if (body.ownerId !== undefined) {
    row.ownerId = optionalId(body, 'ownerId', fields)
    member(ctx, row.ownerId, fields)
  }
  if (body.tags !== undefined) row.tags = tagsOf(body, fields)
  if (body.archived !== undefined) row.archived = body.archived === true
  const existing = state.values.filter(
    (value) => value.recordObject === 'company' && value.recordId === id,
  )
  const values = readValues(state, 'company', body, fields, false, existing)
  throwFields(fields)
  if (body.properties !== undefined)
    state.values = state.values
      .filter((value) => !(value.recordObject === 'company' && value.recordId === id))
      .concat(values.map((value) => ({ ...value, recordId: id })))
  row.version += 1
  row.updatedAt = now
  audit(state, ctx, 'update', 'company', id, before, companySummary(row))
  return { kind: 'entity', status: 200, body: detail(state, 'company', id) }
}

function updateDeal(
  state: NativeRecordsState,
  id: string,
  body: Record<string, unknown>,
  ctx: NativeCommandContext,
  now: string,
): NativeRecordsResult {
  const row = requireRow(state.deals, id)
  if (row.deletedAt) fail('not_found', 'RECORD_NOT_FOUND')
  const fields: Record<string, string> = {}
  versionOf(body, row.version, fields)
  if (fields.version) fail('conflict', 'VERSION_CONFLICT')
  const before = dealSummary(row)
  if (body.name !== undefined) row.name = nameOf(body, 'name', fields)
  const lineItems = lineItemsOf(body.lineItems, row.lineItems ?? [], ctx, fields)
  if (lineItems !== undefined && lineItems.length > 0) {
    const money = lineMoney(body, row.currency, lineItems, fields)
    if (!fields.amountMinor && !fields.currency && !fields.lineItems) {
      row.lineItems = lineItems
      row.amountSource = 'line_items'
      row.amountMinor = money.amountMinor
      row.currency = money.currency
    }
  } else {
    if (lineItems !== undefined) {
      // Removing every line keeps the last total as a manual amount the user can then change.
      row.lineItems = []
      row.amountSource = 'manual'
    }
    if (body.amountMinor !== undefined || body.currency !== undefined) {
      if (row.amountSource === 'line_items' && body.amountMinor !== undefined)
        fields.amountMinor = 'FROM_LINE_ITEMS'
      const money =
        row.amountSource === 'line_items'
          ? {
              amountMinor: row.amountMinor,
              currency: currencyOf(body.currency ?? row.currency, fields),
            }
          : moneyOf(body, fields)
      if (!fields.amountMinor && !fields.currency) {
        row.amountMinor = money.amountMinor
        row.currency = money.currency
      }
    }
  }
  if (body.ownerId !== undefined) {
    row.ownerId = optionalId(body, 'ownerId', fields)
    member(ctx, row.ownerId, fields)
  }
  if (body.pipelineId !== undefined)
    row.pipelineId = optionalId(body, 'pipelineId', fields) ?? row.pipelineId
  if (body.stageId !== undefined) row.stageId = optionalId(body, 'stageId', fields) ?? row.stageId
  if (!state.pipelines.some((pipeline) => pipeline.id === row.pipelineId && !pipeline.deletedAt))
    fields.pipelineId = 'INVALID_ID'
  if (
    !state.stages.some((stage) => stage.id === row.stageId && stage.pipelineId === row.pipelineId)
  )
    fields.stageId = 'INVALID_ID'
  if (body.companyId !== undefined) row.companyId = optionalId(body, 'companyId', fields)
  if (body.contactId !== undefined) row.contactId = optionalId(body, 'contactId', fields)
  if (
    row.companyId &&
    !state.companies.some((company) => company.id === row.companyId && !company.deletedAt)
  )
    fields.companyId = 'INVALID_ID'
  if (
    row.contactId &&
    !state.contacts.some((contact) => contact.id === row.contactId && !contact.deletedAt)
  )
    fields.contactId = 'INVALID_ID'
  if (body.closeDate !== undefined) row.closeDate = dateOf(body.closeDate, fields, 'closeDate')
  if (body.tags !== undefined) row.tags = tagsOf(body, fields)
  if (body.source !== undefined) row.source = dealSource(body.source, fields)
  if (body.archived !== undefined) row.archived = body.archived === true
  const lost = state.stages.find((stage) => stage.id === row.stageId)?.kind === 'lost'
  if (body.lostReason !== undefined) {
    const reason = typeof body.lostReason === 'string' ? body.lostReason.trim() : ''
    if (body.lostReason !== null && typeof body.lostReason !== 'string')
      fields.lostReason = 'INVALID'
    else if (reason.length > 300) fields.lostReason = 'TOO_LONG'
    else row.lostReason = lost && reason ? reason : null
  }
  // A reason only describes a lost deal; reopening or winning clears it.
  if (!lost && row.lostReason) row.lostReason = null
  const existing = state.values.filter(
    (value) => value.recordObject === 'deal' && value.recordId === id,
  )
  const values = readValues(state, 'deal', body, fields, false, existing)
  // A stage's required fields are checked when a deal arrives there, not on every edit.
  if (before.stageId !== row.stageId || before.pipelineId !== row.pipelineId)
    missingForStage(state, row, body.properties !== undefined ? values : existing, fields)
  throwFields(fields)
  if (body.properties !== undefined)
    state.values = state.values
      .filter((value) => !(value.recordObject === 'deal' && value.recordId === id))
      .concat(values.map((value) => ({ ...value, recordId: id })))
  row.version += 1
  row.updatedAt = now
  const stageMoved = before.stageId !== row.stageId || before.pipelineId !== row.pipelineId
  audit(state, ctx, stageMoved ? 'stage' : 'update', 'deal', id, before, dealSummary(row))
  return { kind: 'entity', status: 200, body: detail(state, 'deal', id) }
}

function updatePipeline(
  state: NativeRecordsState,
  id: string,
  body: Record<string, unknown>,
  ctx: NativeCommandContext,
  now: string,
): NativeRecordsResult {
  const row = requireRow(state.pipelines, id)
  if (row.deletedAt) fail('not_found', 'RECORD_NOT_FOUND')
  const fields: Record<string, string> = {}
  versionOf(body, row.version, fields)
  if (fields.version) fail('conflict', 'VERSION_CONFLICT')
  const before = pipelineSummary(state, row)
  if (body.name !== undefined) row.name = nameOf(body, 'name', fields)
  if (body.archived !== undefined) row.archived = body.archived === true
  throwFields(fields)
  row.version += 1
  row.updatedAt = now
  audit(state, ctx, 'update', 'pipeline', id, before, pipelineSummary(state, row))
  return { kind: 'entity', status: 200, body: detail(state, 'pipeline', id) }
}

function updateProperty(
  state: NativeRecordsState,
  id: string,
  body: Record<string, unknown>,
  ctx: NativeCommandContext,
  now: string,
): NativeRecordsResult {
  const row = requireRow(state.properties, id)
  const fields: Record<string, string> = {}
  versionOf(body, row.version, fields)
  if (fields.version) fail('conflict', 'VERSION_CONFLICT')
  const before = propertySummary(row)
  if (body.label !== undefined) row.label = nameOf(body, 'label', fields)
  if (body.required !== undefined) row.required = body.required === true
  if (body.archived !== undefined) row.archived = body.archived === true
  if (body.options !== undefined && OPTION_TYPES.has(row.type)) {
    if (!Array.isArray(body.options) || body.options.some((option) => typeof option !== 'string'))
      fields.options = 'INVALID'
    else row.options = body.options as string[]
  }
  throwFields(fields)
  row.version += 1
  row.updatedAt = now
  audit(state, ctx, 'update', 'property', id, before, propertySummary(row))
  return { kind: 'entity', status: 200, body: detail(state, 'property', id) }
}

type SoftRow = {
  id: string
  deletedAt: string | null
  updatedAt: string
  version: number
  mergedIntoId?: string | null
}

function softRows(state: NativeRecordsState, object: NativeObject): SoftRow[] {
  if (object === 'contact') return state.contacts
  if (object === 'company') return state.companies
  if (object === 'deal') return state.deals
  if (object === 'pipeline') return state.pipelines
  return []
}

export const NATIVE_BULK_ACTIONS = ['update', 'delete', 'restore'] as const
export type NativeBulkAction = (typeof NATIVE_BULK_ACTIONS)[number]
const BULK_LIMIT = 200

/** Which bulk action a body asks for; the API checks the matching permission before running it. */
export function nativeBulkAction(body: Record<string, unknown>): NativeBulkAction | null {
  return (NATIVE_BULK_ACTIONS as readonly unknown[]).includes(body.action)
    ? (body.action as NativeBulkAction)
    : null
}

/**
 * One change applied to many records, like a list's bulk actions in HubSpot or Pipedrive. Each
 * record is saved on its own: a record that refuses the change (a stage's required fields, a
 * deleted row) is reported and the rest still go through.
 */
/** Fields a spreadsheet column can be mapped to, per object; `prop:<key>` maps a custom field. */
export const NATIVE_IMPORT_FIELDS = {
  contact: ['displayName', 'email', 'phone', 'company', 'tags'],
  company: ['name', 'domain', 'tags'],
  deal: [
    'name',
    'amount',
    'currency',
    'pipeline',
    'stage',
    'source',
    'company',
    'contact',
    'closeDate',
    'tags',
  ],
} as const satisfies Record<NativeRelated, readonly string[]>

export const NATIVE_IMPORT_ROW_LIMIT = 5_000

const digitsKey = (phone: string | null | undefined) => {
  const digits = (phone ?? '').replace(/\D/g, '')
  return digits.length >= 7 ? digits.slice(-10) : null
}

/**
 * «Импорт из файла» straight into AERA's own CRM, in one pass: every row is created now (or
 * found as a duplicate and skipped), so re-running the same amoCRM/Битрикс24 export adds nothing.
 * Contacts match by email or phone, companies by domain or name, deals by name + company.
 * A company or contact named in a row is linked, and created when missing. Dry run changes nothing.
 */
function importCommand(
  state: NativeRecordsState,
  command: Extract<NativeCommand, { type: 'import' }>,
  ctx: NativeCommandContext,
): NativeRecordsResult {
  const { object, rows, dryRun } = command
  if (rows.length === 0 || rows.length > NATIVE_IMPORT_ROW_LIMIT)
    fail('validation', 'VALIDATION_FAILED', { rows: rows.length ? 'TOO_MANY' : 'REQUIRED' })
  const lower = (value: string | null | undefined) => (value ?? '').trim().toLowerCase()
  const contactsByEmail = new Map<string, string>()
  const contactsByPhone = new Map<string, string>()
  const contactsByName = new Map<string, string>()
  for (const row of state.contacts) {
    if (row.deletedAt || row.mergedIntoId) continue
    if (row.email) contactsByEmail.set(lower(row.email), row.id)
    const phone = digitsKey(row.phone)
    if (phone) contactsByPhone.set(phone, row.id)
    contactsByName.set(lower(row.displayName), row.id)
  }
  const companiesByName = new Map<string, string>()
  const companiesByDomain = new Map<string, string>()
  for (const row of state.companies) {
    if (row.deletedAt || row.mergedIntoId) continue
    companiesByName.set(lower(row.name), row.id)
    if (row.domain) companiesByDomain.set(lower(row.domain), row.id)
  }
  const dealKey = (name: string, companyId: string | null) => `${lower(name)}\0${companyId ?? ''}`
  const deals = new Set(
    state.deals
      .filter((row) => !row.deletedAt && !row.mergedIntoId)
      .map((row) => dealKey(row.name, row.companyId)),
  )
  const created = { contact: 0, company: 0, deal: 0, pipeline: 0 }
  // A workspace without a pipeline gets one, with the file's stages in the order they appear
  // (amoCRM and Битрикс24 exports carry stage names), plus won and lost at the end.
  if (object === 'deal' && !state.pipelines.some((row) => !row.deletedAt)) {
    const names = [...new Set(rows.map((row) => row.stage?.trim() ?? '').filter(Boolean))].slice(
      0,
      30,
    )
    // «Успешно реализовано» / «Закрыто и не реализовано» in an amoCRM file are outcomes, not steps:
    // they become the won and lost stages, so the funnel can count a win rate.
    const kindOf = (name: string): NativeStageKind =>
      IMPORT_LOST_STAGE.test(name) ? 'lost' : IMPORT_WON_STAGE.test(name) ? 'won' : 'open'
    const open = names.filter((name) => kindOf(name) === 'open')
    const won = names.filter((name) => kindOf(name) === 'won')
    const lost = names.filter((name) => kindOf(name) === 'lost')
    if (!names.length) open.push('Новая', 'В работе')
    if (!won.length) won.push('Успешно')
    if (!lost.length) lost.push('Закрыто и не реализовано')
    createObject(
      state,
      'pipeline',
      {
        name: 'Продажи',
        stages: [
          ...open.map((name) => ({ name, kind: 'open' })),
          ...won.map((name) => ({ name, kind: 'won' })),
          ...lost.map((name) => ({ name, kind: 'lost' })),
        ].map((stage, position) => ({ ...stage, position })),
      },
      ctx,
    )
    created.pipeline = 1
  }
  const livePipelines = state.pipelines.filter((row) => !row.deletedAt)
  let skipped = 0
  const failed: Array<{ row: number; code: string; fields: Record<string, string> }> = []
  let failedCount = 0
  let undo: Array<() => void> = []
  const keep = <V>(map: Map<string, V> | Set<string>, key: string, value?: V) => {
    if (map instanceof Set) {
      if (map.has(key)) return
      map.add(key)
      undo.push(() => map.delete(key))
    } else {
      const previous = map.get(key)
      map.set(key, value as V)
      undo.push(() => (previous === undefined ? map.delete(key) : map.set(key, previous)))
    }
  }
  const create = (target: NativeRelated, body: Record<string, unknown>) => {
    const result = createObject(state, target, body, ctx)
    created[target] += 1
    return (result.body as { id: string }).id
  }
  const companyFor = (name: string) => {
    const key = lower(name)
    if (!key) return null
    const found = companiesByName.get(key)
    if (found) return found
    const id = create('company', { name: name.trim() })
    keep(companiesByName, key, id)
    return id
  }
  const tagsFrom = (raw: string | undefined) =>
    (raw ?? '')
      .split(/[,;]/)
      .map((tag) => tag.trim())
      .filter(Boolean)
  const propsFrom = (raw: Record<string, string>) =>
    Object.entries(raw)
      .filter(([key, value]) => key.startsWith('prop:') && value.trim() !== '')
      .map(([key, value]) => ({ key: key.slice(5), value: value.trim() }))

  rows.forEach((raw, index) => {
    const auditBefore = state.audit.length
    const lengths = [
      state.contacts.length,
      state.companies.length,
      state.deals.length,
      state.values.length,
      state.associations.length,
    ] as const
    const before = { ...created }
    undo = []
    try {
      const properties = propsFrom(raw)
      const tags = tagsFrom(raw.tags)
      if (object === 'contact') {
        const email = lower(raw.email) || null
        const phone = raw.phone?.trim() || null
        const name = raw.displayName?.trim() || email || phone || ''
        const existing =
          (email && contactsByEmail.get(email)) ||
          (digitsKey(phone) && contactsByPhone.get(digitsKey(phone)!)) ||
          null
        if (existing) {
          skipped += 1
          return
        }
        const companyId = raw.company ? companyFor(raw.company) : null
        const id = create('contact', {
          displayName: name,
          ...(email ? { email } : {}),
          ...(phone ? { phone } : {}),
          ...(companyId ? { companyId } : {}),
          ...(tags.length ? { tags } : {}),
          ...(properties.length ? { properties } : {}),
        })
        if (email) keep(contactsByEmail, email, id)
        if (digitsKey(phone)) keep(contactsByPhone, digitsKey(phone)!, id)
        keep(contactsByName, lower(name), id)
        return
      }
      if (object === 'company') {
        const name = raw.name?.trim() || raw.domain?.trim() || ''
        const domain = lower(raw.domain) || null
        const existing =
          (domain && companiesByDomain.get(domain)) || companiesByName.get(lower(name)) || null
        if (existing) {
          skipped += 1
          return
        }
        const id = create('company', {
          name,
          ...(domain ? { domain } : {}),
          ...(tags.length ? { tags } : {}),
          ...(properties.length ? { properties } : {}),
        })
        keep(companiesByName, lower(name), id)
        if (domain) keep(companiesByDomain, domain, id)
        return
      }
      const name = raw.name?.trim() ?? ''
      const pipeline =
        (raw.pipeline && livePipelines.find((row) => lower(row.name) === lower(raw.pipeline))) ||
        livePipelines[0]
      if (!pipeline) fail('validation', 'VALIDATION_FAILED', { pipeline: 'REQUIRED' })
      const stages = state.stages
        .filter((row) => row.pipelineId === pipeline.id)
        .sort((a, b) => a.position - b.position)
      const stage =
        (raw.stage && stages.find((row) => lower(row.name) === lower(raw.stage))) || stages[0]
      if (raw.stage && stage && lower(stage.name) !== lower(raw.stage))
        fail('validation', 'VALIDATION_FAILED', { stage: 'UNKNOWN_STAGE' })
      const companyId = raw.company ? companyFor(raw.company) : null
      if (deals.has(dealKey(name, companyId))) {
        skipped += 1
        return
      }
      let contactId: string | null = null
      if (raw.contact?.trim()) {
        const key = lower(raw.contact)
        contactId = contactsByEmail.get(key) ?? contactsByName.get(key) ?? null
        if (!contactId) {
          contactId = create('contact', {
            displayName: raw.contact.trim(),
            ...(key.includes('@') ? { email: key } : {}),
            ...(companyId ? { companyId } : {}),
          })
          keep(contactsByName, key, contactId)
        }
      }
      const amountText = (raw.amount ?? '').replace(/\s/g, '').replace(',', '.')
      const amount = amountText ? Number(amountText) : null
      if (amount !== null && (!Number.isFinite(amount) || amount < 0))
        fail('validation', 'VALIDATION_FAILED', { amount: 'INVALID' })
      create('deal', {
        name,
        pipelineId: pipeline.id,
        ...(stage ? { stageId: stage.id } : {}),
        ...(amount !== null
          ? { amountMinor: Math.round(amount * 100), currency: (raw.currency || 'RUB').trim() }
          : {}),
        ...(raw.source?.trim() ? { source: raw.source.trim() } : {}),
        ...(companyId ? { companyId } : {}),
        ...(contactId ? { contactId } : {}),
        ...(raw.closeDate?.trim() ? { closeDate: raw.closeDate.trim().slice(0, 10) } : {}),
        ...(tags.length ? { tags } : {}),
        ...(properties.length ? { properties } : {}),
      })
      keep(deals, dealKey(name, companyId))
    } catch (error) {
      if (!(error instanceof NativeRecordFailure)) throw error
      // Undo whatever this row had added before it failed: a row lands whole or not at all.
      state.contacts.length = lengths[0]
      state.companies.length = lengths[1]
      state.deals.length = lengths[2]
      state.values.length = lengths[3]
      state.associations.length = lengths[4]
      state.audit.length = auditBefore
      Object.assign(created, before)
      for (const step of undo.reverse()) step()
      failedCount += 1
      if (failed.length < 100)
        failed.push({ row: index + 2, code: error.code, fields: error.fields })
    }
  })
  return {
    kind: 'entity',
    status: dryRun ? 200 : 201,
    body: {
      object,
      dryRun,
      rows: rows.length,
      created,
      skipped,
      failed: failedCount,
      issues: failed,
    },
  }
}

function bulkCommand(
  state: NativeRecordsState,
  object: NativeRelated,
  body: Record<string, unknown>,
  ctx: NativeCommandContext,
): NativeRecordsResult {
  const fields: Record<string, string> = {}
  const action = nativeBulkAction(body)
  if (!action) fields.action = 'INVALID'
  const ids = Array.isArray(body.ids)
    ? [...new Set(body.ids.filter((id): id is string => typeof id === 'string' && ID.test(id)))]
    : []
  if (ids.length === 0 || ids.length > BULK_LIMIT || ids.length !== (body.ids as unknown[]).length)
    fields.ids = ids.length > BULK_LIMIT ? 'TOO_MANY' : 'INVALID'
  const patch =
    body.patch && typeof body.patch === 'object' && !Array.isArray(body.patch)
      ? (body.patch as Record<string, unknown>)
      : {}
  const addTags = tagsOf({ tags: patch.addTags }, fields)
  const removeTags = tagsOf({ tags: patch.removeTags }, fields)
  if (action === 'update') {
    const allowed = new Set([
      'ownerId',
      'addTags',
      'removeTags',
      ...(object === 'deal' ? ['stageId', 'pipelineId'] : []),
    ])
    const keys = Object.keys(patch)
    if (keys.length === 0 || keys.some((key) => !allowed.has(key))) fields.patch = 'INVALID'
  }
  throwFields(fields)
  const rows = softRows(state, object)
  const updated: Array<{ id: string; version: number; stageId?: string; stageChanged?: boolean }> =
    []
  const failed: Array<{ id: string; code: string; fields: Record<string, string> }> = []
  for (const id of ids) {
    const row = rows.find((item) => item.id === id) as
      (NativeContact | NativeCompany | NativeDeal) | undefined
    if (!row) {
      failed.push({ id, code: 'RECORD_NOT_FOUND', fields: {} })
      continue
    }
    // Validation runs while the row is changed, so a refused record gets its old values back.
    const snapshot = clone(row)
    const valuesBefore = state.values
    const auditBefore = state.audit.length
    try {
      if (action === 'delete') deleteObject(state, object, id, ctx)
      else if (action === 'restore') restoreObject(state, object, id, ctx)
      else {
        const change: Record<string, unknown> = { version: row.version }
        if (patch.ownerId !== undefined) change.ownerId = patch.ownerId
        if (addTags.length > 0 || removeTags.length > 0) {
          const current = 'tags' in row && Array.isArray(row.tags) ? row.tags : []
          change.tags = [...new Set([...current, ...addTags])]
            .filter((tag) => !removeTags.includes(tag))
            .slice(0, 20)
        }
        if (object === 'deal') {
          if (patch.pipelineId !== undefined) change.pipelineId = patch.pipelineId
          if (patch.stageId !== undefined) change.stageId = patch.stageId
        }
        updateObject(state, object, id, change, ctx)
      }
      const deal = object === 'deal' ? (row as NativeDeal) : null
      updated.push({
        id,
        version: row.version,
        ...(deal
          ? {
              stageId: deal.stageId,
              stageChanged: deal.stageId !== (snapshot as NativeDeal).stageId,
            }
          : {}),
      })
    } catch (error) {
      if (!(error instanceof NativeRecordFailure)) throw error
      Object.assign(row, snapshot)
      state.values = valuesBefore
      state.audit.length = auditBefore
      failed.push({ id, code: error.code, fields: error.fields })
    }
  }
  return { kind: 'entity', status: 200, body: { object, action, updated, failed } }
}

function deleteObject(
  state: NativeRecordsState,
  object: NativeObject,
  id: string,
  ctx: NativeCommandContext,
): NativeRecordsResult {
  const now = stamp(ctx)
  if (object === 'contact' || object === 'company' || object === 'deal' || object === 'pipeline') {
    const rows = softRows(state, object)
    const row = requireRow(rows, id)
    if (row.deletedAt) fail('not_found', 'RECORD_NOT_FOUND')
    const before = summary(state, object, row)
    row.deletedAt = now
    row.updatedAt = now
    row.version += 1
    audit(state, ctx, 'delete', object, id, before, summary(state, object, row))
    return { kind: 'none', status: 204, body: null }
  }
  const row = requireRow(state.properties, id)
  const before = propertySummary(row)
  row.archived = true
  row.updatedAt = now
  row.version += 1
  audit(state, ctx, 'delete', 'property', id, before, propertySummary(row))
  return { kind: 'none', status: 204, body: null }
}

function restoreObject(
  state: NativeRecordsState,
  object: NativeObject,
  id: string,
  ctx: NativeCommandContext,
): NativeRecordsResult {
  if (object === 'property') fail('not_found', 'RECORD_NOT_FOUND')
  const rows = softRows(state, object)
  const row = requireRow(rows, id)
  if (!row.deletedAt || row.mergedIntoId) fail('conflict', 'RECORD_NOT_RESTORABLE')
  const before = summary(state, object, row)
  row.deletedAt = null
  row.updatedAt = stamp(ctx)
  row.version += 1
  audit(state, ctx, 'restore', object, id, before, summary(state, object, row))
  return { kind: 'entity', status: 200, body: detail(state, object, id) }
}

function stageCommand(
  state: NativeRecordsState,
  command: Extract<NativeCommand, { type: 'stage' }>,
  ctx: NativeCommandContext,
): NativeRecordsResult {
  const pipeline = requireRow(state.pipelines, command.pipelineId)
  if (pipeline.deletedAt) fail('not_found', 'RECORD_NOT_FOUND')
  const now = stamp(ctx)
  if (command.op === 'create') {
    const body = command.body ?? {}
    const fields: Record<string, string> = {}
    const name = nameOf(body, 'name', fields)
    const position =
      Number.isInteger(body.position) && Number(body.position) >= 0
        ? Number(body.position)
        : state.stages.filter((stage) => stage.pipelineId === pipeline.id).length
    const kind = stageKindOf(body.kind, fields)
    const requiredFields = requiredFieldsOf(body.requiredFields, fields)
    throwFields(fields)
    const row: NativeStage = {
      id: allocate(ctx, 'stg'),
      pipelineId: pipeline.id,
      version: 1,
      name,
      position,
      ...(kind ? { kind } : {}),
      ...(requiredFields?.length ? { requiredFields } : {}),
      createdAt: now,
      updatedAt: now,
    }
    state.stages.push(row)
    audit(state, ctx, 'create', 'stage', row.id, null, {
      id: row.id,
      name,
      position,
      pipelineId: pipeline.id,
    })
    return {
      kind: 'entity',
      status: 201,
      body: {
        id: row.id,
        name: row.name,
        position: row.position,
        version: row.version,
        kind: row.kind ?? 'open',
        requiredFields: row.requiredFields ?? [],
        pipelineId: pipeline.id,
      },
    }
  }
  const row = state.stages.find(
    (stage) => stage.id === command.id && stage.pipelineId === pipeline.id,
  )
  if (!row) fail('not_found', 'RECORD_NOT_FOUND')
  if (command.op === 'delete') {
    if (state.deals.some((deal) => deal.stageId === row.id && !deal.deletedAt))
      fail('conflict', 'STAGE_IN_USE')
    const before = { id: row.id, name: row.name, position: row.position }
    state.stages = state.stages.filter((stage) => stage.id !== row.id)
    audit(state, ctx, 'delete', 'stage', row.id, before, null)
    return { kind: 'none', status: 204, body: null }
  }
  const body = command.body ?? {}
  const fields: Record<string, string> = {}
  versionOf(body, row.version, fields)
  if (fields.version) fail('conflict', 'VERSION_CONFLICT')
  const before = { id: row.id, name: row.name, position: row.position }
  if (body.name !== undefined) row.name = nameOf(body, 'name', fields)
  if (body.position !== undefined) {
    if (!Number.isInteger(body.position) || Number(body.position) < 0) fields.position = 'INVALID'
    else row.position = Number(body.position)
  }
  const kind = stageKindOf(body.kind, fields)
  const requiredFields = requiredFieldsOf(body.requiredFields, fields)
  throwFields(fields)
  // Deals already on the stage keep their place; the rule applies to the next move.
  if (requiredFields !== undefined) row.requiredFields = requiredFields
  if (kind && kind !== (row.kind ?? 'open')) {
    row.kind = kind
    // Deals already on the stage become closed or reopened with it, so they are saved again.
    for (const deal of state.deals) {
      if (deal.stageId !== row.id || deal.deletedAt) continue
      if (kind !== 'lost') deal.lostReason = null
      deal.version += 1
      deal.updatedAt = now
    }
  }
  row.version += 1
  row.updatedAt = now
  audit(state, ctx, 'update', 'stage', row.id, before, {
    id: row.id,
    name: row.name,
    position: row.position,
    kind: row.kind ?? 'open',
    requiredFields: row.requiredFields ?? [],
  })
  return {
    kind: 'entity',
    status: 200,
    body: {
      id: row.id,
      name: row.name,
      position: row.position,
      version: row.version,
      kind: row.kind ?? 'open',
      requiredFields: row.requiredFields ?? [],
      pipelineId: pipeline.id,
    },
  }
}

function associationCommand(
  state: NativeRecordsState,
  command: Extract<NativeCommand, { type: 'associate' }>,
  ctx: NativeCommandContext,
): NativeRecordsResult {
  if (command.op === 'list') {
    const query = command.query
    const items = state.associations.filter((link) => {
      if (!query) return true
      if (query.companyId && link.fromId !== query.companyId && link.toId !== query.companyId)
        return false
      if (query.contactId && link.fromId !== query.contactId && link.toId !== query.contactId)
        return false
      return true
    })
    return {
      kind: 'list',
      status: 200,
      body: { object: 'association', items, page: { limit: query?.limit ?? 50, nextCursor: null } },
    }
  }
  if (command.op === 'delete') {
    const row = state.associations.find((link) => link.id === command.id)
    if (!row) fail('not_found', 'RECORD_NOT_FOUND')
    state.associations = state.associations.filter((link) => link.id !== row.id)
    audit(state, ctx, 'delete', 'association', row.id, row, null)
    return { kind: 'none', status: 204, body: null }
  }
  const body = command.body ?? {}
  const fields: Record<string, string> = {}
  const type = (NATIVE_ASSOCIATION_TYPES as readonly string[]).includes(String(body.type))
    ? (body.type as NativeAssociationType)
    : null
  if (!type) fields.type = 'INVALID_TYPE'
  const fromObject = (NATIVE_RELATED as readonly string[]).includes(String(body.fromObject))
    ? (body.fromObject as NativeRelated)
    : null
  const toObject = (NATIVE_RELATED as readonly string[]).includes(String(body.toObject))
    ? (body.toObject as NativeRelated)
    : null
  const fromId = typeof body.fromId === 'string' && ID.test(body.fromId) ? body.fromId : ''
  const toId = typeof body.toId === 'string' && ID.test(body.toId) ? body.toId : ''
  if (!fromObject || !fromId) fields.fromId = 'INVALID_ID'
  if (!toObject || !toId) fields.toId = 'INVALID_ID'
  throwFields(fields)
  if (!present(state, fromObject!, fromId) || !present(state, toObject!, toId))
    fail('not_found', 'RECORD_NOT_FOUND')
  if (fromObject === toObject && fromId === toId)
    fail('validation', 'VALIDATION_FAILED', { toId: 'INVALID_ID' })
  const pairOk =
    (type === 'contact_company' &&
      ((fromObject === 'contact' && toObject === 'company') ||
        (fromObject === 'company' && toObject === 'contact'))) ||
    (type === 'contact_deal' &&
      ((fromObject === 'contact' && toObject === 'deal') ||
        (fromObject === 'deal' && toObject === 'contact'))) ||
    (type === 'company_deal' &&
      ((fromObject === 'company' && toObject === 'deal') ||
        (fromObject === 'deal' && toObject === 'company')))
  if (!pairOk) fail('validation', 'VALIDATION_FAILED', { type: 'INVALID_TYPE' })
  if (
    state.associations.some(
      (link) =>
        link.type === type &&
        ((link.fromId === fromId && link.toId === toId) ||
          (link.fromId === toId && link.toId === fromId)),
    )
  ) {
    fail('conflict', 'ASSOCIATION_EXISTS')
  }
  const row: NativeAssociation = {
    id: allocate(ctx, 'asc'),
    type: type!,
    fromObject: fromObject!,
    fromId,
    toObject: toObject!,
    toId,
    createdAt: stamp(ctx),
  }
  state.associations.push(row)
  audit(state, ctx, 'create', 'association', row.id, null, row)
  return { kind: 'entity', status: 201, body: row }
}

function present(state: NativeRecordsState, object: NativeRelated, id: string) {
  if (object === 'contact') return state.contacts.some((row) => row.id === id && !row.deletedAt)
  if (object === 'company') return state.companies.some((row) => row.id === id && !row.deletedAt)
  return state.deals.some((row) => row.id === id && !row.deletedAt)
}

export function duplicateGroups(state: NativeRecordsState, object: NativeRelated) {
  const buckets = new Map<string, string[]>()
  const add = (key: string | null, id: string) => {
    if (!key) return
    const list = buckets.get(key) ?? []
    list.push(id)
    buckets.set(key, list)
  }
  if (object === 'contact') {
    for (const row of state.contacts) {
      if (row.deletedAt) continue
      add(row.email ? `email:${row.email}` : null, row.id)
      add(phoneKey(row.phone), row.id)
    }
  } else if (object === 'company') {
    for (const row of state.companies)
      if (!row.deletedAt) add(row.domain ? `domain:${row.domain}` : null, row.id)
  } else {
    for (const row of state.deals) {
      if (row.deletedAt) continue
      add(`deal:${row.name.trim().toLowerCase()}|${row.pipelineId}|${row.companyId ?? ''}`, row.id)
    }
  }
  return [...buckets.entries()]
    .filter(([, ids]) => ids.length > 1)
    .map(([key, ids]) => ({ match: key.split(':')[0] ?? key, key, ids: [...ids].sort() }))
}

function phoneKey(phone: string | null) {
  if (!phone) return null
  const digits = phone.replace(/\D/g, '')
  return digits.length >= 6 ? `phone:${digits}` : null
}

export function deterministicMatch(
  object: NativeRelated,
  left: {
    email?: string | null
    phone?: string | null
    domain?: string | null
    name?: string
    pipelineId?: string
    companyId?: string | null
  },
  right: typeof left,
) {
  if (object === 'contact') {
    if (left.email && right.email && left.email === right.email) return 'email'
    const a = phoneKey(left.phone ?? null)
    const b = phoneKey(right.phone ?? null)
    if (a && a === b) return 'phone'
    return null
  }
  if (object === 'company') return left.domain && left.domain === right.domain ? 'domain' : null
  if (!left.name || !right.name || !left.pipelineId || left.pipelineId !== right.pipelineId)
    return null
  if ((left.companyId ?? '') !== (right.companyId ?? '')) return null
  return left.name.trim().toLowerCase() === right.name.trim().toLowerCase() ? 'deal' : null
}

function mergeObjects(
  state: NativeRecordsState,
  object: NativeRelated,
  targetId: string,
  body: Record<string, unknown>,
  ctx: NativeCommandContext,
): NativeRecordsResult {
  const sourceId = typeof body.sourceId === 'string' ? body.sourceId : ''
  if (!ID.test(sourceId) || sourceId === targetId)
    fail('validation', 'VALIDATION_FAILED', { sourceId: 'INVALID_ID' })
  const target =
    object === 'contact'
      ? requireRow(state.contacts, targetId)
      : object === 'company'
        ? requireRow(state.companies, targetId)
        : requireRow(state.deals, targetId)
  const source =
    object === 'contact'
      ? requireRow(state.contacts, sourceId)
      : object === 'company'
        ? requireRow(state.companies, sourceId)
        : requireRow(state.deals, sourceId)
  if (target.deletedAt || source.deletedAt) fail('not_found', 'RECORD_NOT_FOUND')
  const match = deterministicMatch(object, target, source)
  if (!match) fail('conflict', 'MERGE_NOT_DETERMINISTIC')
  const now = stamp(ctx)
  const before = summary(state, object, target)
  if (object === 'contact') mergeContact(state, target as NativeContact, source as NativeContact)
  if (object === 'company') mergeCompany(state, target as NativeCompany, source as NativeCompany)
  if (object === 'deal') mergeDeal(state, target as NativeDeal, source as NativeDeal)
  retarget(state, object, sourceId, targetId)
  source.deletedAt = now
  source.mergedIntoId = targetId
  source.updatedAt = now
  source.version += 1
  target.version += 1
  target.updatedAt = now
  state.merges.push({
    id: allocate(ctx, 'mrg'),
    object,
    targetId,
    sourceId,
    match,
    actorId: ctx.actorId,
    at: now,
  })
  audit(state, ctx, 'merge', object, targetId, before, {
    ...summary(state, object, target),
    sourceId,
    match,
  })
  audit(state, ctx, 'delete', object, sourceId, summary(state, object, source), {
    mergedIntoId: targetId,
  })
  return { kind: 'entity', status: 200, body: detail(state, object, targetId) }
}

function mergeContact(state: NativeRecordsState, target: NativeContact, source: NativeContact) {
  target.email ??= source.email
  target.phone ??= source.phone
  target.ownerId ??= source.ownerId
  target.companyId ??= source.companyId
  target.tags = [...new Set([...target.tags, ...source.tags])]
  copyValues(state, 'contact', source.id, target.id)
}

function mergeCompany(state: NativeRecordsState, target: NativeCompany, source: NativeCompany) {
  target.domain ??= source.domain
  target.ownerId ??= source.ownerId
  target.tags = [...new Set([...target.tags, ...source.tags])]
  copyValues(state, 'company', source.id, target.id)
  for (const contact of state.contacts)
    if (contact.companyId === source.id) contact.companyId = target.id
  for (const deal of state.deals) if (deal.companyId === source.id) deal.companyId = target.id
}

function mergeDeal(state: NativeRecordsState, target: NativeDeal, source: NativeDeal) {
  if (target.amountMinor === null && source.amountMinor !== null) {
    target.amountMinor = source.amountMinor
    target.currency = source.currency
  }
  target.ownerId ??= source.ownerId
  target.contactId ??= source.contactId
  target.closeDate ??= source.closeDate
  target.tags = [...new Set([...target.tags, ...source.tags])]
  copyValues(state, 'deal', source.id, target.id)
}

function copyValues(
  state: NativeRecordsState,
  object: NativeRelated,
  sourceId: string,
  targetId: string,
) {
  for (const value of state.values.filter(
    (item) => item.recordObject === object && item.recordId === sourceId,
  )) {
    if (
      state.values.some(
        (item) =>
          item.recordObject === object &&
          item.recordId === targetId &&
          item.definitionId === value.definitionId,
      )
    )
      continue
    state.values.push({ ...value, recordId: targetId })
  }
}

function retarget(
  state: NativeRecordsState,
  object: NativeRelated,
  sourceId: string,
  targetId: string,
) {
  state.associations = state.associations.flatMap((link) => {
    const next = { ...link }
    if (next.fromObject === object && next.fromId === sourceId) {
      next.fromObject = object
      next.fromId = targetId
    }
    if (next.toObject === object && next.toId === sourceId) {
      next.toObject = object
      next.toId = targetId
    }
    if (next.fromId === next.toId && next.fromObject === next.toObject) return []
    const duplicate = state.associations.some(
      (other) =>
        other.id !== link.id &&
        other.type === next.type &&
        ((other.fromId === next.fromId && other.toId === next.toId) ||
          (other.fromId === next.toId && other.toId === next.fromId)),
    )
    return duplicate ? [] : [next]
  })
}

function viewCommand(
  state: NativeRecordsState,
  command: Extract<NativeCommand, { type: 'views' }>,
  ctx: NativeCommandContext,
): NativeRecordsResult {
  if (command.op === 'list') {
    const items = state.views.filter(
      (view) =>
        (command.object ? view.object === command.object : true) &&
        (view.visibility === 'shared' || view.ownerId === ctx.actorId),
    )
    return { kind: 'entity', status: 200, body: { object: 'view', items: items.map(viewDto) } }
  }
  if (command.op === 'get') {
    const view = visibleView(state, command.id ?? '', ctx.actorId)
    return { kind: 'entity', status: 200, body: viewDto(view) }
  }
  if (command.op === 'delete') {
    const view = visibleView(state, command.id ?? '', ctx.actorId)
    if (view.visibility === 'personal' && view.ownerId !== ctx.actorId)
      fail('not_found', 'RECORD_NOT_FOUND')
    state.views = state.views.filter((item) => item.id !== view.id)
    audit(state, ctx, 'delete', 'view', view.id, viewDto(view), null)
    return { kind: 'none', status: 204, body: null }
  }
  const body = command.body ?? {}
  if (command.op === 'create') {
    const fields: Record<string, string> = {}
    const name = nameOf(body, 'name', fields)
    const object = (NATIVE_OBJECTS as readonly string[]).includes(String(body.object))
      ? (body.object as NativeObject)
      : null
    if (!object) fields.object = 'INVALID'
    const visibility =
      body.visibility === 'shared' || body.visibility === 'personal' ? body.visibility : null
    if (!visibility) fields.visibility = 'INVALID'
    const filters = filtersOf(body.filters, fields)
    const sort =
      typeof body.sort === 'string' && object && sortsFor(object).includes(body.sort)
        ? body.sort
        : '-updatedAt'
    const layout = (NATIVE_LAYOUTS as readonly string[]).includes(String(body.layout))
      ? (body.layout as NativeLayout)
      : 'list'
    if (layout === 'board' && object !== 'deal') fields.layout = 'INVALID'
    const columns =
      Array.isArray(body.columns) &&
      body.columns.every((column) => typeof column === 'string' && KEY.test(column))
        ? (body.columns as string[])
        : []
    throwFields(fields)
    const now = stamp(ctx)
    const view: NativeSavedView = {
      id: allocate(ctx, 'view'),
      version: 1,
      object: object!,
      name,
      ownerId: ctx.actorId,
      visibility: visibility!,
      filters,
      sort,
      layout,
      columns,
      createdAt: now,
      updatedAt: now,
    }
    state.views.push(view)
    audit(state, ctx, 'create', 'view', view.id, null, viewDto(view))
    return { kind: 'entity', status: 201, body: viewDto(view) }
  }
  const view = visibleView(state, command.id ?? '', ctx.actorId)
  if (view.visibility === 'personal' && view.ownerId !== ctx.actorId)
    fail('not_found', 'RECORD_NOT_FOUND')
  const fields: Record<string, string> = {}
  versionOf(body, view.version, fields)
  if (fields.version) fail('conflict', 'VERSION_CONFLICT')
  const before = viewDto(view)
  if (body.name !== undefined) view.name = nameOf(body, 'name', fields)
  if (body.visibility !== undefined) {
    if (body.visibility !== 'personal' && body.visibility !== 'shared')
      fields.visibility = 'INVALID'
    else view.visibility = body.visibility
  }
  if (body.filters !== undefined) view.filters = filtersOf(body.filters, fields)
  if (typeof body.sort === 'string' && sortsFor(view.object).includes(body.sort))
    view.sort = body.sort
  if (
    body.layout !== undefined &&
    (NATIVE_LAYOUTS as readonly string[]).includes(String(body.layout))
  ) {
    const layout = body.layout as NativeLayout
    if (layout === 'board' && view.object !== 'deal') fields.layout = 'INVALID'
    else view.layout = layout
  }
  if (Array.isArray(body.columns))
    view.columns = body.columns.filter(
      (column) => typeof column === 'string' && KEY.test(column),
    ) as string[]
  throwFields(fields)
  view.version += 1
  view.updatedAt = stamp(ctx)
  audit(state, ctx, 'update', 'view', view.id, before, viewDto(view))
  return { kind: 'entity', status: 200, body: viewDto(view) }
}

function visibleView(state: NativeRecordsState, id: string, actorId: string) {
  const view = state.views.find((item) => item.id === id)
  if (!view || (view.visibility === 'personal' && view.ownerId !== actorId))
    fail('not_found', 'RECORD_NOT_FOUND')
  return view
}

function filtersOf(value: unknown, fields: Record<string, string>): NativeViewFilters {
  const source = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  if (value !== undefined && (typeof value !== 'object' || !value)) fields.filters = 'INVALID'
  const idOrNull = (key: string) => {
    const raw = source[key]
    if (raw === undefined || raw === null || raw === '') return null
    if (typeof raw !== 'string' || !ID.test(raw)) {
      fields[key] = 'INVALID_ID'
      return null
    }
    return raw
  }
  return {
    q: typeof source.q === 'string' ? source.q.slice(0, 200) : '',
    ownerId: idOrNull('ownerId'),
    pipelineId: idOrNull('pipelineId'),
    stageId: idOrNull('stageId'),
    companyId: idOrNull('companyId'),
    contactId: idOrNull('contactId'),
    tag: typeof source.tag === 'string' && TAG.test(source.tag) ? source.tag : null,
    archived: source.archived === true || source.archived === false ? source.archived : null,
  }
}

function viewDto(view: NativeSavedView) {
  return {
    object: 'view' as const,
    id: view.id,
    version: view.version,
    targetObject: view.object,
    name: view.name,
    ownerId: view.ownerId,
    visibility: view.visibility,
    filters: view.filters,
    sort: view.sort,
    layout: view.layout,
    columns: view.columns,
    updatedAt: view.updatedAt,
  }
}

function listAudit(
  state: NativeRecordsState,
  object: NativeObject,
  id: string,
  query: NativeListQuery,
): NativeRecordsResult {
  const rows: Array<{ id: string }> =
    object === 'contact'
      ? state.contacts
      : object === 'company'
        ? state.companies
        : object === 'deal'
          ? state.deals
          : object === 'pipeline'
            ? state.pipelines
            : state.properties
  requireRow(rows, id)
  const events = state.audit
    .filter((event) => event.object === object && event.objectId === id)
    .map(auditDto)
  return {
    kind: 'list',
    status: 200,
    body: { object: 'audit', items: events, page: { limit: query.limit, nextCursor: null } },
  }
}

/** Deal amounts are never revenue. This helper exists so a caller cannot accidentally add them. */
export function dealAmountIsRevenue(): false {
  return false
}

export type NativeFunnelQuery = {
  /** One pipeline, or every live pipeline when null. */
  pipelineId: string | null
  /** Deals created in [from, to); null = no bound. ISO timestamps. */
  from: string | null
  to: string | null
  ownerId: string | null
  source: string | null
}

type MoneyByCurrency = Array<{ currency: string; amountMinor: number }>

export type NativeFunnelStage = {
  stageId: string
  name: string
  kind: NativeStageKind
  /** Deals sitting on this stage now. */
  current: { count: number; amounts: MoneyByCurrency }
  /** Deals that got to this stage or further (open stages only; won/lost are outcomes). */
  reached: number | null
  /** reached / reached on the previous open stage; null when the previous one had none. */
  conversionFromPrevious: number | null
  /** reached / deals that entered the pipeline; null when none entered. */
  conversionFromStart: number | null
}

export type NativeFunnelPipeline = {
  pipelineId: string
  name: string
  entered: number
  stages: NativeFunnelStage[]
  won: { count: number; amounts: MoneyByCurrency }
  lost: {
    count: number
    amounts: MoneyByCurrency
    reasons: Array<{ reason: string; count: number }>
  }
  open: { count: number; amounts: MoneyByCurrency }
  /** won / (won + lost); null while nothing is closed. */
  winRate: number | null
}

const ratio = (part: number, whole: number) =>
  whole > 0 ? Math.round((part / whole) * 10_000) / 10_000 : null

function addMoney(target: Map<string, number>, deal: NativeDeal) {
  if (deal.amountMinor === null || !deal.currency) return
  target.set(deal.currency, (target.get(deal.currency) ?? 0) + deal.amountMinor)
}

function money(map: Map<string, number>): MoneyByCurrency {
  return [...map]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([currency, amountMinor]) => ({ currency, amountMinor }))
}

/**
 * The sales funnel of AERA's own CRM. A deal has reached every open stage it was ever on (from the
 * deal history) and every open stage before the furthest of them: deals often skip a step. A won
 * deal has passed all open stages. Amounts are deal values, never payments.
 */
export function nativeFunnel(
  state: NativeRecordsState,
  query: NativeFunnelQuery,
): { pipelines: NativeFunnelPipeline[] } {
  const seen = new Map<string, Set<string>>()
  for (const event of state.audit) {
    if (event.object !== 'deal') continue
    const set = seen.get(event.objectId) ?? new Set<string>()
    for (const side of [event.before, event.after]) {
      const stageId = (side as { stageId?: unknown } | null)?.stageId
      if (typeof stageId === 'string') set.add(stageId)
    }
    seen.set(event.objectId, set)
  }
  const source = query.source?.trim().toLowerCase() || null
  const deals = state.deals.filter(
    (deal) =>
      !deal.deletedAt &&
      !deal.mergedIntoId &&
      (!query.from || deal.createdAt >= query.from) &&
      (!query.to || deal.createdAt < query.to) &&
      (!query.ownerId || deal.ownerId === query.ownerId) &&
      (!source || (deal.source ?? '').trim().toLowerCase() === source),
  )
  const pipelines = state.pipelines.filter(
    (pipeline) =>
      !pipeline.deletedAt &&
      (query.pipelineId ? pipeline.id === query.pipelineId : !pipeline.archived),
  )
  return {
    pipelines: pipelines.map((pipeline) => {
      const stages = state.stages
        .filter((stage) => stage.pipelineId === pipeline.id)
        .sort((a, b) => a.position - b.position)
      const kindOf = new Map(stages.map((stage) => [stage.id, stage.kind ?? 'open']))
      const openStages = stages.filter((stage) => (stage.kind ?? 'open') === 'open')
      const openIndex = new Map(openStages.map((stage, index) => [stage.id, index]))
      const inPipeline = deals.filter((deal) => deal.pipelineId === pipeline.id)
      const reached = openStages.map(() => 0)
      const current = new Map(
        stages.map((stage) => [stage.id, { count: 0, money: new Map<string, number>() }]),
      )
      const won = { count: 0, money: new Map<string, number>() }
      const lost = {
        count: 0,
        money: new Map<string, number>(),
        reasons: new Map<string, number>(),
      }
      const open = { count: 0, money: new Map<string, number>() }
      for (const deal of inPipeline) {
        const kind = kindOf.get(deal.stageId) ?? 'open'
        const slot = current.get(deal.stageId)
        if (slot) {
          slot.count += 1
          addMoney(slot.money, deal)
        }
        if (kind === 'won') {
          won.count += 1
          addMoney(won.money, deal)
        } else if (kind === 'lost') {
          lost.count += 1
          addMoney(lost.money, deal)
          const reason = deal.lostReason?.trim()
          if (reason) lost.reasons.set(reason, (lost.reasons.get(reason) ?? 0) + 1)
        } else {
          open.count += 1
          addMoney(open.money, deal)
        }
        let furthest = -1
        if (kind === 'won') furthest = openStages.length - 1
        for (const stageId of [deal.stageId, ...(seen.get(deal.id) ?? [])]) {
          const index = openIndex.get(stageId)
          if (index !== undefined && index > furthest) furthest = index
        }
        // A deal lost or won without any recorded open stage still entered at the first one.
        if (furthest < 0) furthest = 0
        for (let index = 0; index <= furthest && index < reached.length; index += 1)
          reached[index] = (reached[index] ?? 0) + 1
      }
      const entered = inPipeline.length
      return {
        pipelineId: pipeline.id,
        name: pipeline.name,
        entered,
        stages: stages.map((stage) => {
          const kind = stage.kind ?? 'open'
          const index = openIndex.get(stage.id)
          const here = current.get(stage.id)!
          const reach = index === undefined ? null : reached[index]!
          const previous = index === undefined || index === 0 ? null : reached[index - 1]!
          return {
            stageId: stage.id,
            name: stage.name,
            kind,
            current: { count: here.count, amounts: money(here.money) },
            reached: reach,
            conversionFromPrevious:
              reach === null
                ? null
                : index === 0
                  ? ratio(reach, entered)
                  : ratio(reach, previous ?? 0),
            conversionFromStart: reach === null ? null : ratio(reach, entered),
          }
        }),
        won: { count: won.count, amounts: money(won.money) },
        lost: {
          count: lost.count,
          amounts: money(lost.money),
          reasons: [...lost.reasons]
            .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
            .slice(0, 10)
            .map(([reason, count]) => ({ reason, count })),
        },
        open: { count: open.count, amounts: money(open.money) },
        winRate: ratio(won.count, won.count + lost.count),
      }
    }),
  }
}
