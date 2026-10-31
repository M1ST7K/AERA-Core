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

export const DENTAL4WEB_CONNECTOR_KEY = 'dental4web'
export const DENTAL4WEB_CONNECTOR_VERSION = '1.0.0'
export const DENTAL4WEB_API_ORIGIN = 'https://api.dental4web.com.au'
const API_PREFIX = '/api/v1/'
const REQUEST_TIMEOUT_MS = 20_000
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024
const MAX_WATERMARK_IDS = 200

export type Dental4WebConfig = {
  orgId: string
  pageSize: number
}

export function parseDental4WebConfig(
  input: Readonly<Record<string, unknown>>,
): { ok: true; value: Dental4WebConfig } | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {}
  const rawOrg = input['orgId']
  const orgId = typeof rawOrg === 'string' ? rawOrg.trim() : ''
  if (
    !orgId ||
    orgId.length > 128 ||
    /[\u0000-\u001f\u007f]/.test(orgId)
  )
    errors['orgId'] = 'INVALID'

  const rawPageSize = input['pageSize'] ?? 100
  const pageSize =
    typeof rawPageSize === 'number' &&
    Number.isInteger(rawPageSize) &&
    rawPageSize >= 1 &&
    rawPageSize <= 500
      ? rawPageSize
      : undefined
  if (!pageSize) errors['pageSize'] = 'INVALID'

  return Object.keys(errors).length
    ? { ok: false, errors }
    : { ok: true, value: { orgId, pageSize: pageSize! } }
}

export const DENTAL4WEB_CAPABILITIES = defineCapabilities({
  patients: true,
  practitioners: true,
  locations: true,
  services: true,
  appointments: true,
  payments: false,
  verifiedRevenue: false,
  polling: true,
  historicalSync: true,
  incrementalSync: true,
  customStatuses: true,
  webhooks: false,
})

type Dental4WebResource = 'practitioners' | 'locations' | 'items' | 'appointments' | 'cancelled'
type DeltaResource = 'appointments' | 'cancelled'
type Watermark = { at: string; ids: string[] }
type ScanState = {
  v: 1
  r: number
  page: number
  resources: Dental4WebResource[]
  refDay?: string
  hw: Partial<Record<DeltaResource, Watermark>>
  pending: Partial<Record<DeltaResource, Watermark>>
}

const REF_RESOURCES: Dental4WebResource[] = ['practitioners', 'locations', 'items']
const DELTA_RESOURCES: Dental4WebResource[] = ['appointments', 'cancelled']

function sydneyParts(date: Date): Record<string, string> {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Australia/Sydney',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)
  return Object.fromEntries(parts.map((part) => [part.type, part.value]))
}

export function sydneyDate(date: Date): string {
  const p = sydneyParts(date)
  return `${p['year']}-${p['month']}-${p['day']}`
}

/**
 * Centaur timestamps are Australia/Sydney local wall-clock values without an offset. This helper
 * converts that explicit provider convention to an instant without ever treating the string as UTC.
 */
export function dental4WebLocalToIso(value: string): string | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d{1,6}))?$/.exec(
    value.trim(),
  )
  if (!match) return undefined
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6] ?? '0')
  const millisecond = Number((match[7] ?? '').slice(0, 3).padEnd(3, '0'))
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  )
    return undefined

  const wanted = Date.UTC(year, month - 1, day, hour, minute, second, millisecond)
  let candidate = wanted
  // Offset is obtained from Intl for the candidate date so DST is handled by the IANA zone.
  for (let i = 0; i < 3; i += 1) {
    const p = sydneyParts(new Date(candidate))
    const rendered = Date.UTC(
      Number(p['year']),
      Number(p['month']) - 1,
      Number(p['day']),
      Number(p['hour']),
      Number(p['minute']),
      Number(p['second']),
      millisecond,
    )
    const diff = wanted - rendered
    if (diff === 0) return new Date(candidate).toISOString()
    candidate += diff
  }
  const check = sydneyParts(new Date(candidate))
  if (
    Number(check['year']) !== year ||
    Number(check['month']) !== month ||
    Number(check['day']) !== day ||
    Number(check['hour']) !== hour ||
    Number(check['minute']) !== minute ||
    Number(check['second']) !== second
  )
    return undefined
  return new Date(candidate).toISOString()
}

