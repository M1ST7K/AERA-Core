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
  type OAuthClientConfig,
  type RawConnectorEvent,
  type SyncBatch,
} from '@aera/connector-sdk'
import { defineCapabilities } from '@aera/domain'
import type { RestConfig, RestResource } from './config'
import {
  connectorErrorFromHttp,
  createRestClient,
  oauthContextOf,
  providerNextUrl,
  type RestTransport,
} from './connector'
import { DEFAULT_EGRESS_POLICY, type EgressPolicy } from './egress'
import { safeGetJson } from './http'

export const DRCHRONO_CONNECTOR_KEY = 'drchrono'
export const DRCHRONO_CONNECTOR_VERSION = '1.0.0'
export const DRCHRONO_API_BASE = 'https://app.drchrono.com'
export const DRCHRONO_OAUTH_CLIENT_ID = 'drchrono'
export const DRCHRONO_SCOPES = ['user:read', 'calendar:read', 'clinical:read', 'settings:read'] as const

export type DrChronoConfig = { pageSize: number }
export type DrChronoTransport = RestTransport

const REQUEST_TIMEOUT_MS = 20_000
const MAX_WATERMARK_IDS = 500
const MAX_PAGES_PER_RESOURCE_SCAN = 5_000

type DrChronoResource = 'doctors' | 'offices' | 'appointment_profiles' | 'appointments'
type ScanMode = 'initial' | 'incremental' | 'reconcile'
type Watermark = { at: string; ids: string[] }
type ScanState = {
  v: 1
  mode: ScanMode
  r: number
  nextUrl: string | null
  pages: number
  resources: DrChronoResource[]
  upper: string
  refDay?: string
  appointmentHw?: Watermark
  appointmentPending?: Watermark
}

const ALL_RESOURCES: DrChronoResource[] = [
  'doctors',
  'offices',
  'appointment_profiles',
  'appointments',
]

