import {
  buildEnvelope,
  ConnectorError,
  defineConnector,
  presentFieldsOf,
  readString,
  sha256,
  stableStringify,
  type ConnectorContext,
  type ConnectorDefinition,
  type EntityRef,
  type NormalizedEnvelope,
  type RawConnectorEvent,
  type SyncBatch,
} from '@aera/connector-sdk'
import { defineCapabilities } from '@aera/domain'
import { connectorErrorFromHttp, type RestTransport } from './connector'
import { DEFAULT_EGRESS_POLICY, type EgressPolicy } from './egress'
import { safeGetJson, type JsonResponse } from './http'

export const SEMBLE_CONNECTOR_KEY = 'semble'
export const SEMBLE_CONNECTOR_VERSION = '1.0.0'
export const SEMBLE_ENDPOINTS = {
  production: 'https://open.semble.io/graphql',
  sandbox: 'https://open.sandbox.semble.io/graphql',
} as const

export type SembleEnvironment = keyof typeof SEMBLE_ENDPOINTS
export type SembleConfig = {
  environment: SembleEnvironment
  pageSize: number
}

const REQUEST_TIMEOUT_MS = 20_000
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024
const MAX_WATERMARK_IDS = 500

export function parseSembleConfig(
  input: Readonly<Record<string, unknown>>,
): { ok: true; value: SembleConfig } | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {}
  const environment = input['environment'] ?? 'production'
  if (environment !== 'production' && environment !== 'sandbox') errors['environment'] = 'INVALID'
  const rawPageSize = input['pageSize'] ?? 100
  if (
    typeof rawPageSize !== 'number' ||
    !Number.isInteger(rawPageSize) ||
    rawPageSize < 1 ||
    rawPageSize > 100
  )
    errors['pageSize'] = 'INVALID'
  return Object.keys(errors).length
    ? { ok: false, errors }
    : {
        ok: true,
        value: {
          environment: environment as SembleEnvironment,
          pageSize: rawPageSize as number,
        },
      }
}

export const SEMBLE_CAPABILITIES = defineCapabilities({
  patients: true,
  practitioners: true,
  locations: true,
  services: true,
  appointments: true,
  payments: false,
  invoices: false,
  verifiedRevenue: false,
  expectedValue: false,
  polling: true,
  historicalSync: true,
  incrementalSync: true,
  customStatuses: true,
  webhooks: false,
})

/** Fixed GraphQL documents: no user-provided query text is ever accepted. */
export const SEMBLE_PRACTICE_QUERY = `query AeraSemblePractice {
  practice {
    id
    timezone
    locations { id groupId name }
    appointmentTypes { id title }
  }
}`

export const SEMBLE_USERS_QUERY = `query AeraSembleUsers($pagination: Pagination, $options: UsersQueryOptions) {
  users(pagination: $pagination, options: $options) {
    data { id fullName isDoctor role deleted createdAt updatedAt }
    pageInfo { page pageSize hasMore }
  }
}`

export const SEMBLE_PRODUCTS_QUERY = `query AeraSembleProducts($cursorPagination: CursorPagination, $options: QueryOptions) {
  products(cursorPagination: $cursorPagination, options: $options) {
    data { id status productType itemCode name createdAt updatedAt }
    pageInfo { pageSize hasMore }
  }
}`

export const SEMBLE_BOOKINGS_QUERY = `query AeraSembleBookings($dateRange: DateRange, $pagination: Pagination, $options: QueryOptions) {
  bookings(dateRange: $dateRange, pagination: $pagination, options: $options) {
    data {
      id
      deleted
      patientId
      start
      end
      status
      createdAt
      updatedAt
      doctor { id }
      location { id }
      appointment { id }
    }
    pageInfo { page pageSize hasMore }
  }
}`

