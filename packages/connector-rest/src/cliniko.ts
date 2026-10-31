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
import { defineCapabilities, type CanonicalType, type ErrorCode } from '@aera/domain'
import { connectorErrorFromHttp, type RestTransport } from './connector'
import { DEFAULT_EGRESS_POLICY, type EgressPolicy } from './egress'
import { safeGetJson, type JsonResponse, type SafeRequest } from './http'

export const CLINIKO_CONNECTOR_KEY = 'cliniko'
export const CLINIKO_CONNECTOR_VERSION = '1.0.0'
export const CLINIKO_API_VERSION = 'v1'

export const CLINIKO_RESOURCES = [
  'businesses',
  'practitioners',
  'appointment_types',
  'bookings',
] as const
export type ClinikoResource = (typeof CLINIKO_RESOURCES)[number]

export type ClinikoConfig = { pageSize: number }
export type ClinikoOptions = {
  config: ClinikoConfig
  policy?: EgressPolicy
  transport?: RestTransport
}

const SHARD = /^[a-z]{2}\d{1,2}$/i
const API_KEY = /^[\x21-\x7e]{8,2048}$/
const MAX_PATIENT_REFS_PER_BOOKING = 100

type Watermark = { at: string; ids: string[] }
type ScanState = {
  v: 1
  mode: 'incremental' | 'full'
  r: number
  nextUrl: string | null
  hw: Partial<Record<ClinikoResource, Watermark>>
  pending: Partial<Record<ClinikoResource, Watermark>>
}

const ROOT_BY_RESOURCE: Record<ClinikoResource, string> = {
  businesses: 'businesses',
  practitioners: 'practitioners',
  appointment_types: 'appointment_types',
  bookings: 'bookings',
}

const PROVIDER_TYPE: Record<Exclude<ClinikoResource, 'bookings'>, string> = {
  businesses: 'business',
  practitioners: 'practitioner',
  appointment_types: 'appointment_type',
}

const CANONICAL_BY_PROVIDER_TYPE: Record<string, CanonicalType> = {
  patient_ref: 'customer',
  business: 'location',
  practitioner: 'staff_member',
  appointment_type: 'product_or_service',
  booking: 'booking',
}

export const CLINIKO_CAPABILITIES = defineCapabilities({
  patients: true,
  practitioners: true,
  locations: true,
  appointments: true,
  services: true,
  outcomes: true,
  payments: false,
  invoices: false,
  verifiedRevenue: false,
  expectedValue: false,
  polling: true,
  historicalSync: true,
  incrementalSync: true,
  customStatuses: true,
})

export function parseClinikoConfig(
  input: Readonly<Record<string, unknown>>,
): { ok: true; value: ClinikoConfig } | { ok: false; errors: Record<string, string> } {
  const raw = input['pageSize'] ?? 100
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 100)
    return { ok: false, errors: { pageSize: 'INVALID' } }
  return { ok: true, value: { pageSize: raw } }
}

export function clinikoShardFromApiKey(apiKey: string): string {
  const trimmed = apiKey.trim()
  if (!API_KEY.test(trimmed))
    throw new ConnectorError('AUTH_INVALID', 'Cliniko API key is missing or malformed')
  const suffix = /-([a-z]{2}\d{1,2})$/i.exec(trimmed)?.[1]
  if (!suffix) return 'au1'
  if (!SHARD.test(suffix)) throw new ConnectorError('AUTH_INVALID', 'Cliniko API key shard is invalid')
  return suffix.toLowerCase()
}

export function clinikoBaseUrl(apiKey: string): URL {
  const shard = clinikoShardFromApiKey(apiKey)
  return new URL(`https://api.${shard}.cliniko.com/${CLINIKO_API_VERSION}/`)
}

function apiKeyOf(ctx: ConnectorContext): string {
  const apiKey = ctx.credentials['apiKey']?.trim() ?? ''
  clinikoShardFromApiKey(apiKey)
  return apiKey
}