export const DRCHRONO_CAPABILITIES = defineCapabilities({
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

export function parseDrChronoConfig(
  input: Readonly<Record<string, unknown>>,
): { ok: true; value: DrChronoConfig } | { ok: false; errors: Record<string, string> } {
  const pageSize = input['pageSize'] ?? 100
  if (
    typeof pageSize !== 'number' ||
    !Number.isInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > 200
  )
    return { ok: false, errors: { pageSize: 'INVALID' } }
  return { ok: true, value: { pageSize } }
}

function resources(pageSize: number): Record<DrChronoResource, RestResource> {
  const common = {
    responseRoot: 'data',
    pagination: { kind: 'next_url' as const, nextUrlPath: 'next' },
    pageSize,
    timeoutMs: REQUEST_TIMEOUT_MS,
    idPath: 'id',
  }
  return {
    doctors: {
      key: 'doctors',
      entityType: 'staff_member',
      path: '/api/doctors',
      query: { page_size: String(pageSize) },
      ...common,
    },
    offices: {
      key: 'offices',
      entityType: 'location',
      path: '/api/offices',
      query: { page_size: String(pageSize), show_archived: 'true' },
      ...common,
    },
    appointment_profiles: {
      key: 'appointment_profiles',
      entityType: 'product_or_service',
      path: '/api/appointment_profiles',
      query: { page_size: String(pageSize), show_archived: 'true' },
      ...common,
    },
    appointments: {
      key: 'appointments',
      entityType: 'booking',
      path: '/api/appointments',
      query: {
        page_size: String(pageSize),
        show_archived: 'true',
        exclude_membership: 'true',
        verbose: 'false',
      },
      updatedSinceParam: 'since',
      ...common,
    },
  }
}

function restConfig(config: DrChronoConfig): RestConfig {
  return {
    baseUrl: DRCHRONO_API_BASE,
    auth: { kind: 'oauth2', client: DRCHRONO_OAUTH_CLIENT_ID },
    staticHeaders: {},
    resources: Object.values(resources(config.pageSize)),
    template: DRCHRONO_CONNECTOR_KEY,
  }
}

function iso(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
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

function numberOf(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function booleanOf(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function utcDay(value: Date): string {
  return value.toISOString().slice(0, 10)
}

function historyFrom(ctx: ConnectorContext): string {
  const parsed = iso(ctx.historyFrom)
  if (!parsed) throw new ConnectorError('VALIDATION_FAILED', 'DrChrono historyFrom is invalid')
  return parsed
}

function fresh(
  mode: ScanMode,
  ctx: ConnectorContext,
  appointmentHw?: Watermark,
  refDay?: string,
): ScanState {
  const today = utcDay(ctx.now())
  const includeReferences = mode !== 'incremental' || refDay !== today
  return {
    v: 1,
    mode,
    r: 0,
    nextUrl: null,
    pages: 0,
    resources: includeReferences ? [...ALL_RESOURCES] : ['appointments'],
    upper: ctx.now().toISOString(),
    ...(appointmentHw ? { appointmentHw } : {}),
    ...(refDay ? { refDay } : {}),
  }
}

function validWatermark(value: unknown): value is Watermark {
  if (!isRecord(value) || !iso(value['at']) || !Array.isArray(value['ids'])) return false
  return value['ids'].every((id) => typeof id === 'string' && id.length > 0 && id.length <= 256)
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
      typeof state.pages !== 'number' ||
      !Number.isInteger(state.pages) ||
      state.pages < 0 ||
      (state.nextUrl !== null && typeof state.nextUrl !== 'string') ||
      !Array.isArray(state.resources) ||
      !state.resources.every((resource) => ALL_RESOURCES.includes(resource)) ||
      !iso(state.upper) ||
      (state.refDay !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(state.refDay)) ||
      (state.appointmentHw !== undefined && !validWatermark(state.appointmentHw)) ||
      (state.appointmentPending !== undefined && !validWatermark(state.appointmentPending))
    )
      throw new Error('invalid')
    return state
  } catch {
    throw new ConnectorError('SYNC_CURSOR_INVALID', 'DrChrono sync cursor could not be decoded')
  }
}

function incrementalState(cursor: string | null, ctx: ConnectorContext): ScanState {
  if (!cursor) return fresh('initial', ctx)
  const state = parseState(cursor)
  if (state.mode === 'reconcile')
    throw new ConnectorError('SYNC_CURSOR_INVALID', 'DrChrono reconciliation cursor used for sync')
  if (state.r >= state.resources.length)
    return fresh('incremental', ctx, state.appointmentHw, state.refDay)
  return state
}

function reconciliationState(cursor: string | null, ctx: ConnectorContext): ScanState {
  if (!cursor) return fresh('reconcile', ctx)
  const state = parseState(cursor)
  if (state.mode !== 'reconcile')
    throw new ConnectorError('SYNC_CURSOR_INVALID', 'DrChrono sync cursor used for reconciliation')
  return state.r >= state.resources.length ? fresh('reconcile', ctx) : state
}

type ProviderPage = { records: Record<string, unknown>[]; nextUrl: string | null }

function providerPage(body: unknown, previousNextUrl: string | null): ProviderPage {
  if (!isRecord(body))
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'DrChrono list response is not an object')
  const raw = Array.isArray(body['data'])
    ? body['data']
    : Array.isArray(body['results'])
      ? body['results']
      : null
  if (!raw)
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'DrChrono list response has no data array')
  const records = raw.filter(isRecord)
  if (records.length !== raw.length)
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'DrChrono list response contains an invalid row')
  const next = providerNextUrl(DRCHRONO_API_BASE, body['next'])
  const nextUrl = next?.toString() ?? null
  if (nextUrl && nextUrl === previousNextUrl)
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'DrChrono pagination link did not advance')
  return { records, nextUrl }
}

function doctorEvent(record: Record<string, unknown>, ctx: ConnectorContext): RawConnectorEvent | null {
  const id = idOf(record['id'])
  if (!id) return null
  const first = stringOf(record, 'first_name')
  const last = stringOf(record, 'last_name')
  const label = [first, last].filter(Boolean).join(' ').trim()
  const specialty = stringOf(record, 'specialty')
  const payload: Record<string, unknown> = {
    id,
    ...(label ? { label: label.slice(0, 160) } : {}),
    ...(specialty ? { specialty: specialty.slice(0, 160) } : {}),
  }
  return {
    providerEntityType: 'doctor',
    providerEntityId: id,
    eventType: 'snapshot',
    occurredAt: ctx.now().toISOString(),
    providerVersion: `sha256:${sha256(stableStringify(payload))}`,
    payload,
  }
}

