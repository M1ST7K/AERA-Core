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

export const HEALTHIE_CONNECTOR_KEY = 'healthie'
export const HEALTHIE_CONNECTOR_VERSION = '1.0.0'
export const HEALTHIE_ENDPOINTS = {
  production: 'https://api.gethealthie.com/graphql',
  sandbox: 'https://staging-api.gethealthie.com/graphql',
} as const

export type HealthieEnvironment = keyof typeof HEALTHIE_ENDPOINTS
export type HealthieConfig = {
  environment: HealthieEnvironment
  pageSize: number
}

const REQUEST_TIMEOUT_MS = 20_000
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024
const MAX_WATERMARK_IDS = 500
const FUTURE_HORIZON_DAYS = 730
const DAY_MS = 86_400_000

type HealthieResource = 'providers' | 'appointment_types' | 'locations' | 'appointments'
type ScanMode = 'initial' | 'incremental' | 'reconcile'
type Watermark = { at: string; ids: string[] }
type ScanState = {
  v: 1
  mode: ScanMode
  r: number
  after: string | null
  resources: HealthieResource[]
  upper: string
  refDay?: string
  appointmentHw?: Watermark
  appointmentPending?: Watermark
  initialFrom?: string
  initialTo?: string
}

const ALL_RESOURCES: HealthieResource[] = [
  'providers',
  'appointment_types',
  'locations',
  'appointments',
]

export function parseHealthieConfig(
  input: Readonly<Record<string, unknown>>,
): { ok: true; value: HealthieConfig } | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {}
  const environment = input['environment'] ?? 'production'
  if (environment !== 'production' && environment !== 'sandbox') errors['environment'] = 'INVALID'
  const rawPageSize = input['pageSize'] ?? 50
  if (
    typeof rawPageSize !== 'number' ||
    !Number.isInteger(rawPageSize) ||
    rawPageSize < 1 ||
    rawPageSize > 50
  )
    errors['pageSize'] = 'INVALID'
  return Object.keys(errors).length
    ? { ok: false, errors }
    : {
        ok: true,
        value: {
          environment: environment as HealthieEnvironment,
          pageSize: rawPageSize as number,
        },
      }
}