function providerLocal(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d{1,6}))?$/.exec(
    value.trim(),
  )
  if (!match) return undefined
  const fraction = (match[7] ?? '').slice(0, 3).padEnd(3, '0')
  return `${match[1]}-${match[2]}-${match[3]} ${match[4]}:${match[5]}:${match[6] ?? '00'}.${fraction}`
}

function historyDate(ctx: ConnectorContext): string {
  const parsed = new Date(ctx.historyFrom)
  if (Number.isNaN(parsed.getTime()))
    throw new ConnectorError('VALIDATION_FAILED', 'Workspace history start is invalid')
  return sydneyDate(parsed)
}

function fresh(
  today: string,
  hw: Partial<Record<DeltaResource, Watermark>> = {},
  refDay?: string,
): ScanState {
  return {
    v: 1,
    r: 0,
    page: 1,
    resources: refDay === today ? [...DELTA_RESOURCES] : [...REF_RESOURCES, ...DELTA_RESOURCES],
    ...(refDay ? { refDay } : {}),
    hw,
    pending: {},
  }
}

function decodeCursor(cursor: string | null, today: string): ScanState {
  if (!cursor) return fresh(today)
  try {
    const state = JSON.parse(cursor) as ScanState
    if (
      state?.v !== 1 ||
      typeof state.r !== 'number' ||
      typeof state.page !== 'number' ||
      !Array.isArray(state.resources) ||
      !state.hw ||
      !state.pending ||
      !state.resources.every((resource) =>
        [...REF_RESOURCES, ...DELTA_RESOURCES].includes(resource),
      )
    )
      throw new Error('invalid')
    if (state.r >= state.resources.length) return fresh(today, state.hw, state.refDay)
    return state
  } catch {
    throw new ConnectorError('SYNC_CURSOR_INVALID', 'Dental4Web sync cursor could not be decoded')
  }
}

function idOf(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value)
  return undefined
}

function textOf(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function objectRecords(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item))
    : []
}

function pageOf(response: JsonResponse): { records: Array<Record<string, unknown>>; hasMore: boolean } {
  if (!response.body || typeof response.body !== 'object' || Array.isArray(response.body))
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Dental4Web response envelope is invalid')
  const body = response.body as Record<string, unknown>
  const records = objectRecords(body['data'])
  const pagination = body['pagination']
  if (!Array.isArray(body['data']) || !pagination || typeof pagination !== 'object' || Array.isArray(pagination))
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Dental4Web pagination envelope is invalid')
  const page = Number((pagination as Record<string, unknown>)['page'])
  const totalPages = Number((pagination as Record<string, unknown>)['total_pages'])
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(totalPages) || totalPages < page)
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Dental4Web pagination metadata is invalid')
  return { records, hasMore: page < totalPages }
}

function retryAfter(response: JsonResponse): number {
  const header = String(response.headers['retry-after'] ?? '')
  if (/^\d+$/.test(header)) return Math.min(3_600, Math.max(1, Number(header)))
  if (response.body && typeof response.body === 'object' && !Array.isArray(response.body)) {
    const body = response.body as Record<string, unknown>
    for (const key of ['retry_after_seconds', 'retry_after']) {
      const value = Number(body[key])
      if (Number.isFinite(value) && value > 0) return Math.min(3_600, Math.ceil(value))
    }
  }
  return 60
}

export function dental4WebStatusError(response: JsonResponse): ConnectorError {
  if (response.status === 401 || response.status === 403)
    return new ConnectorError('AUTH_INVALID', 'Dental4Web rejected the API key')
  if (response.status === 400)
    return new ConnectorError('AUTH_SCOPE_MISSING', 'Dental4Web rejected the organisation scope')
  if (response.status === 429)
    return new ConnectorError('RATE_LIMITED', 'Dental4Web rate limit reached', {
      retryAfterSeconds: retryAfter(response),
    })
  if (response.status >= 500)
    return new ConnectorError('PROVIDER_UNAVAILABLE', `Dental4Web HTTP ${response.status}`)
  if (response.status === 404 || response.status === 422)
    return new ConnectorError('PROVIDER_SCHEMA_CHANGED', `Dental4Web HTTP ${response.status}`)
  return new ConnectorError('VALIDATION_FAILED', `Dental4Web HTTP ${response.status}`)
}

export type Dental4WebTransport = RestTransport

type Dental4WebClient = {
  get(path: string, query?: Record<string, string>): Promise<JsonResponse>
}