function officeEvent(record: Record<string, unknown>, ctx: ConnectorContext): RawConnectorEvent | null {
  const id = idOf(record['id'])
  if (!id) return null
  const label = stringOf(record, 'name')
  const doctorId = idOf(record['doctor'])
  const archived = booleanOf(record['archived'])
  const payload: Record<string, unknown> = {
    id,
    ...(label ? { label: label.slice(0, 160) } : {}),
    ...(doctorId ? { doctor_id: doctorId } : {}),
    archived,
  }
  return {
    providerEntityType: 'office',
    providerEntityId: id,
    eventType: archived ? 'deleted' : 'snapshot',
    occurredAt: ctx.now().toISOString(),
    providerVersion: `sha256:${sha256(stableStringify(payload))}`,
    payload,
  }
}

function appointmentProfileEvent(
  record: Record<string, unknown>,
  ctx: ConnectorContext,
): RawConnectorEvent | null {
  const id = idOf(record['id'])
  if (!id) return null
  const label = stringOf(record, 'name')
  const duration = numberOf(record, 'duration')
  const archived = booleanOf(record['archived'])
  const payload: Record<string, unknown> = {
    id,
    ...(label ? { label: label.slice(0, 160) } : {}),
    ...(duration !== undefined ? { duration_minutes: duration } : {}),
    archived,
  }
  return {
    providerEntityType: 'appointment_profile',
    providerEntityId: id,
    eventType: archived ? 'deleted' : 'snapshot',
    occurredAt: ctx.now().toISOString(),
    providerVersion: `sha256:${sha256(stableStringify(payload))}`,
    payload,
  }
}

