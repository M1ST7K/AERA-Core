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

export const OPENDENTAL_CONNECTOR_KEY = 'opendental'
export const OPENDENTAL_CONNECTOR_VERSION = '1.0.0'
export const OPENDENTAL_API_ORIGIN = 'https://api.opendental.com'
const API_PREFIX = '/api/v1/'
const REQUEST_TIMEOUT_MS = 20_000
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024
const MAX_WATERMARK_IDS = 500

export type OpenDentalConfig = { pageSize: number }

export function parseOpenDentalConfig(
  input: Readonly<Record<string, unknown>>,
): { ok: true; value: OpenDentalConfig } | { ok: false; errors: Record<string, string> } {
  const rawPageSize = input['pageSize'] ?? 100
  if (
    typeof rawPageSize !== 'number' ||
    !Number.isInteger(rawPageSize) ||
    rawPageSize < 1 ||
    rawPageSize > 100
  )
    return { ok: false, errors: { pageSize: 'INVALID' } }
  return { ok: true, value: { pageSize: rawPageSize } }
}

export const OPENDENTAL_CAPABILITIES = defineCapabilities({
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

type OpenDentalResource = 'providers' | 'clinics' | 'appointmenttypes' | 'appointments'
type DeltaResource = 'providers' | 'appointments'
type Watermark = { at: string; ids: string[] }
type ScanState = {
  v: 1
  r: number
  offset: number
  resources: OpenDentalResource[]
  refDay?: string
  hw: Partial<Record<DeltaResource, Watermark>>
  barrier: Partial<Record<DeltaResource, Watermark>>
}

const DELTA_RESOURCES: OpenDentalResource[] = ['providers', 'appointments']
const FULL_RESOURCES: OpenDentalResource[] = ['providers', 'clinics', 'appointmenttypes', 'appointments']

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10)
}

/** Open Dental default DateTime values are office-local wall-clock strings without an offset. */
export function openDentalLocalTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(value.trim())
  if (!match) return undefined
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  const probe = new Date(Date.UTC(year, month - 1, day, hour, minute, second))
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day ||
    probe.getUTCHours() !== hour ||
    probe.getUTCMinutes() !== minute ||
    probe.getUTCSeconds() !== second
  )
    return undefined
  return `${match[1]}-${match[2]}-${match[3]} ${match[4]}:${match[5]}:${match[6]}`
}

/** Arithmetic on the provider wall-clock tuple only; this is not a timezone conversion. */
export function openDentalLocalMinusOneSecond(value: string): string {
  const normalized = openDentalLocalTimestamp(value)
  if (!normalized) throw new ConnectorError('SYNC_CURSOR_INVALID', 'Open Dental watermark is invalid')
  const [date, time] = normalized.split(' ')
  const [year, month, day] = date!.split('-').map(Number)
  const [hour, minute, second] = time!.split(':').map(Number)
  const instant = new Date(Date.UTC(year!, month! - 1, day!, hour!, minute!, second! - 1))
  return instant.toISOString().slice(0, 19).replace('T', ' ')
}

function historyDate(ctx: ConnectorContext): string {
  const parsed = new Date(ctx.historyFrom)
  if (Number.isNaN(parsed.getTime()))
    throw new ConnectorError('VALIDATION_FAILED', 'Workspace history start is invalid')
  return parsed.toISOString().slice(0, 10)
}

function fresh(
  today: string,
  hw: Partial<Record<DeltaResource, Watermark>> = {},
  refDay?: string,
): ScanState {
  return {
    v: 1,
    r: 0,
    offset: 0,
    resources: refDay === today ? [...DELTA_RESOURCES] : [...FULL_RESOURCES],
    ...(refDay ? { refDay } : {}),
    hw,
    barrier: {},
  }
}

function decodeCursor(cursor: string | null, today: string): ScanState {
  if (!cursor) return fresh(today)
  try {
    const state = JSON.parse(cursor) as ScanState
    if (
      state?.v !== 1 ||
      typeof state.r !== 'number' ||
      typeof state.offset !== 'number' ||
      !Number.isInteger(state.offset) ||
      state.offset < 0 ||
      !Array.isArray(state.resources) ||
      !state.resources.every((resource) => FULL_RESOURCES.includes(resource)) ||
      !state.hw ||
      !state.barrier
    )
      throw new Error('invalid')
    if (state.r >= state.resources.length) return fresh(today, state.hw, state.refDay)
    return state
  } catch {
    throw new ConnectorError('SYNC_CURSOR_INVALID', 'Open Dental sync cursor could not be decoded')
  }
}