function createClient(
  ctx: ConnectorContext,
  config: Dental4WebConfig,
  transport: Dental4WebTransport,
  policy: EgressPolicy,
): Dental4WebClient {
  const apiKey = ctx.credentials['apiKey']
  if (!apiKey) throw new ConnectorError('AUTH_INVALID', 'Dental4Web API key is missing')
  return {
    async get(path, query = {}) {
      const url = new URL(`${API_PREFIX}${path}`, DENTAL4WEB_API_ORIGIN)
      for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
      try {
        const response = await transport({
          url,
          headers: {
            Accept: 'application/json',
            'x-api-key': apiKey,
            'org-id': config.orgId,
          },
          policy,
          timeoutMs: REQUEST_TIMEOUT_MS,
          maxBytes: MAX_RESPONSE_BYTES,
        })
        if (response.status >= 200 && response.status < 300) return response
        throw dental4WebStatusError(response)
      } catch (error) {
        throw connectorErrorFromHttp(error)
      }
    },
  }
}

function appointmentLocal(record: Record<string, unknown>): string | undefined {
  const date = textOf(record, 'appointment_date')
  const time = textOf(record, 'start_time')
  if (!date || !time) return undefined
  return providerLocal(`${date} ${time}`)
}

function appointmentEvent(
  record: Record<string, unknown>,
  ctx: ConnectorContext,
): RawConnectorEvent | null {
  const id = idOf(record, 'appointment_id')
  if (!id) return null
  const updatedAt = providerLocal(record['updated_date'])
  if (!updatedAt)
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Dental4Web appointment has no updated_date')
  const patientId = idOf(record, 'patient_id')
  const practitionerId = idOf(record, 'practitioner_id')
  const locationId = idOf(record, 'location_id')
  const status = textOf(record, 'appointment_status')
  const localStart = appointmentLocal(record)
  const occurredAt = localStart ? dental4WebLocalToIso(localStart) : undefined
  const payload: Record<string, unknown> = {
    id,
    updated_at_local: updatedAt,
    ...(status ? { status: status.slice(0, 120) } : {}),
    ...(patientId ? { patient_id: patientId } : {}),
    ...(practitionerId ? { practitioner_id: practitionerId } : {}),
    ...(locationId ? { location_id: locationId } : {}),
    ...(localStart ? { starts_at_local: localStart } : {}),
  }
  return {
    providerEntityType: 'appointment',
    providerEntityId: id,
    eventType: 'updated',
    occurredAt: occurredAt ?? ctx.historyFrom,
    providerVersion: updatedAt,
    payload,
  }
}

function cancelledEvent(
  record: Record<string, unknown>,
  ctx: ConnectorContext,
): RawConnectorEvent | null {
  const id = idOf(record, 'appointment_id')
  if (!id) return null
  const cancelledAt = providerLocal(record['cancel_date'])
  if (!cancelledAt)
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Dental4Web cancellation has no cancel_date')
  const patientId = idOf(record, 'patient_id')
  const practitionerId = idOf(record, 'practitioner_id')
  const locationId = idOf(record, 'location_id')
  const payload: Record<string, unknown> = {
    id,
    status: 'cancelled',
    cancelled_at_local: cancelledAt,
    ...(patientId ? { patient_id: patientId } : {}),
    ...(practitionerId ? { practitioner_id: practitionerId } : {}),
    ...(locationId ? { location_id: locationId } : {}),
  }
  return {
    providerEntityType: 'appointment',
    providerEntityId: id,
    eventType: 'updated',
    occurredAt: dental4WebLocalToIso(cancelledAt) ?? ctx.historyFrom,
    providerVersion: `cancelled:${cancelledAt}`,
    payload,
  }
}

function referenceEvent(
  resource: Exclude<Dental4WebResource, DeltaResource>,
  record: Record<string, unknown>,
  ctx: ConnectorContext,
): RawConnectorEvent | null {
  const spec =
    resource === 'practitioners'
      ? { id: 'practitioner_id', label: 'full_name', type: 'practitioner' }
      : resource === 'locations'
        ? { id: 'location_id', label: 'location_name', type: 'location' }
        : { id: 'item_code', label: 'description', type: 'item' }
  const id = idOf(record, spec.id)
  if (!id) return null
  const label = textOf(record, spec.label)
  const updatedAt = providerLocal(record['updated_date'])
  const payload = {
    id,
    ...(label ? { label: label.slice(0, 160) } : {}),
    ...(updatedAt ? { updated_at_local: updatedAt } : {}),
  }
  return {
    providerEntityType: spec.type,
    providerEntityId: id,
    eventType: 'snapshot',
    occurredAt: updatedAt ? dental4WebLocalToIso(updatedAt) ?? ctx.historyFrom : ctx.historyFrom,
    providerVersion: updatedAt ?? `sha256:${sha256(stableStringify(payload))}`,
    payload,
  }
}