function appointmentEvents(
  record: Record<string, unknown>,
): { events: RawConnectorEvent[]; updatedAt: string; id: string } {
  const id = idOf(record['id'])
  if (!id) throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'DrChrono appointment is missing id')
  const updatedAt = iso(record['updated_at'])
  if (!updatedAt)
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'DrChrono appointment is missing updated_at')
  const createdAt = iso(record['created_at'])
  const patientId = idOf(record['patient'])
  const doctorId = idOf(record['doctor'])
  const officeId = idOf(record['office'])
  const profileId = idOf(record['profile'])
  const startsAt = iso(record['scheduled_time'])
  const duration = numberOf(record, 'duration')
  const status = stringOf(record, 'status')
  const deleted = booleanOf(record['deleted_flag'])
  const payload: Record<string, unknown> = {
    id,
    ...(patientId ? { patient_id: patientId } : {}),
    ...(doctorId ? { doctor_id: doctorId } : {}),
    ...(officeId ? { office_id: officeId } : {}),
    ...(profileId ? { profile_id: profileId } : {}),
    ...(startsAt ? { starts_at: startsAt } : {}),
    ...(duration !== undefined ? { duration_minutes: duration } : {}),
    ...(status ? { status: status.slice(0, 80) } : {}),
    ...(createdAt ? { created_at: createdAt } : {}),
    updated_at: updatedAt,
    deleted,
  }
  const appointment: RawConnectorEvent = {
    providerEntityType: 'appointment',
    providerEntityId: id,
    eventType: deleted ? 'deleted' : createdAt === updatedAt ? 'created' : 'updated',
    occurredAt: updatedAt,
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
  return at < state.appointmentHw.at ||
    (at === state.appointmentHw.at && state.appointmentHw.ids.includes(id))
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

function finishResource(state: ScanState, resource: DrChronoResource, today: string): void {
  if (resource === 'appointments') {
    if (state.mode !== 'reconcile') {
      // An empty scan must not advance the watermark to local wall time. DrChrono does not
      // document an index-consistency bound, so a record can become visible later with an older
      // updated_at. Keeping the previous watermark (or none on first sync) makes the next scan
      // safely re-read the same inclusive history window instead of creating a silent gap.
      if (state.appointmentPending) state.appointmentHw = state.appointmentPending
      delete state.appointmentPending
    }
  } else state.refDay = today
  state.r += 1
  state.nextUrl = null
  state.pages = 0
}

export type DrChronoConnectorOptions = {
  config: DrChronoConfig
  transport?: DrChronoTransport
  policy?: EgressPolicy
  oauth?: OAuthClientConfig
}

export function createDrChronoConnector(options: DrChronoConnectorOptions): ConnectorDefinition {
  const transport = options.transport ?? safeGetJson
  const policy = options.policy ?? DEFAULT_EGRESS_POLICY
  const providerResources = resources(options.config.pageSize)
  const client = createRestClient({
    config: restConfig(options.config),
    policy,
    transport,
    ...(options.oauth ? { oauthClients: { [DRCHRONO_OAUTH_CLIENT_ID]: options.oauth } } : {}),
  })

  async function fetchResourcePage(
    ctx: ConnectorContext,
    state: ScanState,
    resource: DrChronoResource,
  ): Promise<ProviderPage> {
    const since =
      resource === 'appointments'
        ? state.mode === 'incremental'
          ? state.appointmentHw?.at ?? historyFrom(ctx)
          : historyFrom(ctx)
        : undefined
    const response = await client.request(
      providerResources[resource],
      ctx.credentials,
      state.nextUrl ? { nextUrl: state.nextUrl } : null,
      since,
      ctx.now(),
      oauthContextOf(ctx),
    )
    return providerPage(response.body, state.nextUrl)
  }

  async function scan(ctx: ConnectorContext, state: ScanState): Promise<SyncBatch> {
    const today = utcDay(ctx.now())
    const events: RawConnectorEvent[] = []
    const warnings: string[] = []
    while (state.r < state.resources.length) {
      const resource = state.resources[state.r]!
      if (state.pages >= MAX_PAGES_PER_RESOURCE_SCAN)
        throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'DrChrono pagination exceeded the scan limit')
      const page = await fetchResourcePage(ctx, state, resource)
      state.pages += 1
      if (resource === 'doctors') {
        for (const record of page.records) {
          const event = doctorEvent(record, ctx)
          if (event) events.push(event)
          else warnings.push('drchrono_missing_id:doctors')
        }
      } else if (resource === 'offices') {
        for (const record of page.records) {
          const event = officeEvent(record, ctx)
          if (event) events.push(event)
          else warnings.push('drchrono_missing_id:offices')
        }
      } else if (resource === 'appointment_profiles') {
        for (const record of page.records) {
          const event = appointmentProfileEvent(record, ctx)
          if (event) events.push(event)
          else warnings.push('drchrono_missing_id:appointment_profiles')
        }
      } else {
        for (const record of page.records) {
          const projected = appointmentEvents(record)
          if (skipAtWatermark(state, projected.updatedAt, projected.id)) continue
          recordAppointmentWatermark(state, projected.updatedAt, projected.id)
          events.push(...projected.events)
        }
      }
      if (page.nextUrl) state.nextUrl = page.nextUrl
      else finishResource(state, resource, today)
      return {
        events,
        nextCursor: JSON.stringify(state),
        hasMore: state.r < state.resources.length || page.nextUrl !== null,
        ...(warnings.length ? { warnings } : {}),
      }
    }
    return { events, nextCursor: JSON.stringify(state), hasMore: false }
  }

  const ref = (providerEntityType: string, value: string | undefined): EntityRef | undefined =>
    value ? { providerEntityType, providerEntityId: value } : undefined

  return defineConnector({
    key: DRCHRONO_CONNECTOR_KEY,
    displayName: 'DrChrono',
    version: DRCHRONO_CONNECTOR_VERSION,
    categories: ['healthcare', 'bookings'],
    emits: ['customer', 'staff_member', 'location', 'product_or_service', 'booking'],
    authStrategy: { kind: 'oauth2', scopes: [...DRCHRONO_SCOPES] },
    capabilities: DRCHRONO_CAPABILITIES,

    async testConnection(ctx) {
      try {
        const state = fresh('initial', ctx)
        state.resources = ['doctors']
        await fetchResourcePage(ctx, state, 'doctors')
        return { ok: true, accountDescriptor: 'app.drchrono.com', capabilities: DRCHRONO_CAPABILITIES }
      } catch (error) {
        const typed = error instanceof ConnectorError ? error : connectorErrorFromHttp(error)
        return { ok: false, code: typed.code, message: typed.message }
      }
    },

    async startInitialSync(ctx) {
      historyFrom(ctx)
      return {
        cursor: JSON.stringify(fresh('initial', ctx)),
        historyFrom: ctx.historyFrom,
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
            providerEntityType: 'doctor',
            fields: [
              { name: 'id', type: 'string' },
              { name: 'label', type: 'string' },
              { name: 'specialty', type: 'string' },
            ],
          },
          {
            providerEntityType: 'office',
            fields: [
              { name: 'id', type: 'string' },
              { name: 'label', type: 'string' },
              { name: 'doctor_id', type: 'string' },
              { name: 'archived', type: 'boolean' },
            ],
          },
          {
            providerEntityType: 'appointment_profile',
            fields: [
              { name: 'id', type: 'string' },
              { name: 'label', type: 'string' },
              { name: 'duration_minutes', type: 'number' },
              { name: 'archived', type: 'boolean' },
            ],
          },
          {
            providerEntityType: 'appointment',
            fields: [
              { name: 'id', type: 'string' },
              { name: 'patient_id', type: 'string' },
              { name: 'doctor_id', type: 'string' },
              { name: 'office_id', type: 'string' },
              { name: 'profile_id', type: 'string' },
              { name: 'starts_at', type: 'date-time' },
              { name: 'duration_minutes', type: 'number' },
              { name: 'status', type: 'string' },
              { name: 'created_at', type: 'date-time' },
              { name: 'updated_at', type: 'date-time' },
              { name: 'deleted', type: 'boolean' },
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
          return [buildEnvelope(envelope, {
            canonicalType: 'customer',
            attributes: { displayLabel: `DrChrono Patient #${envelope.providerEntityId}` },
            presentFields,
          })]
        case 'doctor':
          return [buildEnvelope(envelope, {
            canonicalType: 'staff_member',
            attributes: {
              displayLabel: readString(payload, 'label') ?? `DrChrono Doctor #${envelope.providerEntityId}`,
            },
            presentFields,
          })]
        case 'office':
          return [buildEnvelope(envelope, {
            canonicalType: 'location',
            attributes: {
              displayLabel: readString(payload, 'label') ?? `DrChrono Office #${envelope.providerEntityId}`,
            },
            presentFields,
          })]
        case 'appointment_profile':
          return [buildEnvelope(envelope, {
            canonicalType: 'product_or_service',
            attributes: {
              displayLabel: readString(payload, 'label') ?? `DrChrono Service #${envelope.providerEntityId}`,
            },
            presentFields,
          })]
        case 'appointment': {
          const customer = ref('patient_ref', readString(payload, 'patient_id'))
          const staff = ref('doctor', readString(payload, 'doctor_id'))
          const location = ref('office', readString(payload, 'office_id'))
          const product = ref('appointment_profile', readString(payload, 'profile_id'))
          const status = readString(payload, 'status')
          return [buildEnvelope(envelope, {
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
          })]
        }
        default:
          return []
      }
    },
  })
}

export function createDrChronoConnectorFromConfig(
  input: Readonly<Record<string, unknown>>,
  transport?: DrChronoTransport,
  policy?: EgressPolicy,
  oauth?: OAuthClientConfig,
): ConnectorDefinition {
  const parsed = parseDrChronoConfig(input)
  if (!parsed.ok)
    throw new ConnectorError('VALIDATION_FAILED', 'Stored DrChrono configuration is invalid')
  return createDrChronoConnector({
    config: parsed.value,
    ...(transport ? { transport } : {}),
    ...(policy ? { policy } : {}),
    ...(oauth ? { oauth } : {}),
  })
}