function idOf(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value)
  return undefined
}

function textOf(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function objectRecords(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value)
    ? value.filter(
        (item): item is Record<string, unknown> =>
          !!item && typeof item === 'object' && !Array.isArray(item),
      )
    : []
}

function pageOf(
  response: JsonResponse,
  pageSize: number,
): { records: Array<Record<string, unknown>>; hasMore: boolean } {
  if (!Array.isArray(response.body))
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Open Dental list response is not an array')
  const records = objectRecords(response.body)
  if (records.length !== response.body.length)
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Open Dental list contains invalid rows')
  return { records, hasMore: records.length === pageSize }
}

function errorText(response: JsonResponse): string {
  if (typeof response.body === 'string') return response.body.toLowerCase().slice(0, 500)
  if (response.body && typeof response.body === 'object' && !Array.isArray(response.body)) {
    const body = response.body as Record<string, unknown>
    for (const key of ['error', 'message', 'Message']) {
      const value = body[key]
      if (typeof value === 'string') return value.toLowerCase().slice(0, 500)
    }
  }
  return ''
}

function retryAfterSeconds(response: JsonResponse): number {
  const raw = String(response.headers['retry-after'] ?? '')
  if (/^\d+$/.test(raw)) return Math.min(3_600, Math.max(1, Number(raw)))
  const date = Date.parse(raw)
  if (Number.isFinite(date)) return Math.min(3_600, Math.max(1, Math.ceil((date - Date.now()) / 1_000)))
  return 60
}

export function openDentalStatusError(response: JsonResponse): ConnectorError {
  if (response.status === 401) {
    const text = errorText(response)
    if (text.includes('permission'))
      return new ConnectorError('AUTH_SCOPE_MISSING', 'Open Dental API permission is missing')
    if (text.includes('expired'))
      return new ConnectorError('AUTH_EXPIRED', 'Open Dental credentials expired')
    if (text.includes('revoked') || text.includes('disabled'))
      return new ConnectorError('AUTH_REVOKED', 'Open Dental credentials were revoked or disabled')
    return new ConnectorError('AUTH_INVALID', 'Open Dental rejected the API credentials')
  }
  if (response.status === 429)
    return new ConnectorError('RATE_LIMITED', 'Open Dental rate limit reached', {
      retryAfterSeconds: retryAfterSeconds(response),
    })
  if (response.status === 410 || response.status === 404)
    return new ConnectorError('PROVIDER_SCHEMA_CHANGED', `Open Dental HTTP ${response.status}`)
  if (response.status === 400 || response.status === 504 || response.status >= 500)
    return new ConnectorError('PROVIDER_UNAVAILABLE', `Open Dental HTTP ${response.status}`)
  return new ConnectorError('VALIDATION_FAILED', `Open Dental HTTP ${response.status}`)
}

export type OpenDentalTransport = RestTransport

type OpenDentalClient = {
  get(path: string, query?: Record<string, string>): Promise<JsonResponse>
}

function createClient(
  ctx: ConnectorContext,
  transport: OpenDentalTransport,
  policy: EgressPolicy,
): OpenDentalClient {
  const developerKey = ctx.credentials['developerKey']?.trim() ?? ''
  const customerKey = ctx.credentials['customerKey']?.trim() ?? ''
  if (!developerKey || !customerKey)
    throw new ConnectorError('AUTH_INVALID', 'Open Dental developer/customer key is missing')
  if (
    developerKey.length > 256 ||
    customerKey.length > 256 ||
    /[\s/]/.test(developerKey) ||
    /[\s/]/.test(customerKey)
  )
    throw new ConnectorError('AUTH_INVALID', 'Open Dental developer/customer key is malformed')

  return {
    async get(path, query = {}) {
      const url = new URL(`${API_PREFIX}${path}`, OPENDENTAL_API_ORIGIN)
      for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
      try {
        const response = await transport({
          url,
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            Authorization: `ODFHIR ${developerKey}/${customerKey}`,
            'User-Agent': `AERA-OpenDental-Connector/${OPENDENTAL_CONNECTOR_VERSION}`,
          },
          policy,
          timeoutMs: REQUEST_TIMEOUT_MS,
          maxBytes: MAX_RESPONSE_BYTES,
        })
        if (response.status >= 200 && response.status < 300) return response
        throw openDentalStatusError(response)
      } catch (error) {
        throw connectorErrorFromHttp(error)
      }
    },
  }
}