export function projectDental4WebRecord(
  resource: Dental4WebResource,
  record: Record<string, unknown>,
  ctx: ConnectorContext,
): RawConnectorEvent | null {
  if (resource === 'appointments') return appointmentEvent(record, ctx)
  if (resource === 'cancelled') return cancelledEvent(record, ctx)
  return referenceEvent(resource, record, ctx)
}

function deltaAt(resource: DeltaResource, event: RawConnectorEvent): string {
  if (resource === 'cancelled') {
    const value = readString(event.payload, 'cancelled_at_local')
    if (!value)
      throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Dental4Web cancellation watermark is missing')
    return value
  }
  const value = readString(event.payload, 'updated_at_local')
  if (!value)
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Dental4Web appointment watermark is missing')
  return value
}

function recordWatermark(
  state: ScanState,
  resource: DeltaResource,
  at: string,
  id: string,
): void {
  const seen = state.pending[resource] ?? state.hw[resource]
  if (!seen || at > seen.at) state.pending[resource] = { at, ids: [id] }
  else if (at === seen.at)
    state.pending[resource] = {
      at,
      ids: [...new Set([...seen.ids, id])].slice(0, MAX_WATERMARK_IDS),
    }
}

function skipByWatermark(
  state: ScanState,
  resource: DeltaResource,
  at: string,
  id: string,
): boolean {
  const watermark = state.hw[resource]
  if (!watermark) return false
  return at < watermark.at || (at === watermark.at && watermark.ids.includes(id))
}

function deltaFromDate(state: ScanState, resource: DeltaResource, ctx: ConnectorContext): string {
  const at = state.hw[resource]?.at
  return at ? at.slice(0, 10) : historyDate(ctx)
}

export type Dental4WebConnectorOptions = {
  config: Dental4WebConfig
  transport?: Dental4WebTransport
  policy?: EgressPolicy
}