type SembleResource = 'practice' | 'users' | 'products' | 'bookings'
type DeltaResource = Exclude<SembleResource, 'practice'>
type ScanMode = 'initial' | 'incremental' | 'reconcile'
type Watermark = { at: string; ids: string[] }
type ScanState = {
  v: 1
  mode: ScanMode
  r: number
  page: number
  productCursor: string | null
  resources: SembleResource[]
  upper: string
  refDay?: string
  hw: Partial<Record<DeltaResource, Watermark>>
  pending: Partial<Record<DeltaResource, Watermark>>
}

const FULL_RESOURCES: SembleResource[] = ['practice', 'users', 'products', 'bookings']
const DELTA_RESOURCES: SembleResource[] = ['users', 'products', 'bookings']

function iso(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString()
}

function utcDay(value: Date): string {
  return value.toISOString().slice(0, 10)
}

function fresh(
  mode: ScanMode,
  now: Date,
  hw: Partial<Record<DeltaResource, Watermark>> = {},
  refDay?: string,
): ScanState {
  const today = utcDay(now)
  return {
    v: 1,
    mode,
    r: 0,
    page: 1,
    productCursor: null,
    resources:
      mode === 'incremental' && refDay === today ? [...DELTA_RESOURCES] : [...FULL_RESOURCES],
    upper: now.toISOString(),
    ...(refDay ? { refDay } : {}),
    hw,
    pending: {},
  }
}

function parseState(cursor: string): ScanState {
  try {
    const state = JSON.parse(cursor) as ScanState
    if (
      state?.v !== 1 ||
      !['initial', 'incremental', 'reconcile'].includes(state.mode) ||
      typeof state.r !== 'number' ||
      !Number.isInteger(state.r) ||
      state.r < 0 ||
      typeof state.page !== 'number' ||
      !Number.isInteger(state.page) ||
      state.page < 1 ||
      (state.productCursor !== null && typeof state.productCursor !== 'string') ||
      !Array.isArray(state.resources) ||
      !state.resources.every((resource) => FULL_RESOURCES.includes(resource)) ||
      !iso(state.upper) ||
      !state.hw ||
      !state.pending
    )
      throw new Error('invalid')
    return state
  } catch {
    throw new ConnectorError('SYNC_CURSOR_INVALID', 'Semble sync cursor could not be decoded')
  }
}

function incrementalState(cursor: string | null, now: Date): ScanState {
  if (!cursor) return fresh('incremental', now)
  const state = parseState(cursor)
  if (state.mode === 'reconcile')
    throw new ConnectorError('SYNC_CURSOR_INVALID', 'Semble reconciliation cursor used for sync')
  if (state.r >= state.resources.length) return fresh('incremental', now, state.hw, state.refDay)
  return state
}