function providerEvent(
  record: Record<string, unknown>,
  ctx: ConnectorContext,
): RawConnectorEvent | null {
  const id = idOf(record, 'ProvNum')
  if (!id) return null
  const label = textOf(record, 'Abbr')
  const status = textOf(record, 'ProvStatus')
  const updatedAt = openDentalLocalTimestamp(record['DateTStamp'])
  const payload: Record<string, unknown> = {
    id,
    ...(label ? { label: label.slice(0, 80) } : {}),
    ...(status ? { status: status.slice(0, 80) } : {}),
    ...(updatedAt ? { updated_at_local: updatedAt } : {}),
  }
  return {
    providerEntityType: 'provider',
    providerEntityId: id,
    eventType: 'snapshot',
    occurredAt: ctx.now().toISOString(),
    providerVersion: updatedAt ?? `sha256:${sha256(stableStringify(payload))}`,
    payload,
  }
}

function clinicEvent(
  record: Record<string, unknown>,
  ctx: ConnectorContext,
): RawConnectorEvent | null {
  const id = idOf(record, 'ClinicNum')
  if (!id) return null
  const label = textOf(record, 'Description') ?? textOf(record, 'Abbr')
  const hidden = textOf(record, 'IsHidden')
  const payload: Record<string, unknown> = {
    id,
    ...(label ? { label: label.slice(0, 160) } : {}),
    ...(hidden ? { hidden: hidden === 'true' } : {}),
  }
  return {
    providerEntityType: 'clinic',
    providerEntityId: id,
    eventType: 'snapshot',
    occurredAt: ctx.now().toISOString(),
    providerVersion: `sha256:${sha256(stableStringify(payload))}`,
    payload,
  }
}

function appointmentTypeEvent(
  record: Record<string, unknown>,
  ctx: ConnectorContext,
): RawConnectorEvent | null {
  const id = idOf(record, 'AppointmentTypeNum')
  if (!id) return null
  const label = textOf(record, 'AppointmentTypeName')
  const hidden = textOf(record, 'IsHidden')
  const payload: Record<string, unknown> = {
    id,
    ...(label ? { label: label.slice(0, 160) } : {}),
    ...(hidden ? { hidden: hidden === 'true' } : {}),
  }
  return {
    providerEntityType: 'appointment_type',
    providerEntityId: id,
    eventType: 'snapshot',
    occurredAt: ctx.now().toISOString(),
    providerVersion: `sha256:${sha256(stableStringify(payload))}`,
    payload,
  }
}

function appointmentEvents(
  record: Record<string, unknown>,
  ctx: ConnectorContext,
): RawConnectorEvent[] {
  const id = idOf(record, 'AptNum')
  if (!id) return []
  const patientId = idOf(record, 'PatNum')
  const providerId = idOf(record, 'ProvNum')
  const clinicId = idOf(record, 'ClinicNum')
  const appointmentTypeId = idOf(record, 'AppointmentTypeNum')
  const status = textOf(record, 'AptStatus')
  const startsAt = openDentalLocalTimestamp(record['AptDateTime'])
  const updatedAt = openDentalLocalTimestamp(record['DateTStamp'])
  if (!updatedAt)
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Open Dental appointment has no DateTStamp')
  const payload: Record<string, unknown> = {
    id,
    updated_at_local: updatedAt,
    ...(status ? { status: status.slice(0, 80) } : {}),
    ...(patientId ? { patient_id: patientId } : {}),
    ...(providerId ? { provider_id: providerId } : {}),
    ...(clinicId ? { clinic_id: clinicId } : {}),
    ...(appointmentTypeId ? { appointment_type_id: appointmentTypeId } : {}),
    ...(startsAt ? { starts_at_local: startsAt } : {}),
  }
  const booking: RawConnectorEvent = {
    providerEntityType: 'appointment',
    providerEntityId: id,
    eventType: 'updated',
    occurredAt: ctx.now().toISOString(),
    providerVersion: updatedAt,
    payload,
  }
  return patientId
    ? [
        {
          providerEntityType: 'patient_ref',
          providerEntityId: patientId,
          eventType: 'snapshot',
          occurredAt: ctx.now().toISOString(),
          providerVersion: 'patient-ref-v1',
          payload: { id: patientId },
        },
        booking,
      ]
    : [booking]
}