export function createDental4WebConnector(options: Dental4WebConnectorOptions): ConnectorDefinition {
  const { config } = options
  const transport = options.transport ?? safeGetJson
  const policy = options.policy ?? DEFAULT_EGRESS_POLICY
  const capabilities = DENTAL4WEB_CAPABILITIES

  async function scan(ctx: ConnectorContext, cursor: string | null): Promise<SyncBatch> {
    const today = sydneyDate(ctx.now())
    const state = decodeCursor(cursor, today)
    const client = createClient(ctx, config, transport, policy)
    const events: RawConnectorEvent[] = []
    const warnings: string[] = []

    while (state.r < state.resources.length) {
      const resource = state.resources[state.r]!
      const query: Record<string, string> = {
        page: String(state.page),
        per_page: String(config.pageSize),
      }
      let path: string = resource
      if (resource === 'appointments') {
        path = 'appointments'
        query['mode'] = '1'
        query['from_date'] = deltaFromDate(state, 'appointments', ctx)
        query['to_date'] = today
      } else if (resource === 'cancelled') {
        path = 'appointments/cancelled'
        query['mode'] = '1'
        query['from_date'] = deltaFromDate(state, 'cancelled', ctx)
        query['to_date'] = today
      }

      const result = pageOf(await client.get(path, query))
      for (const record of result.records) {
        const event = projectDental4WebRecord(resource, record, ctx)
        if (!event) {
          warnings.push(`dental4web_missing_id:${resource}`)
          continue
        }
        if (resource === 'appointments' || resource === 'cancelled') {
          const at = deltaAt(resource, event)
          if (skipByWatermark(state, resource, at, event.providerEntityId)) continue
          recordWatermark(state, resource, at, event.providerEntityId)
        }
        events.push(event)
      }

      if (result.hasMore) {
        state.page += 1
        return {
          events,
          nextCursor: JSON.stringify(state),
          hasMore: true,
          ...(warnings.length ? { warnings } : {}),
        }
      }

      if (resource === 'appointments' || resource === 'cancelled') {
        const pending = state.pending[resource]
        if (pending) state.hw[resource] = pending
        delete state.pending[resource]
      }
      if (resource === 'items') state.refDay = today
      state.r += 1
      state.page = 1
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

  const ref = (type: string, value: string | undefined): EntityRef | undefined =>
    value ? { providerEntityType: type, providerEntityId: value } : undefined

  return defineConnector({
    key: DENTAL4WEB_CONNECTOR_KEY,
    displayName: 'Dental4Windows / Dental4Web',
    version: DENTAL4WEB_CONNECTOR_VERSION,
    categories: ['healthcare'],
    emits: ['customer', 'staff_member', 'location', 'product_or_service', 'booking'],
    authStrategy: { kind: 'static_token', fields: ['apiKey'] },
    capabilities,

    async testConnection(ctx) {
      try {
        const client = createClient(ctx, config, transport, policy)
        pageOf(
          await client.get('practitioners', {
            page: '1',
            per_page: '1',
          }),
        )
        return { ok: true, accountDescriptor: config.orgId, capabilities }
      } catch (error) {
        const typed = connectorErrorFromHttp(error)
        return { ok: false, code: typed.code, message: typed.message }
      }
    },

    async startInitialSync(ctx) {
      return {
        cursor: null,
        historyFrom: ctx.historyFrom,
        resources: [...REF_RESOURCES, ...DELTA_RESOURCES],
      }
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
          { providerEntityType: 'practitioner', fields: [{ name: 'id', type: 'string' }] },
          { providerEntityType: 'location', fields: [{ name: 'id', type: 'string' }] },
          { providerEntityType: 'item', fields: [{ name: 'id', type: 'string' }] },
          {
            providerEntityType: 'appointment',
            fields: [
              { name: 'id', type: 'string' },
              { name: 'status', type: 'string' },
              { name: 'patient_id', type: 'string' },
              { name: 'practitioner_id', type: 'string' },
              { name: 'location_id', type: 'string' },
              { name: 'updated_at_local', type: 'date-time-local' },
            ],
            statuses: [],
          },
        ],
      }
    },

    async normalize({ envelope, payload }): Promise<NormalizedEnvelope[]> {
      const presentFields = presentFieldsOf(payload)
      switch (envelope.providerEntityType) {
        case 'practitioner':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'staff_member',
              attributes: {
                displayLabel:
                  readString(payload, 'label') ?? `Dental4Web Practitioner #${envelope.providerEntityId}`,
              },
              presentFields,
            }),
          ]
        case 'location':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'location',
              attributes: {
                displayLabel:
                  readString(payload, 'label') ?? `Dental4Web Location #${envelope.providerEntityId}`,
              },
              presentFields,
            }),
          ]
        case 'item':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'product_or_service',
              attributes: {
                displayLabel:
                  readString(payload, 'label') ?? `Dental4Web Service #${envelope.providerEntityId}`,
              },
              presentFields,
            }),
          ]
        case 'appointment': {
          const patientId = readString(payload, 'patient_id')
          const customer = ref('patient', patientId)
          const staff = ref('practitioner', readString(payload, 'practitioner_id'))
          const location = ref('location', readString(payload, 'location_id'))
          const normalized: NormalizedEnvelope[] = []
          if (patientId)
            normalized.push(
              buildEnvelope(envelope, {
                canonicalType: 'customer',
                source: { providerEntityType: 'patient', providerEntityId: patientId },
                attributes: { displayLabel: `Dental4Web Patient #${patientId}` },
                presentFields: ['patient_id'],
              }),
            )
          normalized.push(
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
              },
              presentFields,
            }),
          )
          return normalized
        }
        default:
          return []
      }
    },
  })
}

export function createDental4WebConnectorFromConfig(
  input: Readonly<Record<string, unknown>>,
  transport?: Dental4WebTransport,
  policy?: EgressPolicy,
): ConnectorDefinition {
  const parsed = parseDental4WebConfig(input)
  if (!parsed.ok)
    throw new ConnectorError('VALIDATION_FAILED', 'Stored Dental4Web configuration is invalid')
  return createDental4WebConnector({
    config: parsed.value,
    ...(transport ? { transport } : {}),
    ...(policy ? { policy } : {}),
  })
}