function authorization(apiKey: string): string {
  return `Basic ${Buffer.from(`${apiKey}:`, 'utf8').toString('base64')}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function idOf(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value)
  return undefined
}

function iso(value: unknown): string | undefined {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) return undefined
  return new Date(value).toISOString()
}

function linkedId(
  value: unknown,
  expectedCollection: string,
  base: URL,
): string | undefined {
  if (!isRecord(value) || !isRecord(value['links']) || typeof value['links']['self'] !== 'string')
    return undefined
  let url: URL
  try {
    url = new URL(value['links']['self'])
  } catch {
    return undefined
  }
  if (url.origin !== base.origin) return undefined
  const match = new RegExp(`/${CLINIKO_API_VERSION}/${expectedCollection}/([^/?#]+)$`).exec(url.pathname)
  return match?.[1]
}

function patientIdsOf(record: Record<string, unknown>, base: URL): string[] {
  const ids: string[] = []
  if (Array.isArray(record['patient_ids'])) {
    for (const value of record['patient_ids']) {
      const id = idOf(value)
      if (id) ids.push(id)
      if (ids.length >= MAX_PATIENT_REFS_PER_BOOKING) break
    }
  }
  const linked = linkedId(record['patient'], 'patients', base)
  if (linked) ids.push(linked)
  return [...new Set(ids)].slice(0, MAX_PATIENT_REFS_PER_BOOKING)
}

function bookingStatus(record: Record<string, unknown>): string {
  if (iso(record['deleted_at'])) return 'deleted'
  if (iso(record['cancelled_at'])) return 'cancelled'
  if (record['did_not_arrive'] === true) return 'no_show'
  if (record['patient_arrived'] === true) return 'arrived'
  if (iso(record['archived_at'])) return 'archived'
  return 'booked'
}

function patientRefEvent(patientId: string, occurredAt: string): RawConnectorEvent {
  return {
    providerEntityType: 'patient_ref',
    providerEntityId: patientId,
    eventType: 'snapshot',
    occurredAt,
    providerVersion: 'patient-ref-v1',
    payload: { id: patientId },
  }
}

function projectedEvents(
  resource: ClinikoResource,
  record: Record<string, unknown>,
  ctx: ConnectorContext,
  base: URL,
): RawConnectorEvent[] {
  const id = idOf(record['id'])
  if (!id) return []
  const createdAt = iso(record['created_at'])
  const updatedAt = iso(record['updated_at'])
  const occurredAt = createdAt ?? updatedAt ?? ctx.historyFrom

  if (resource !== 'bookings') {
    const providerEntityType = PROVIDER_TYPE[resource]
    const labelSource = resource === 'practitioners' ? record['display_name'] : record['name']
    const label = typeof labelSource === 'string' ? labelSource.trim().slice(0, 160) : undefined
    const payload: Record<string, unknown> = {
      id,
      ...(updatedAt ? { updated_at: updatedAt } : {}),
      ...(label ? { label } : {}),
    }
    return [
      {
        providerEntityType,
        providerEntityId: id,
        eventType: createdAt && updatedAt === createdAt ? 'created' : 'updated',
        occurredAt,
        providerVersion: updatedAt ?? `sha256:${sha256(stableStringify(payload))}`,
        payload,
      },
    ]
  }

  const patients = patientIdsOf(record, base)
  const practitionerId = linkedId(record['practitioner'], 'practitioners', base)
  const businessId = linkedId(record['business'], 'businesses', base)
  const appointmentTypeId = linkedId(record['appointment_type'], 'appointment_types', base)
  const startsAt = iso(record['starts_at'])
  const deletedAt = iso(record['deleted_at'])
  const status = bookingStatus(record)
  const payload: Record<string, unknown> = {
    id,
    status,
    ...(updatedAt ? { updated_at: updatedAt } : {}),
    ...(patients.length === 1 ? { patient_id: patients[0] } : {}),
    ...(practitionerId ? { practitioner_id: practitionerId } : {}),
    ...(businessId ? { business_id: businessId } : {}),
    ...(appointmentTypeId ? { appointment_type_id: appointmentTypeId } : {}),
  }
  const booking: RawConnectorEvent = {
    providerEntityType: 'booking',
    providerEntityId: id,
    eventType: deletedAt ? 'deleted' : createdAt && updatedAt === createdAt ? 'created' : 'updated',
    occurredAt: startsAt ?? occurredAt,
    providerVersion: updatedAt ?? `sha256:${sha256(stableStringify(payload))}`,
    payload,
  }
  return [...patients.map((patientId) => patientRefEvent(patientId, occurredAt)), booking]
}

function listOf(body: unknown, resource: ClinikoResource): Record<string, unknown>[] {
  if (!isRecord(body))
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Cliniko list response is not an object')
  const raw = body[ROOT_BY_RESOURCE[resource]]
  if (raw === undefined) return []
  if (!Array.isArray(raw))
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', `Cliniko ${resource} response is not a list`)
  return raw.filter(isRecord)
}

function nextUrl(body: unknown, resource: ClinikoResource, base: URL): string | null {
  if (!isRecord(body) || !isRecord(body['links'])) return null
  const raw = body['links']['next']
  if (raw === null || raw === undefined || raw === '') return null
  if (typeof raw !== 'string')
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Cliniko next link is invalid')
  const url = new URL(raw, base)
  if (url.origin !== base.origin)
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Cliniko next page changed origin')
  if (url.pathname !== `/${CLINIKO_API_VERSION}/${resource}`)
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Cliniko next page changed resource path')
  return url.toString()
}

function statusError(response: JsonResponse, ctx: ConnectorContext): ConnectorError {
  const status = response.status
  if (status === 401 || status === 403) {
    const challenge = String(response.headers['www-authenticate'] ?? '').toLowerCase()
    const code: ErrorCode =
      status === 403
        ? 'AUTH_SCOPE_MISSING'
        : challenge.includes('expired')
          ? 'AUTH_EXPIRED'
          : challenge.includes('revoked')
            ? 'AUTH_REVOKED'
            : 'AUTH_INVALID'
    return new ConnectorError(code, `Cliniko rejected the credentials (HTTP ${status})`)
  }
  if (status === 429) {
    const reset = Number(response.headers['x-ratelimit-reset'] ?? '')
    const nowSeconds = Math.floor(ctx.now().getTime() / 1000)
    const seconds = Number.isFinite(reset) ? Math.ceil(reset - nowSeconds) : 60
    return new ConnectorError('RATE_LIMITED', 'Cliniko rate limit reached', {
      retryAfterSeconds: Math.min(3_600, Math.max(1, seconds)),
    })
  }
  if (status >= 500) return new ConnectorError('PROVIDER_UNAVAILABLE', `Cliniko HTTP ${status}`)
  return new ConnectorError('VALIDATION_FAILED', `Cliniko HTTP ${status}`)
}

function fresh(
  mode: ScanState['mode'],
  hw: Partial<Record<ClinikoResource, Watermark>> = {},
): ScanState {
  return { v: 1, mode, r: 0, nextUrl: null, hw, pending: {} }
}

function decode(cursor: string | null, mode: ScanState['mode']): ScanState {
  if (!cursor) return fresh(mode)
  try {
    const state = JSON.parse(cursor) as ScanState
    if (
      state?.v !== 1 ||
      state.mode !== mode ||
      typeof state.r !== 'number' ||
      !state.hw ||
      !state.pending
    )
      throw new Error('invalid')
    if (state.r >= CLINIKO_RESOURCES.length)
      return fresh(mode, mode === 'incremental' ? state.hw : {})
    return state
  } catch {
    throw new ConnectorError('SYNC_CURSOR_INVALID', 'Cliniko sync cursor could not be decoded')
  }
}

export function createClinikoConnector(options: ClinikoOptions): ConnectorDefinition {
  const { config } = options
  const policy = options.policy ?? DEFAULT_EGRESS_POLICY
  const transport = options.transport
  const capabilities = CLINIKO_CAPABILITIES
  const emits = [...new Set(Object.values(CANONICAL_BY_PROVIDER_TYPE))] as CanonicalType[]

  const request = async (ctx: ConnectorContext, url: URL): Promise<JsonResponse> => {
    const apiKey = apiKeyOf(ctx)
    const base = clinikoBaseUrl(apiKey)
    if (url.origin !== base.origin || !url.pathname.startsWith(`/${CLINIKO_API_VERSION}/`))
      throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Cliniko request escaped the fixed shard host')
    const input: SafeRequest = {
      url,
      headers: {
        Authorization: authorization(apiKey),
        Accept: 'application/json',
        'User-Agent': `AERA-Cliniko-Connector/${CLINIKO_CONNECTOR_VERSION}`,
      },
      policy,
      timeoutMs: 20_000,
    }
    try {
      const response = transport ? await transport(input) : await safeGetJson(input)
      if (response.status < 200 || response.status >= 300) throw statusError(response, ctx)
      return response
    } catch (error) {
      throw connectorErrorFromHttp(error)
    }
  }

  const firstPage = (ctx: ConnectorContext, resource: ClinikoResource, since: string): URL => {
    const base = clinikoBaseUrl(apiKeyOf(ctx))
    const url = new URL(resource, base)
    url.searchParams.set('per_page', String(config.pageSize))
    url.searchParams.set('sort', 'updated_at:asc,id:asc')
    url.searchParams.append('q[]', `updated_at:>=${since}`)
    return url
  }

  async function scan(
    ctx: ConnectorContext,
    cursor: string | null,
    mode: ScanState['mode'],
  ): Promise<SyncBatch> {
    const state = decode(cursor, mode)
    const events: RawConnectorEvent[] = []
    const warnings: string[] = []
    const base = clinikoBaseUrl(apiKeyOf(ctx))

    while (state.r < CLINIKO_RESOURCES.length) {
      const resource = CLINIKO_RESOURCES[state.r]!
      const watermark = mode === 'incremental' ? state.hw[resource] : undefined
      const url = state.nextUrl
        ? new URL(state.nextUrl)
        : firstPage(ctx, resource, watermark?.at ?? ctx.historyFrom)
      if (url.origin !== base.origin || url.pathname !== `/${CLINIKO_API_VERSION}/${resource}`)
        throw new ConnectorError('SYNC_CURSOR_INVALID', 'Cliniko cursor escaped its resource')

      const response = await request(ctx, url)
      const rows = listOf(response.body, resource)
      for (const row of rows) {
        const rowId = idOf(row['id'])
        const updatedAt = iso(row['updated_at'])
        if (!rowId) {
          warnings.push(`cliniko_missing_id:${resource}`)
          continue
        }
        if (watermark && updatedAt) {
          if (updatedAt < watermark.at) continue
          if (updatedAt === watermark.at && watermark.ids.includes(rowId)) continue
        }
        events.push(...projectedEvents(resource, row, ctx, base))
        if (updatedAt) {
          const seen = state.pending[resource] ?? state.hw[resource]
          if (!seen || updatedAt > seen.at)
            state.pending[resource] = { at: updatedAt, ids: [rowId] }
          else if (updatedAt === seen.at)
            state.pending[resource] = {
              at: updatedAt,
              ids: [...new Set([...seen.ids, rowId])].slice(0, 500),
            }
        }
      }

      const next = nextUrl(response.body, resource, base)
      if (next) {
        state.nextUrl = next
        return {
          events,
          nextCursor: JSON.stringify(state),
          hasMore: true,
          ...(warnings.length ? { warnings } : {}),
        }
      }

      const pending = state.pending[resource]
      if (pending) state.hw[resource] = pending
      delete state.pending[resource]
      state.r += 1
      state.nextUrl = null
      if (events.length > 0 && state.r < CLINIKO_RESOURCES.length)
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

  const ref = (providerEntityType: string, id: string | undefined): EntityRef | undefined =>
    id ? { providerEntityType, providerEntityId: id } : undefined

  return defineConnector({
    key: CLINIKO_CONNECTOR_KEY,
    displayName: 'Cliniko',
    version: CLINIKO_CONNECTOR_VERSION,
    categories: ['healthcare', 'bookings'],
    emits,
    authStrategy: { kind: 'static_token', fields: ['apiKey'] },
    capabilities,

    async testConnection(ctx) {
      try {
        const base = clinikoBaseUrl(apiKeyOf(ctx))
        const url = new URL('businesses', base)
        url.searchParams.set('per_page', '1')
        await request(ctx, url)
        return {
          ok: true,
          accountDescriptor: `Cliniko ${clinikoShardFromApiKey(apiKeyOf(ctx))}`,
          capabilities,
        }
      } catch (error) {
        const e = error instanceof ConnectorError ? error : connectorErrorFromHttp(error)
        return { ok: false, code: e.code, message: e.message }
      }
    },

    async startInitialSync(ctx) {
      return { cursor: null, historyFrom: ctx.historyFrom, resources: [...CLINIKO_RESOURCES] }
    },

    runIncrementalSync(ctx, cursor) {
      return scan(ctx, cursor, 'incremental')
    },

    reconcile(ctx, cursor) {
      return scan(ctx, cursor, 'full')
    },

    async getSchemaMetadata() {
      return {
        entities: [
          { providerEntityType: 'patient_ref', fields: [{ name: 'id', type: 'string' }] },
          { providerEntityType: 'business', fields: [{ name: 'label', type: 'string' }] },
          { providerEntityType: 'practitioner', fields: [{ name: 'label', type: 'string' }] },
          { providerEntityType: 'appointment_type', fields: [{ name: 'label', type: 'string' }] },
          {
            providerEntityType: 'booking',
            fields: [
              { name: 'status', type: 'string' },
              { name: 'patient_id', type: 'string' },
              { name: 'practitioner_id', type: 'string' },
              { name: 'business_id', type: 'string' },
              { name: 'appointment_type_id', type: 'string' },
            ],
            statuses: ['booked', 'arrived', 'no_show', 'cancelled', 'archived', 'deleted'],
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
              attributes: { displayLabel: `Cliniko Patient #${envelope.providerEntityId}` },
              presentFields,
            }),
          ]
        case 'business':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'location',
              attributes: {
                displayLabel:
                  readString(payload, 'label') ?? `Cliniko Business #${envelope.providerEntityId}`,
              },
              presentFields,
            }),
          ]
        case 'practitioner':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'staff_member',
              attributes: {
                displayLabel:
                  readString(payload, 'label') ?? `Cliniko Practitioner #${envelope.providerEntityId}`,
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
                  readString(payload, 'label') ?? `Cliniko Service #${envelope.providerEntityId}`,
              },
              presentFields,
            }),
          ]
        case 'booking': {
          const customer = ref('patient_ref', readString(payload, 'patient_id'))
          const staff = ref('practitioner', readString(payload, 'practitioner_id'))
          const location = ref('business', readString(payload, 'business_id'))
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

export function createClinikoConnectorFromConfig(
  stored: Readonly<Record<string, unknown>>,
  transport?: RestTransport,
  policy?: EgressPolicy,
): ConnectorDefinition {
  const parsed = parseClinikoConfig(stored)
  if (!parsed.ok)
    throw new ConnectorError('VALIDATION_FAILED', 'Stored Cliniko configuration is invalid')
  return createClinikoConnector({
    config: parsed.value,
    ...(transport ? { transport } : {}),
    ...(policy ? { policy } : {}),
  })
}