export function projectOpenDentalRecord(
  resource: OpenDentalResource,
  record: Record<string, unknown>,
  ctx: ConnectorContext,
): RawConnectorEvent[] {
  if (resource === 'appointments') return appointmentEvents(record, ctx)
  const event =
    resource === 'providers'
      ? providerEvent(record, ctx)
      : resource === 'clinics'
        ? clinicEvent(record, ctx)
        : appointmentTypeEvent(record, ctx)
  return event ? [event] : []
}

function updatedAtOf(record: Record<string, unknown>): string | undefined {
  return openDentalLocalTimestamp(record['DateTStamp'])
}

function serverTimeOf(records: Array<Record<string, unknown>>): string | undefined {
  const values = records
    .map((record) => openDentalLocalTimestamp(record['serverDateTime']))
    .filter((value): value is string => !!value)
    .sort()
  return values[0]
}

function maxUpdatedAt(records: Array<Record<string, unknown>>): string | undefined {
  const values = records
    .map((record) => updatedAtOf(record))
    .filter((value): value is string => !!value)
    .sort()
  return values.at(-1)
}

function skipByWatermark(
  watermark: Watermark | undefined,
  at: string | undefined,
  id: string,
): boolean {
  if (!watermark || !at) return false
  return at < watermark.at || (at === watermark.at && watermark.ids.includes(id))
}

function noteBarrierIds(
  state: ScanState,
  resource: DeltaResource,
  records: Array<Record<string, unknown>>,
): void {
  const barrier = state.barrier[resource]
  if (!barrier) return
  for (const record of records) {
    const id = idOf(record, resource === 'providers' ? 'ProvNum' : 'AptNum')
    const at = updatedAtOf(record)
    if (!id || at !== barrier.at) continue
    if (!barrier.ids.includes(id) && barrier.ids.length < MAX_WATERMARK_IDS) barrier.ids.push(id)
  }
}

export type OpenDentalConnectorOptions = {
  config: OpenDentalConfig
  transport?: OpenDentalTransport
  policy?: EgressPolicy
}