function reconciliationState(cursor: string | null, now: Date): ScanState {
  if (!cursor) return fresh('reconcile', now)
  const state = parseState(cursor)
  if (state.mode !== 'reconcile')
    throw new ConnectorError('SYNC_CURSOR_INVALID', 'Semble sync cursor used for reconciliation')
  return state.r >= state.resources.length ? fresh('reconcile', now) : state
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function stringOf(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function boolOf(record: Record<string, unknown>, key: string): boolean | undefined {
  const value = record[key]
  return typeof value === 'boolean' ? value : undefined
}

function nestedId(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return isRecord(value) ? stringOf(value, 'id') : undefined
}

function retryAfterSeconds(response: JsonResponse): number {
  const raw = String(response.headers['retry-after'] ?? '')
  if (/^\d+$/.test(raw)) return Math.min(3_600, Math.max(1, Number(raw)))
  const parsed = Date.parse(raw)
  if (!Number.isNaN(parsed))
    return Math.min(3_600, Math.max(1, Math.ceil((parsed - Date.now()) / 1_000)))
  return 60
}

function httpError(response: JsonResponse): ConnectorError {
  if (response.status === 401)
    return new ConnectorError('AUTH_INVALID', 'Semble rejected the API token')
  if (response.status === 403)
    return new ConnectorError('AUTH_SCOPE_MISSING', 'Semble API token lacks permission')
  if (response.status === 429)
    return new ConnectorError('RATE_LIMITED', 'Semble rate limit reached', {
      retryAfterSeconds: retryAfterSeconds(response),
    })
  if (response.status === 400 || response.status === 404 || response.status === 422)
    return new ConnectorError('PROVIDER_SCHEMA_CHANGED', `Semble GraphQL HTTP ${response.status}`)
  if (response.status >= 500)
    return new ConnectorError('PROVIDER_UNAVAILABLE', `Semble GraphQL HTTP ${response.status}`)
  return new ConnectorError('VALIDATION_FAILED', `Semble GraphQL HTTP ${response.status}`)
}

function graphQlError(errors: unknown[]): ConnectorError {
  const first = errors.find(isRecord)
  const message = first ? String(first['message'] ?? '') : ''
  const extensions = first && isRecord(first['extensions']) ? first['extensions'] : undefined
  const code = String(extensions?.['code'] ?? '').toUpperCase()
  const lower = message.toLowerCase()
  if (
    lower.includes('revoked') ||
    lower.includes('disabled') ||
    code === 'TOKEN_REVOKED' ||
    code === 'TOKEN_DISABLED'
  )
    return new ConnectorError('AUTH_REVOKED', 'Semble API token was revoked or disabled')
  if (lower.includes('session expired') || lower.includes('token expired') || code === 'TOKEN_EXPIRED')
    return new ConnectorError('AUTH_EXPIRED', 'Semble API token expired or belongs to another environment')
  if (
    lower.includes('permission') ||
    lower.includes('forbidden') ||
    code === 'FORBIDDEN' ||
    code === 'PERMISSION_DENIED'
  )
    return new ConnectorError('AUTH_SCOPE_MISSING', 'Semble API token lacks permission')
  if (
    lower.includes('unauth') ||
    lower.includes('invalid token') ||
    code === 'UNAUTHENTICATED' ||
    code === 'INVALID_TOKEN'
  )
    return new ConnectorError('AUTH_INVALID', 'Semble rejected the API token')
  if (lower.includes('rate') || code === 'RATE_LIMITED' || code === 'TOO_MANY_REQUESTS')
    return new ConnectorError('RATE_LIMITED', 'Semble rate limit reached', { retryAfterSeconds: 60 })
  if (code === 'INTERNAL_SERVER_ERROR' || lower.includes('internal server'))
    return new ConnectorError('PROVIDER_UNAVAILABLE', 'Semble GraphQL provider error')
  return new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Semble GraphQL operation failed')
}

function graphQlData(body: unknown): Record<string, unknown> {
  if (!isRecord(body))
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Semble GraphQL response is not an object')
  const errors = body['errors']
  if (Array.isArray(errors) && errors.length > 0) throw graphQlError(errors)
  const data = body['data']
  if (!isRecord(data))
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Semble GraphQL response has no data object')
  return data
}

export type SembleTransport = RestTransport

type SembleClient = {
  execute(query: string, variables?: Record<string, unknown>): Promise<Record<string, unknown>>
}

function createClient(
  ctx: ConnectorContext,
  config: SembleConfig,
  transport: SembleTransport,
  policy: EgressPolicy,
): SembleClient {
  const token = ctx.credentials['token']?.trim() ?? ''
  if (!token || token.length > 4_096 || /[\r\n\u0000-\u001f\u007f]/.test(token))
    throw new ConnectorError('AUTH_INVALID', 'Semble API token is missing or malformed')
  const endpoint = new URL(SEMBLE_ENDPOINTS[config.environment])
  return {
    async execute(query, variables = {}) {
      try {
        const response = await transport({
          url: endpoint,
          method: 'POST',
          contentType: 'json',
          body: JSON.stringify({ query, variables }),
          headers: {
            Accept: 'application/json',
            'x-token': token,
            'User-Agent': `AERA-Semble-Connector/${SEMBLE_CONNECTOR_VERSION}`,
          },
          policy,
          timeoutMs: REQUEST_TIMEOUT_MS,
          maxBytes: MAX_RESPONSE_BYTES,
        })
        if (response.status < 200 || response.status >= 300) throw httpError(response)
        return graphQlData(response.body)
      } catch (error) {
        throw connectorErrorFromHttp(error)
      }
    },
  }
}

function pageResult(
  data: Record<string, unknown>,
  key: 'users' | 'products' | 'bookings',
): { records: Record<string, unknown>[]; hasMore: boolean } {
  const collection = data[key]
  if (!isRecord(collection) || !Array.isArray(collection['data']) || !isRecord(collection['pageInfo']))
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', `Semble ${key} collection shape changed`)
  const raw = collection['data']
  const records = raw.filter(isRecord)
  if (records.length !== raw.length)
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', `Semble ${key} contains an invalid row`)
  const hasMore = collection['pageInfo']['hasMore']
  if (typeof hasMore !== 'boolean')
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', `Semble ${key} pageInfo is invalid`)
  return { records, hasMore }
}

function practiceEvents(
  data: Record<string, unknown>,
  ctx: ConnectorContext,
): RawConnectorEvent[] {
  const practice = data['practice']
  if (!isRecord(practice) || !stringOf(practice, 'id'))
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Semble practice response is invalid')
  const events: RawConnectorEvent[] = []
  const locations = Array.isArray(practice['locations']) ? practice['locations'].filter(isRecord) : []
  for (const location of locations) {
    const id = stringOf(location, 'id')
    if (!id) continue
    const name = stringOf(location, 'name')
    const groupId = stringOf(location, 'groupId')
    const payload: Record<string, unknown> = {
      id,
      ...(groupId ? { group_id: groupId } : {}),
      ...(name ? { label: name.slice(0, 160) } : {}),
    }
    events.push({
      providerEntityType: 'practice_location',
      providerEntityId: id,
      eventType: 'snapshot',
      occurredAt: ctx.now().toISOString(),
      providerVersion: `sha256:${sha256(stableStringify(payload))}`,
      payload,
    })
  }
  const appointmentTypes = Array.isArray(practice['appointmentTypes'])
    ? practice['appointmentTypes'].filter(isRecord)
    : []
  for (const appointmentType of appointmentTypes) {
    const id = stringOf(appointmentType, 'id')
    if (!id) continue
    const title = stringOf(appointmentType, 'title')
    const payload: Record<string, unknown> = {
      id,
      ...(title ? { label: title.slice(0, 160) } : {}),
    }
    events.push({
      providerEntityType: 'appointment_type',
      providerEntityId: id,
      eventType: 'snapshot',
      occurredAt: ctx.now().toISOString(),
      providerVersion: `sha256:${sha256(stableStringify(payload))}`,
      payload,
    })
  }
  return events
}

function userEvent(record: Record<string, unknown>, ctx: ConnectorContext): RawConnectorEvent | null {
  const id = stringOf(record, 'id')
  if (!id) return null
  const label = stringOf(record, 'fullName')
  const role = stringOf(record, 'role')
  const updatedAt = iso(record['updatedAt'])
  const createdAt = iso(record['createdAt'])
  const deleted = boolOf(record, 'deleted') === true
  const payload: Record<string, unknown> = {
    id,
    ...(label ? { label: label.slice(0, 160) } : {}),
    ...(role ? { role: role.slice(0, 80) } : {}),
    ...(typeof record['isDoctor'] === 'boolean' ? { is_doctor: record['isDoctor'] } : {}),
    deleted,
    ...(createdAt ? { created_at: createdAt } : {}),
    ...(updatedAt ? { updated_at: updatedAt } : {}),
  }
  return {
    providerEntityType: 'user',
    providerEntityId: id,
    eventType: deleted ? 'deleted' : createdAt && updatedAt === createdAt ? 'created' : 'updated',
    occurredAt: updatedAt ?? createdAt ?? ctx.now().toISOString(),
    providerVersion: updatedAt ?? `sha256:${sha256(stableStringify(payload))}`,
    payload,
  }
}

function productEvent(record: Record<string, unknown>, ctx: ConnectorContext): RawConnectorEvent | null {
  const id = stringOf(record, 'id')
  if (!id) return null
  const name = stringOf(record, 'name')
  const itemCode = stringOf(record, 'itemCode')
  const status = stringOf(record, 'status')
  const productType = stringOf(record, 'productType')
  const updatedAt = iso(record['updatedAt'])
  const createdAt = iso(record['createdAt'])
  const payload: Record<string, unknown> = {
    id,
    ...(name ? { label: name.slice(0, 160) } : {}),
    ...(itemCode ? { item_code: itemCode.slice(0, 120) } : {}),
    ...(status ? { status: status.slice(0, 80) } : {}),
    ...(productType ? { product_type: productType.slice(0, 80) } : {}),
    ...(createdAt ? { created_at: createdAt } : {}),
    ...(updatedAt ? { updated_at: updatedAt } : {}),
  }
  return {
    providerEntityType: 'product',
    providerEntityId: id,
    eventType: createdAt && updatedAt === createdAt ? 'created' : 'updated',
    occurredAt: updatedAt ?? createdAt ?? ctx.now().toISOString(),
    providerVersion: updatedAt ?? `sha256:${sha256(stableStringify(payload))}`,
    payload,
  }
}

function bookingEvents(record: Record<string, unknown>, ctx: ConnectorContext): RawConnectorEvent[] {
  const id = stringOf(record, 'id')
  if (!id) return []
  const patientId = stringOf(record, 'patientId')
  const doctorId = nestedId(record, 'doctor')
  const locationId = nestedId(record, 'location')
  const appointmentTypeId = nestedId(record, 'appointment')
  const start = iso(record['start'])
  const end = iso(record['end'])
  const createdAt = iso(record['createdAt'])
  const updatedAt = iso(record['updatedAt'])
  const status = stringOf(record, 'status')
  const deleted = boolOf(record, 'deleted') === true
  const payload: Record<string, unknown> = {
    id,
    deleted,
    ...(patientId ? { patient_id: patientId } : {}),
    ...(doctorId ? { doctor_id: doctorId } : {}),
    ...(locationId ? { location_id: locationId } : {}),
    ...(appointmentTypeId ? { appointment_type_id: appointmentTypeId } : {}),
    ...(start ? { starts_at: start } : {}),
    ...(end ? { ends_at: end } : {}),
    ...(status ? { status: status.slice(0, 80) } : {}),
    ...(createdAt ? { created_at: createdAt } : {}),
    ...(updatedAt ? { updated_at: updatedAt } : {}),
  }
  const booking: RawConnectorEvent = {
    providerEntityType: 'booking',
    providerEntityId: id,
    eventType: deleted ? 'deleted' : createdAt && updatedAt === createdAt ? 'created' : 'updated',
    occurredAt: updatedAt ?? start ?? createdAt ?? ctx.now().toISOString(),
    providerVersion: updatedAt ?? `sha256:${sha256(stableStringify(payload))}`,
    payload,
  }
  return patientId
    ? [
        {
          providerEntityType: 'patient_ref',
          providerEntityId: patientId,
          eventType: 'snapshot',
          occurredAt: updatedAt ?? createdAt ?? ctx.now().toISOString(),
          providerVersion: 'patient-ref-v1',
          payload: { id: patientId },
        },
        booking,
      ]
    : [booking]
}

function updatedAtOf(record: Record<string, unknown>): string | undefined {
  return iso(record['updatedAt'])
}

function overlapIso(value: string): string {
  const parsed = Date.parse(value)
  if (Number.isNaN(parsed)) throw new ConnectorError('SYNC_CURSOR_INVALID', 'Semble watermark is invalid')
  return new Date(Math.max(0, parsed - 1_000)).toISOString()
}

function optionsFor(state: ScanState, resource: DeltaResource): Record<string, unknown> {
  if (state.mode === 'reconcile')
    return resource === 'products' ? {} : { includeDeleted: true }
  const watermark = state.hw[resource]
  const updatedAt: Record<string, string> = { end: state.upper }
  if (watermark) updatedAt['start'] = overlapIso(watermark.at)
  return resource === 'products' ? { updatedAt } : { includeDeleted: true, updatedAt }
}

function skipByWatermark(
  state: ScanState,
  resource: DeltaResource,
  at: string | undefined,
  id: string,
): boolean {
  if (state.mode === 'reconcile') return false
  const watermark = state.hw[resource]
  if (!watermark || !at) return false
  return at < watermark.at || (at === watermark.at && watermark.ids.includes(id))
}

function recordWatermark(
  state: ScanState,
  resource: DeltaResource,
  at: string | undefined,
  id: string,
): void {
  if (state.mode === 'reconcile' || !at) return
  const seen = state.pending[resource] ?? state.hw[resource]
  if (!seen || at > seen.at) state.pending[resource] = { at, ids: [id] }
  else if (at === seen.at)
    state.pending[resource] = {
      at,
      ids: [...new Set([...seen.ids, id])].slice(0, MAX_WATERMARK_IDS),
    }
}

function finishResource(state: ScanState, resource: SembleResource, today: string): void {
  if (resource === 'users' || resource === 'products' || resource === 'bookings') {
    const pending = state.pending[resource]
    if (pending) state.hw[resource] = pending
    delete state.pending[resource]
  }
  if (resource === 'practice') state.refDay = today
  state.r += 1
  state.page = 1
  state.productCursor = null
}

export type SembleConnectorOptions = {
  config: SembleConfig
  transport?: SembleTransport
  policy?: EgressPolicy
}

export function createSembleConnector(options: SembleConnectorOptions): ConnectorDefinition {
  const { config } = options
  const transport = options.transport ?? safeGetJson
  const policy = options.policy ?? DEFAULT_EGRESS_POLICY
  const capabilities = SEMBLE_CAPABILITIES

  async function scan(ctx: ConnectorContext, state: ScanState): Promise<SyncBatch> {
    const client = createClient(ctx, config, transport, policy)
    const today = utcDay(ctx.now())
    const events: RawConnectorEvent[] = []
    const warnings: string[] = []

    while (state.r < state.resources.length) {
      const resource = state.resources[state.r]!
      if (resource === 'practice') {
        events.push(...practiceEvents(await client.execute(SEMBLE_PRACTICE_QUERY), ctx))
        finishResource(state, resource, today)
      } else if (resource === 'users') {
        const result = pageResult(
          await client.execute(SEMBLE_USERS_QUERY, {
            pagination: { page: state.page, pageSize: config.pageSize },
            options: optionsFor(state, 'users'),
          }),
          'users',
        )
        for (const record of result.records) {
          const event = userEvent(record, ctx)
          if (!event) {
            warnings.push('semble_missing_id:users')
            continue
          }
          const at = updatedAtOf(record)
          if (skipByWatermark(state, 'users', at, event.providerEntityId)) continue
          recordWatermark(state, 'users', at, event.providerEntityId)
          events.push(event)
        }
        if (result.hasMore) state.page += 1
        else finishResource(state, resource, today)
        if (result.hasMore || events.length > 0)
          return {
            events,
            nextCursor: JSON.stringify(state),
            hasMore: state.r < state.resources.length || result.hasMore,
            ...(warnings.length ? { warnings } : {}),
          }
      } else if (resource === 'products') {
        const result = pageResult(
          await client.execute(SEMBLE_PRODUCTS_QUERY, {
            cursorPagination: {
              ...(state.productCursor ? { cursor: state.productCursor, direction: 'NEXT' } : {}),
              pageSize: config.pageSize,
            },
            options: optionsFor(state, 'products'),
          }),
          'products',
        )
        let lastId: string | undefined
        for (const record of result.records) {
          const event = productEvent(record, ctx)
          if (!event) {
            warnings.push('semble_missing_id:products')
            continue
          }
          lastId = event.providerEntityId
          const at = updatedAtOf(record)
          if (skipByWatermark(state, 'products', at, event.providerEntityId)) continue
          recordWatermark(state, 'products', at, event.providerEntityId)
          events.push(event)
        }
        if (result.hasMore) {
          if (!lastId)
            throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Semble product cursor page has no id')
          state.productCursor = lastId
        } else finishResource(state, resource, today)
        if (result.hasMore || events.length > 0)
          return {
            events,
            nextCursor: JSON.stringify(state),
            hasMore: state.r < state.resources.length || result.hasMore,
            ...(warnings.length ? { warnings } : {}),
          }
      } else {
        const result = pageResult(
          await client.execute(SEMBLE_BOOKINGS_QUERY, {
            dateRange: { start: ctx.historyFrom },
            pagination: { page: state.page, pageSize: config.pageSize },
            options: optionsFor(state, 'bookings'),
          }),
          'bookings',
        )
        for (const record of result.records) {
          const id = stringOf(record, 'id')
          if (!id) {
            warnings.push('semble_missing_id:bookings')
            continue
          }
          const at = updatedAtOf(record)
          if (skipByWatermark(state, 'bookings', at, id)) continue
          recordWatermark(state, 'bookings', at, id)
          events.push(...bookingEvents(record, ctx))
        }
        if (result.hasMore) state.page += 1
        else finishResource(state, resource, today)
        if (result.hasMore || events.length > 0)
          return {
            events,
            nextCursor: JSON.stringify(state),
            hasMore: state.r < state.resources.length || result.hasMore,
            ...(warnings.length ? { warnings } : {}),
          }
      }
    }

    return {
      events,
      nextCursor: JSON.stringify(state),
      hasMore: false,
      ...(warnings.length ? { warnings } : {}),
    }
  }

  const ref = (providerEntityType: string, value: string | undefined): EntityRef | undefined =>
    value ? { providerEntityType, providerEntityId: value } : undefined

  return defineConnector({
    key: SEMBLE_CONNECTOR_KEY,
    displayName: 'Semble',
    version: SEMBLE_CONNECTOR_VERSION,
    categories: ['healthcare', 'bookings'],
    emits: ['customer', 'staff_member', 'location', 'product_or_service', 'booking'],
    authStrategy: { kind: 'static_token', fields: ['token'] },
    capabilities,

    async testConnection(ctx) {
      try {
        const client = createClient(ctx, config, transport, policy)
        const data = await client.execute(SEMBLE_PRACTICE_QUERY)
        const practice = data['practice']
        if (!isRecord(practice) || !stringOf(practice, 'id'))
          throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Semble practice response is invalid')
        return {
          ok: true,
          accountDescriptor: `Semble ${config.environment}`,
          capabilities,
        }
      } catch (error) {
        const typed = error instanceof ConnectorError ? error : connectorErrorFromHttp(error)
        return { ok: false, code: typed.code, message: typed.message }
      }
    },

    async startInitialSync(ctx) {
      return {
        cursor: JSON.stringify(fresh('initial', ctx.now())),
        historyFrom: ctx.historyFrom,
        resources: [...FULL_RESOURCES],
      }
    },

    runIncrementalSync(ctx, cursor) {
      return scan(ctx, incrementalState(cursor, ctx.now()))
    },

    reconcile(ctx, cursor) {
      return scan(ctx, reconciliationState(cursor, ctx.now()))
    },

    async getSchemaMetadata() {
      return {
        entities: [
          { providerEntityType: 'patient_ref', fields: [{ name: 'id', type: 'string' }] },
          {
            providerEntityType: 'user',
            fields: [
              { name: 'id', type: 'string' },
              { name: 'label', type: 'string' },
              { name: 'role', type: 'string' },
              { name: 'is_doctor', type: 'boolean' },
              { name: 'deleted', type: 'boolean' },
              { name: 'updated_at', type: 'date-time' },
            ],
          },
          {
            providerEntityType: 'practice_location',
            fields: [
              { name: 'id', type: 'string' },
              { name: 'group_id', type: 'string' },
              { name: 'label', type: 'string' },
            ],
          },
          {
            providerEntityType: 'appointment_type',
            fields: [
              { name: 'id', type: 'string' },
              { name: 'label', type: 'string' },
            ],
          },
          {
            providerEntityType: 'product',
            fields: [
              { name: 'id', type: 'string' },
              { name: 'label', type: 'string' },
              { name: 'item_code', type: 'string' },
              { name: 'status', type: 'string' },
              { name: 'product_type', type: 'string' },
              { name: 'updated_at', type: 'date-time' },
            ],
          },
          {
            providerEntityType: 'booking',
            fields: [
              { name: 'id', type: 'string' },
              { name: 'patient_id', type: 'string' },
              { name: 'doctor_id', type: 'string' },
              { name: 'location_id', type: 'string' },
              { name: 'appointment_type_id', type: 'string' },
              { name: 'starts_at', type: 'date-time' },
              { name: 'ends_at', type: 'date-time' },
              { name: 'status', type: 'string' },
              { name: 'deleted', type: 'boolean' },
              { name: 'updated_at', type: 'date-time' },
            ],
            statuses: [],
          },
        ],
      }
    },

    async normalize({ envelope, payload }): Promise<NormalizedEnvelope[]> {
      const presentFields = presentFieldsOf(payload)
      switch (envelope.providerEntityType) {
        case 'patient_ref':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'customer',
              attributes: { displayLabel: `Semble Patient #${envelope.providerEntityId}` },
              presentFields,
            }),
          ]
        case 'user':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'staff_member',
              attributes: {
                displayLabel: readString(payload, 'label') ?? `Semble User #${envelope.providerEntityId}`,
              },
              presentFields,
            }),
          ]
        case 'practice_location':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'location',
              attributes: {
                displayLabel:
                  readString(payload, 'label') ?? `Semble Room #${envelope.providerEntityId}`,
              },
              presentFields,
            }),
          ]
        case 'appointment_type':
        case 'product':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'product_or_service',
              attributes: {
                displayLabel:
                  readString(payload, 'label') ?? `Semble Service #${envelope.providerEntityId}`,
              },
              presentFields,
            }),
          ]
        case 'booking': {
          const customer = ref('patient_ref', readString(payload, 'patient_id'))
          const staff = ref('user', readString(payload, 'doctor_id'))
          const location = ref('practice_location', readString(payload, 'location_id'))
          const product = ref('appointment_type', readString(payload, 'appointment_type_id'))
          return [
            buildEnvelope(envelope, {
              canonicalType: 'booking',
              attributes: {},
              ...(readString(payload, 'status')
                ? { nativeStatus: readString(payload, 'status')! }
                : {}),
              relations: {
                ...(customer ? { customer } : {}),
                ...(staff ? { staff } : {}),
                ...(location ? { location } : {}),
                ...(product ? { product } : {}),
              },
              presentFields,
            }),
          ]
        }
        default:
          return []
      }
    },
  })
}

export function createSembleConnectorFromConfig(
  input: Readonly<Record<string, unknown>>,
  transport?: SembleTransport,
  policy?: EgressPolicy,
): ConnectorDefinition {
  const parsed = parseSembleConfig(input)
  if (!parsed.ok)
    throw new ConnectorError('VALIDATION_FAILED', 'Stored Semble configuration is invalid')
  return createSembleConnector({
    config: parsed.value,
    ...(transport ? { transport } : {}),
    ...(policy ? { policy } : {}),
  })
}