export const HEALTHIE_CAPABILITIES = defineCapabilities({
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

/** Fixed GraphQL documents. No caller-controlled query text is accepted. */
export const HEALTHIE_PROVIDERS_QUERY = `query AeraHealthieProviders($first: Int!, $after: String) {
  organizationMembers(first: $first, after: $after) {
    nodes { id full_name updated_at }
    page_info { has_next_page end_cursor }
  }
}`

/** Healthie currently documents appointmentTypes as a hybrid list/cursor query, not a Connection. */
export const HEALTHIE_APPOINTMENT_TYPES_QUERY = `query AeraHealthieAppointmentTypes($pageSize: Int!, $after: Cursor) {
  appointmentTypes(
    org_level: true
    with_deleted_appt_types: true
    should_paginate: true
    page_size: $pageSize
    after: $after
  ) {
    id
    name
    length
    deleted_at
    updated_at
    cursor
  }
}`

export const HEALTHIE_LOCATIONS_QUERY = `query AeraHealthieLocations($first: Int!, $after: String) {
  appointmentLocations(org_level: true, first: $first, after: $after) {
    nodes { id location }
    page_info { has_next_page end_cursor }
  }
}`

export const HEALTHIE_APPOINTMENTS_QUERY = `query AeraHealthieAppointments(
  $first: Int!
  $after: String
  $startDate: ISO8601DateTime
  $endDate: ISO8601DateTime
) {
  appointments(
    is_org: true
    with_all_statuses: true
    sort_by: "updated_at_desc"
    first: $first
    after: $after
    startDate: $startDate
    endDate: $endDate
  ) {
    nodes {
      id
      user_id
      other_party_id
      appointment_type_id
      appointment_location_id
      date
      end
      pm_status
      created_at
      updated_at
      deleted_at
    }
    page_info { has_next_page end_cursor }
  }
}`

function iso(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString()
}

function idOf(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

function stringOf(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function utcDay(value: Date): string {
  return value.toISOString().slice(0, 10)
}

function futureUpper(now: Date): string {
  return new Date(now.getTime() + FUTURE_HORIZON_DAYS * DAY_MS).toISOString()
}

function historyFrom(ctx: ConnectorContext): string {
  const parsed = iso(ctx.historyFrom)
  if (!parsed) throw new ConnectorError('VALIDATION_FAILED', 'Healthie historyFrom is invalid')
  return parsed
}

function fresh(
  mode: ScanMode,
  ctx: ConnectorContext,
  appointmentHw?: Watermark,
  refDay?: string,
): ScanState {
  const now = ctx.now()
  const today = utcDay(now)
  const includeReferences = mode !== 'incremental' || refDay !== today
  const resources: HealthieResource[] = includeReferences ? [...ALL_RESOURCES] : ['appointments']
  return {
    v: 1,
    mode,
    r: 0,
    after: null,
    resources,
    upper: now.toISOString(),
    ...(refDay ? { refDay } : {}),
    ...(appointmentHw ? { appointmentHw } : {}),
    ...(mode === 'initial' || mode === 'reconcile'
      ? { initialFrom: historyFrom(ctx), initialTo: futureUpper(now) }
      : {}),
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
      (state.after !== null && typeof state.after !== 'string') ||
      !Array.isArray(state.resources) ||
      !state.resources.every((resource) => ALL_RESOURCES.includes(resource)) ||
      !iso(state.upper) ||
      (state.refDay !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(state.refDay)) ||
      (state.initialFrom !== undefined && !iso(state.initialFrom)) ||
      (state.initialTo !== undefined && !iso(state.initialTo))
    )
      throw new Error('invalid')
    return state
  } catch {
    throw new ConnectorError('SYNC_CURSOR_INVALID', 'Healthie sync cursor could not be decoded')
  }
}

function incrementalState(cursor: string | null, ctx: ConnectorContext): ScanState {
  if (!cursor) return fresh('initial', ctx)
  const state = parseState(cursor)
  if (state.mode === 'reconcile')
    throw new ConnectorError('SYNC_CURSOR_INVALID', 'Healthie reconciliation cursor used for sync')
  if (state.r >= state.resources.length)
    return fresh('incremental', ctx, state.appointmentHw, state.refDay)
  return state
}

function reconciliationState(cursor: string | null, ctx: ConnectorContext): ScanState {
  if (!cursor) return fresh('reconcile', ctx)
  const state = parseState(cursor)
  if (state.mode !== 'reconcile')
    throw new ConnectorError('SYNC_CURSOR_INVALID', 'Healthie sync cursor used for reconciliation')
  return state.r >= state.resources.length ? fresh('reconcile', ctx) : state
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
    return new ConnectorError('AUTH_INVALID', 'Healthie rejected the API key')
  if (response.status === 403)
    return new ConnectorError('AUTH_SCOPE_MISSING', 'Healthie API key lacks permission')
  if (response.status === 429)
    return new ConnectorError('RATE_LIMITED', 'Healthie rate limit reached', {
      retryAfterSeconds: retryAfterSeconds(response),
    })
  if (response.status === 400 || response.status === 404 || response.status === 422)
    return new ConnectorError('PROVIDER_SCHEMA_CHANGED', `Healthie GraphQL HTTP ${response.status}`)
  if (response.status >= 500)
    return new ConnectorError('PROVIDER_UNAVAILABLE', `Healthie GraphQL HTTP ${response.status}`)
  return new ConnectorError('VALIDATION_FAILED', `Healthie GraphQL HTTP ${response.status}`)
}

function graphQlError(errors: unknown[]): ConnectorError {
  const first = errors.find(isRecord)
  const message = first ? String(first['message'] ?? '') : ''
  const extensions = first && isRecord(first['extensions']) ? first['extensions'] : undefined
  const code = String(extensions?.['code'] ?? '').toUpperCase()
  const lower = message.toLowerCase()
  if (lower.includes('revoked') || lower.includes('disabled') || code === 'TOKEN_REVOKED')
    return new ConnectorError('AUTH_REVOKED', 'Healthie API key was revoked or disabled')
  if (lower.includes('expired') || code === 'TOKEN_EXPIRED')
    return new ConnectorError('AUTH_EXPIRED', 'Healthie API key expired')
  if (
    lower.includes('permission') ||
    lower.includes('forbidden') ||
    lower.includes('authorization shard') ||
    code === 'FORBIDDEN' ||
    code === 'PERMISSION_DENIED'
  )
    return new ConnectorError(
      'AUTH_SCOPE_MISSING',
      'Healthie API key lacks permission or shard access',
    )
  if (
    lower.includes('unauth') ||
    lower.includes('invalid api') ||
    lower.includes('invalid token') ||
    code === 'UNAUTHENTICATED'
  )
    return new ConnectorError('AUTH_INVALID', 'Healthie rejected the API key')
  if (lower.includes('rate') || code === 'RATE_LIMITED' || code === 'TOO_MANY_REQUESTS')
    return new ConnectorError('RATE_LIMITED', 'Healthie rate limit reached', {
      retryAfterSeconds: 60,
    })
  if (code === 'INTERNAL_SERVER_ERROR' || lower.includes('internal server'))
    return new ConnectorError('PROVIDER_UNAVAILABLE', 'Healthie GraphQL provider error')
  return new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Healthie GraphQL operation failed')
}

function graphQlData(body: unknown): Record<string, unknown> {
  if (!isRecord(body))
    throw new ConnectorError(
      'PROVIDER_SCHEMA_CHANGED',
      'Healthie GraphQL response is not an object',
    )
  const errors = body['errors']
  if (Array.isArray(errors) && errors.length > 0) throw graphQlError(errors)
  const data = body['data']
  if (!isRecord(data))
    throw new ConnectorError(
      'PROVIDER_SCHEMA_CHANGED',
      'Healthie GraphQL response has no data object',
    )
  return data
}

export type HealthieTransport = RestTransport

type HealthieClient = {
  execute(query: string, variables?: Record<string, unknown>): Promise<Record<string, unknown>>
}

function safeCredential(value: string | undefined, max: number): string | undefined {
  const trimmed = value?.trim()
  if (!trimmed) return undefined
  // eslint-disable-next-line no-control-regex -- Deliberately reject ASCII control bytes in credentials.
  if (trimmed.length > max || /[\r\n\u0000-\u001f\u007f]/.test(trimmed)) return undefined
  return trimmed
}

function createClient(
  ctx: ConnectorContext,
  config: HealthieConfig,
  transport: HealthieTransport,
  policy: EgressPolicy,
): HealthieClient {
  const apiKey = safeCredential(ctx.credentials['apiKey'], 4_096)
  if (!apiKey) throw new ConnectorError('AUTH_INVALID', 'Healthie API key is missing or malformed')
  const rawShard = ctx.credentials['authorizationShard']
  const authorizationShard = safeCredential(rawShard, 512)
  if (rawShard?.trim() && !authorizationShard)
    throw new ConnectorError('AUTH_INVALID', 'Healthie authorization shard is malformed')
  const endpoint = new URL(HEALTHIE_ENDPOINTS[config.environment])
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
            Authorization: `Basic ${apiKey}`,
            AuthorizationSource: 'API',
            ...(authorizationShard ? { AuthorizationShard: authorizationShard } : {}),
            'User-Agent': `AERA-Healthie-Connector/${HEALTHIE_CONNECTOR_VERSION}`,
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

type ConnectionPage = {
  records: Record<string, unknown>[]
  hasMore: boolean
  endCursor: string | null
}

function connectionPage(data: Record<string, unknown>, key: string): ConnectionPage {
  const connection = data[key]
  if (
    !isRecord(connection) ||
    !Array.isArray(connection['nodes']) ||
    !isRecord(connection['page_info'])
  )
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', `Healthie ${key} connection shape changed`)
  const raw = connection['nodes']
  const records = raw.filter(isRecord)
  if (records.length !== raw.length)
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', `Healthie ${key} contains an invalid row`)
  const hasMore = connection['page_info']['has_next_page']
  const endCursor = connection['page_info']['end_cursor']
  if (typeof hasMore !== 'boolean' || (endCursor !== null && typeof endCursor !== 'string'))
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', `Healthie ${key} page_info is invalid`)
  if (hasMore && (!endCursor || !endCursor.trim()))
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', `Healthie ${key} has no next cursor`)
  return { records, hasMore, endCursor: typeof endCursor === 'string' ? endCursor : null }
}

function appointmentTypePage(
  data: Record<string, unknown>,
  pageSize: number,
): { records: Record<string, unknown>[]; hasMore: boolean; endCursor: string | null } {
  const raw = data['appointmentTypes']
  if (!Array.isArray(raw))
    throw new ConnectorError(
      'PROVIDER_SCHEMA_CHANGED',
      'Healthie appointmentTypes list shape changed',
    )
  const records = raw.filter(isRecord)
  if (records.length !== raw.length)
    throw new ConnectorError(
      'PROVIDER_SCHEMA_CHANGED',
      'Healthie appointmentTypes contains an invalid row',
    )
  const hasMore = records.length === pageSize
  const endCursor = records.length
    ? (stringOf(records[records.length - 1]!, 'cursor') ?? null)
    : null
  if (hasMore && !endCursor)
    throw new ConnectorError(
      'PROVIDER_SCHEMA_CHANGED',
      'Healthie appointmentTypes page has no cursor',
    )
  return { records, hasMore, endCursor }
}

function providerEvent(
  record: Record<string, unknown>,
  ctx: ConnectorContext,
): RawConnectorEvent | null {
  const id = idOf(record['id'])
  if (!id) return null
  const label = stringOf(record, 'full_name')
  const updatedAt = iso(record['updated_at'])
  const payload: Record<string, unknown> = {
    id,
    ...(label ? { label: label.slice(0, 160) } : {}),
    ...(updatedAt ? { updated_at: updatedAt } : {}),
  }
  return {
    providerEntityType: 'organization_member',
    providerEntityId: id,
    eventType: 'snapshot',
    occurredAt: updatedAt ?? ctx.now().toISOString(),
    providerVersion: updatedAt ?? `sha256:${sha256(stableStringify(payload))}`,
    payload,
  }
}

function appointmentTypeEvent(
  record: Record<string, unknown>,
  ctx: ConnectorContext,
): RawConnectorEvent | null {
  const id = idOf(record['id'])
  if (!id) return null
  const label = stringOf(record, 'name')
  const updatedAt = iso(record['updated_at'])
  const deletedAt = iso(record['deleted_at'])
  const length = record['length']
  const payload: Record<string, unknown> = {
    id,
    ...(label ? { label: label.slice(0, 160) } : {}),
    ...(typeof length === 'number' && Number.isFinite(length) ? { duration_minutes: length } : {}),
    deleted: deletedAt !== undefined,
    ...(deletedAt ? { deleted_at: deletedAt } : {}),
    ...(updatedAt ? { updated_at: updatedAt } : {}),
  }
  return {
    providerEntityType: 'appointment_type',
    providerEntityId: id,
    eventType: deletedAt ? 'deleted' : 'snapshot',
    occurredAt: deletedAt ?? updatedAt ?? ctx.now().toISOString(),
    providerVersion: updatedAt ?? deletedAt ?? `sha256:${sha256(stableStringify(payload))}`,
    payload,
  }
}

function locationEvent(
  record: Record<string, unknown>,
  ctx: ConnectorContext,
): RawConnectorEvent | null {
  const id = idOf(record['id'])
  if (!id) return null
  const label = stringOf(record, 'location')
  const payload: Record<string, unknown> = {
    id,
    ...(label ? { label: label.slice(0, 160) } : {}),
  }
  return {
    providerEntityType: 'appointment_location',
    providerEntityId: id,
    eventType: 'snapshot',
    occurredAt: ctx.now().toISOString(),
    providerVersion: `sha256:${sha256(stableStringify(payload))}`,
    payload,
  }
}

function appointmentEvents(record: Record<string, unknown>): {
  events: RawConnectorEvent[]
  updatedAt: string
  id: string
} {
  const id = idOf(record['id'])
  if (!id) throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Healthie appointment is missing id')
  const updatedAt = iso(record['updated_at'])
  if (!updatedAt)
    throw new ConnectorError(
      'PROVIDER_SCHEMA_CHANGED',
      'Healthie appointment is missing updated_at',
    )
  const patientId = idOf(record['user_id'])
  const providerId = idOf(record['other_party_id'])
  const appointmentTypeId = idOf(record['appointment_type_id'])
  const locationId = idOf(record['appointment_location_id'])
  const startsAt = iso(record['date'])
  const endsAt = iso(record['end'])
  const createdAt = iso(record['created_at'])
  const deletedAt = iso(record['deleted_at'])
  const status = stringOf(record, 'pm_status')
  const payload: Record<string, unknown> = {
    id,
    ...(patientId ? { patient_id: patientId } : {}),
    ...(providerId ? { provider_id: providerId } : {}),
    ...(appointmentTypeId ? { appointment_type_id: appointmentTypeId } : {}),
    ...(locationId ? { location_id: locationId } : {}),
    ...(startsAt ? { starts_at: startsAt } : {}),
    ...(endsAt ? { ends_at: endsAt } : {}),
    ...(status ? { status: status.slice(0, 80) } : {}),
    ...(createdAt ? { created_at: createdAt } : {}),
    updated_at: updatedAt,
    deleted: deletedAt !== undefined,
    ...(deletedAt ? { deleted_at: deletedAt } : {}),
  }
  const appointment: RawConnectorEvent = {
    providerEntityType: 'appointment',
    providerEntityId: id,
    eventType: deletedAt ? 'deleted' : createdAt === updatedAt ? 'created' : 'updated',
    occurredAt: deletedAt ?? updatedAt,
    providerVersion: updatedAt,
    payload,
  }
  const events: RawConnectorEvent[] = patientId
    ? [
        {
          providerEntityType: 'patient_ref',
          providerEntityId: patientId,
          eventType: 'snapshot',
          occurredAt: updatedAt,
          providerVersion: 'patient-ref-v1',
          payload: { id: patientId },
        },
        appointment,
      ]
    : [appointment]
  return { events, updatedAt, id }
}

function skipAtWatermark(state: ScanState, at: string, id: string): boolean {
  if (state.mode !== 'incremental' || !state.appointmentHw) return false
  return (
    at < state.appointmentHw.at ||
    (at === state.appointmentHw.at && state.appointmentHw.ids.includes(id))
  )
}

function passedWatermark(state: ScanState, at: string): boolean {
  return state.mode === 'incremental' && !!state.appointmentHw && at < state.appointmentHw.at
}

function recordAppointmentWatermark(state: ScanState, at: string, id: string): void {
  if (state.mode === 'reconcile') return
  const seen = state.appointmentPending ?? state.appointmentHw
  if (!seen || at > seen.at) state.appointmentPending = { at, ids: [id] }
  else if (at === seen.at)
    state.appointmentPending = {
      at,
      ids: [...new Set([...seen.ids, id])].slice(0, MAX_WATERMARK_IDS),
    }
}

function finishResource(state: ScanState, resource: HealthieResource, today: string): void {
  if (resource === 'appointments') {
    if (state.appointmentPending) state.appointmentHw = state.appointmentPending
    else if (state.mode === 'initial' && !state.appointmentHw)
      state.appointmentHw = { at: state.upper, ids: [] }
    delete state.appointmentPending
  } else state.refDay = today
  state.r += 1
  state.after = null
}

export type HealthieConnectorOptions = {
  config: HealthieConfig
  transport?: HealthieTransport
  policy?: EgressPolicy
}

export function createHealthieConnector(options: HealthieConnectorOptions): ConnectorDefinition {
  const { config } = options
  const transport = options.transport ?? safeGetJson
  const policy = options.policy ?? DEFAULT_EGRESS_POLICY
  const capabilities = HEALTHIE_CAPABILITIES

  async function scan(ctx: ConnectorContext, state: ScanState): Promise<SyncBatch> {
    const client = createClient(ctx, config, transport, policy)
    const today = utcDay(ctx.now())
    const events: RawConnectorEvent[] = []
    const warnings: string[] = []

    while (state.r < state.resources.length) {
      const resource = state.resources[state.r]!
      if (resource === 'providers') {
        const page = connectionPage(
          await client.execute(HEALTHIE_PROVIDERS_QUERY, {
            first: config.pageSize,
            ...(state.after ? { after: state.after } : {}),
          }),
          'organizationMembers',
        )
        for (const record of page.records) {
          const event = providerEvent(record, ctx)
          if (event) events.push(event)
          else warnings.push('healthie_missing_id:providers')
        }
        if (page.hasMore) state.after = page.endCursor
        else finishResource(state, resource, today)
        if (page.hasMore || events.length > 0)
          return {
            events,
            nextCursor: JSON.stringify(state),
            hasMore: state.r < state.resources.length || page.hasMore,
            ...(warnings.length ? { warnings } : {}),
          }
      } else if (resource === 'appointment_types') {
        const page = appointmentTypePage(
          await client.execute(HEALTHIE_APPOINTMENT_TYPES_QUERY, {
            pageSize: config.pageSize,
            ...(state.after ? { after: state.after } : {}),
          }),
          config.pageSize,
        )
        for (const record of page.records) {
          const event = appointmentTypeEvent(record, ctx)
          if (event) events.push(event)
          else warnings.push('healthie_missing_id:appointment_types')
        }
        if (page.hasMore) {
          if (page.endCursor === state.after)
            throw new ConnectorError(
              'PROVIDER_SCHEMA_CHANGED',
              'Healthie appointmentTypes cursor did not advance',
            )
          state.after = page.endCursor
        } else finishResource(state, resource, today)
        if (page.hasMore || events.length > 0)
          return {
            events,
            nextCursor: JSON.stringify(state),
            hasMore: state.r < state.resources.length || page.hasMore,
            ...(warnings.length ? { warnings } : {}),
          }
      } else if (resource === 'locations') {
        const page = connectionPage(
          await client.execute(HEALTHIE_LOCATIONS_QUERY, {
            first: config.pageSize,
            ...(state.after ? { after: state.after } : {}),
          }),
          'appointmentLocations',
        )
        for (const record of page.records) {
          const event = locationEvent(record, ctx)
          if (event) events.push(event)
          else warnings.push('healthie_missing_id:locations')
        }
        if (page.hasMore) state.after = page.endCursor
        else finishResource(state, resource, today)
        if (page.hasMore || events.length > 0)
          return {
            events,
            nextCursor: JSON.stringify(state),
            hasMore: state.r < state.resources.length || page.hasMore,
            ...(warnings.length ? { warnings } : {}),
          }
      } else {
        const bounded = state.mode === 'initial' || state.mode === 'reconcile'
        const page = connectionPage(
          await client.execute(HEALTHIE_APPOINTMENTS_QUERY, {
            first: config.pageSize,
            ...(state.after ? { after: state.after } : {}),
            ...(bounded && state.initialFrom ? { startDate: state.initialFrom } : {}),
            ...(bounded && state.initialTo ? { endDate: state.initialTo } : {}),
          }),
          'appointments',
        )
        let reachedWatermark = false
        for (const record of page.records) {
          const projected = appointmentEvents(record)
          if (passedWatermark(state, projected.updatedAt)) {
            reachedWatermark = true
            break
          }
          if (skipAtWatermark(state, projected.updatedAt, projected.id)) continue
          recordAppointmentWatermark(state, projected.updatedAt, projected.id)
          events.push(...projected.events)
        }
        if (reachedWatermark || !page.hasMore) finishResource(state, resource, today)
        else state.after = page.endCursor
        if (reachedWatermark || page.hasMore || events.length > 0)
          return {
            events,
            nextCursor: JSON.stringify(state),
            hasMore: state.r < state.resources.length || (!reachedWatermark && page.hasMore),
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
    key: HEALTHIE_CONNECTOR_KEY,
    displayName: 'Healthie',
    version: HEALTHIE_CONNECTOR_VERSION,
    categories: ['healthcare', 'bookings'],
    emits: ['customer', 'staff_member', 'location', 'product_or_service', 'booking'],
    authStrategy: { kind: 'static_token', fields: ['apiKey'] },
    capabilities,

    async testConnection(ctx) {
      try {
        const client = createClient(ctx, config, transport, policy)
        connectionPage(
          await client.execute(HEALTHIE_PROVIDERS_QUERY, { first: 1 }),
          'organizationMembers',
        )
        return {
          ok: true,
          accountDescriptor: `Healthie ${config.environment}`,
          capabilities,
        }
      } catch (error) {
        const typed = error instanceof ConnectorError ? error : connectorErrorFromHttp(error)
        return { ok: false, code: typed.code, message: typed.message }
      }
    },

    async startInitialSync(ctx) {
      return {
        cursor: JSON.stringify(fresh('initial', ctx)),
        historyFrom: historyFrom(ctx),
        resources: [...ALL_RESOURCES],
      }
    },

    runIncrementalSync(ctx, cursor) {
      return scan(ctx, incrementalState(cursor, ctx))
    },

    reconcile(ctx, cursor) {
      return scan(ctx, reconciliationState(cursor, ctx))
    },

    async getSchemaMetadata() {
      return {
        entities: [
          { providerEntityType: 'patient_ref', fields: [{ name: 'id', type: 'string' }] },
          {
            providerEntityType: 'organization_member',
            fields: [
              { name: 'id', type: 'string' },
              { name: 'label', type: 'string' },
              { name: 'updated_at', type: 'date-time' },
            ],
          },
          {
            providerEntityType: 'appointment_type',
            fields: [
              { name: 'id', type: 'string' },
              { name: 'label', type: 'string' },
              { name: 'duration_minutes', type: 'number' },
              { name: 'deleted', type: 'boolean' },
              { name: 'deleted_at', type: 'date-time' },
              { name: 'updated_at', type: 'date-time' },
            ],
          },
          {
            providerEntityType: 'appointment_location',
            fields: [
              { name: 'id', type: 'string' },
              { name: 'label', type: 'string' },
            ],
          },
          {
            providerEntityType: 'appointment',
            fields: [
              { name: 'id', type: 'string' },
              { name: 'patient_id', type: 'string' },
              { name: 'provider_id', type: 'string' },
              { name: 'appointment_type_id', type: 'string' },
              { name: 'location_id', type: 'string' },
              { name: 'starts_at', type: 'date-time' },
              { name: 'ends_at', type: 'date-time' },
              { name: 'status', type: 'string' },
              { name: 'deleted', type: 'boolean' },
              { name: 'deleted_at', type: 'date-time' },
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
              attributes: { displayLabel: `Healthie Patient #${envelope.providerEntityId}` },
              presentFields,
            }),
          ]
        case 'organization_member':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'staff_member',
              attributes: {
                displayLabel:
                  readString(payload, 'label') ?? `Healthie Provider #${envelope.providerEntityId}`,
              },
              presentFields,
            }),
          ]
        case 'appointment_location':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'location',
              attributes: {
                displayLabel:
                  readString(payload, 'label') ?? `Healthie Location #${envelope.providerEntityId}`,
              },
              presentFields,
            }),
          ]
        case 'appointment_type':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'product_or_service',
              attributes: {
                displayLabel:
                  readString(payload, 'label') ?? `Healthie Service #${envelope.providerEntityId}`,
              },
              presentFields,
            }),
          ]
        case 'appointment': {
          const customer = ref('patient_ref', readString(payload, 'patient_id'))
          const staff = ref('organization_member', readString(payload, 'provider_id'))
          const location = ref('appointment_location', readString(payload, 'location_id'))
          const product = ref('appointment_type', readString(payload, 'appointment_type_id'))
          const status = readString(payload, 'status')
          return [
            buildEnvelope(envelope, {
              canonicalType: 'booking',
              attributes: {},
              ...(status ? { nativeStatus: status } : {}),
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

export function createHealthieConnectorFromConfig(
  input: Readonly<Record<string, unknown>>,
  transport?: HealthieTransport,
  policy?: EgressPolicy,
): ConnectorDefinition {
  const parsed = parseHealthieConfig(input)
  if (!parsed.ok)
    throw new ConnectorError('VALIDATION_FAILED', 'Stored Healthie configuration is invalid')
  return createHealthieConnector({
    config: parsed.value,
    ...(transport ? { transport } : {}),
    ...(policy ? { policy } : {}),
  })
}