export function createOpenDentalConnector(options: OpenDentalConnectorOptions): ConnectorDefinition {
  const { config } = options
  const transport = options.transport ?? safeGetJson
  const policy = options.policy ?? DEFAULT_EGRESS_POLICY
  const capabilities = OPENDENTAL_CAPABILITIES

  async function scan(ctx: ConnectorContext, cursor: string | null): Promise<SyncBatch> {
    const today = utcDay(ctx.now())
    const state = decodeCursor(cursor, today)
    const client = createClient(ctx, transport, policy)
    const events: RawConnectorEvent[] = []
    const warnings: string[] = []

    while (state.r < state.resources.length) {
      const resource = state.resources[state.r]!
      const query: Record<string, string> = {
        Limit: String(config.pageSize),
        Offset: String(state.offset),
      }
      if (resource === 'providers' || resource === 'appointments') {
        const watermark = state.hw[resource]
        if (watermark) query['DateTStamp'] = openDentalLocalMinusOneSecond(watermark.at)
        else if (resource === 'appointments') query['dateStart'] = historyDate(ctx)
      }

      const page = pageOf(await client.get(resource, query), config.pageSize)
      if (resource === 'providers' || resource === 'appointments') {
        if (!state.barrier[resource]) {
          const barrierAt = serverTimeOf(page.records) ?? maxUpdatedAt(page.records)
          if (barrierAt) state.barrier[resource] = { at: barrierAt, ids: [] }
          else if (page.records.length > 0) warnings.push(`opendental_missing_server_datetime:${resource}`)
        }
        noteBarrierIds(state, resource, page.records)
      }

      for (const record of page.records) {
        if (resource === 'providers' || resource === 'appointments') {
          const id = idOf(record, resource === 'providers' ? 'ProvNum' : 'AptNum')
          const updatedAt = updatedAtOf(record)
          if (id && skipByWatermark(state.hw[resource], updatedAt, id)) continue
        }
        const projected = projectOpenDentalRecord(resource, record, ctx)
        if (projected.length === 0) {
          warnings.push(`opendental_missing_id:${resource}`)
          continue
        }
        events.push(...projected)
      }

      if (page.hasMore) {
        state.offset += config.pageSize
        return {
          events,
          nextCursor: JSON.stringify(state),
          hasMore: true,
          ...(warnings.length ? { warnings } : {}),
        }
      }

      if (resource === 'providers' || resource === 'appointments') {
        const barrier = state.barrier[resource]
        if (barrier) state.hw[resource] = barrier
        delete state.barrier[resource]
      }
      if (resource === 'appointmenttypes') state.refDay = today
      state.r += 1
      state.offset = 0
      if (events.length > 0 && state.r < state.resources.length)
        return {
          events,
          nextCursor: JSON.stringify(state),
          hasMore: true,
          ...(warnings.length ? { warnings } : {}),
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
    value && value !== '0' ? { providerEntityType, providerEntityId: value } : undefined

  return defineConnector({
    key: OPENDENTAL_CONNECTOR_KEY,
    displayName: 'Open Dental',
    version: OPENDENTAL_CONNECTOR_VERSION,
    categories: ['healthcare'],
    emits: ['customer', 'staff_member', 'location', 'product_or_service', 'booking'],
    authStrategy: { kind: 'static_token', fields: ['developerKey', 'customerKey'] },
    capabilities,

    async testConnection(ctx) {
      try {
        const client = createClient(ctx, transport, policy)
        pageOf(await client.get('providers', { Limit: '1', Offset: '0' }), 1)
        return { ok: true, accountDescriptor: 'Open Dental', capabilities }
      } catch (error) {
        const typed = error instanceof ConnectorError ? error : connectorErrorFromHttp(error)
        return { ok: false, code: typed.code, message: typed.message }
      }
    },

    async startInitialSync(ctx) {
      return { cursor: null, historyFrom: ctx.historyFrom, resources: [...FULL_RESOURCES] }
    },

    runIncrementalSync(ctx, cursor) {
      return scan(ctx, cursor)
    },

    reconcile(ctx, cursor) {
      return scan(ctx, cursor)
    },

    async getSchemaMetadata() {
      return {
        entities: [
          { providerEntityType: 'patient_ref', fields: [{ name: 'id', type: 'string' }] },
          {
            providerEntityType: 'provider',
            fields: [
              { name: 'id', type: 'string' },
              { name: 'label', type: 'string' },
              { name: 'status', type: 'string' },
            ],
          },
          {
            providerEntityType: 'clinic',
            fields: [
              { name: 'id', type: 'string' },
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
            providerEntityType: 'appointment',
            fields: [
              { name: 'id', type: 'string' },
              { name: 'status', type: 'string' },
              { name: 'patient_id', type: 'string' },
              { name: 'provider_id', type: 'string' },
              { name: 'clinic_id', type: 'string' },
              { name: 'appointment_type_id', type: 'string' },
              { name: 'starts_at_local', type: 'date-time-local' },
              { name: 'updated_at_local', type: 'date-time-local' },
            ],
            statuses: [
              'Scheduled',
              'Complete',
              'UnschedList',
              'ASAP',
              'Broken',
              'Planned',
              'PtNote',
              'PtNoteCompleted',
            ],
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
              attributes: { displayLabel: `Open Dental Patient #${envelope.providerEntityId}` },
              presentFields,
            }),
          ]
        case 'provider':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'staff_member',
              attributes: {
                displayLabel:
                  readString(payload, 'label') ?? `Open Dental Provider #${envelope.providerEntityId}`,
              },
              presentFields,
            }),
          ]
        case 'clinic':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'location',
              attributes: {
                displayLabel:
                  readString(payload, 'label') ?? `Open Dental Clinic #${envelope.providerEntityId}`,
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
                  readString(payload, 'label') ??
                  `Open Dental Appointment Type #${envelope.providerEntityId}`,
              },
              presentFields,
            }),
          ]
        case 'appointment': {
          const customer = ref('patient_ref', readString(payload, 'patient_id'))
          const staff = ref('provider', readString(payload, 'provider_id'))
          const location = ref('clinic', readString(payload, 'clinic_id'))
          const product = ref('appointment_type', readString(payload, 'appointment_type_id'))
          return [
            buildEnvelope(envelope, {
              canonicalType: 'booking',
              attributes: {},
              nativeStatus: readString(payload, 'status') ?? '',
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

export function createOpenDentalConnectorFromConfig(
  input: Readonly<Record<string, unknown>>,
  transport?: OpenDentalTransport,
  policy?: EgressPolicy,
): ConnectorDefinition {
  const parsed = parseOpenDentalConfig(input)
  if (!parsed.ok)
    throw new ConnectorError('VALIDATION_FAILED', 'Stored Open Dental configuration is invalid')
  return createOpenDentalConnector({
    config: parsed.value,
    ...(transport ? { transport } : {}),
    ...(policy ? { policy } : {}),
  })
}
