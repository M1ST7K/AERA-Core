import {
  buildEnvelope,
  ConnectorError,
  defineConnector,
  normalizeCurrency,
  presentFieldsOf,
  readNumber,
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
import { defineCapabilities, type CanonicalType } from '@aera/domain'

export const RENOVATIO_CONNECTOR_KEY = 'renovatio'
export const RENOVATIO_CONNECTOR_VERSION = '0.1.0-scaffold'
export const RENOVATIO_CLOUD_API_ORIGIN = 'https://api.rnova.org'
export const RENOVATIO_API_PATH = '/api/public/'

/** Official read methods used by AERA's analytics-safe Renovatio boundary. */
export const RENOVATIO_READ_METHODS = {
  clinics: 'getClinics',
  users: 'getUsers',
  services: 'getServices',
  schedule: 'getSchedule',
  appointments: 'getAppointments',
  invoices: 'getInvoices',
  payments: 'getPayments',
} as const

export type RenovatioResource = keyof typeof RENOVATIO_READ_METHODS
export const RENOVATIO_RESOURCES = Object.keys(RENOVATIO_READ_METHODS) as RenovatioResource[]

export type RenovatioConfig = {
  baseUrl: string
  pageSize: number
}

export function parseRenovatioConfig(
  input: Readonly<Record<string, unknown>>,
): { ok: true; value: RenovatioConfig } | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {}
  const rawBase = input['baseUrl'] ?? RENOVATIO_CLOUD_API_ORIGIN
  let baseUrl = ''
  if (typeof rawBase !== 'string') errors['baseUrl'] = 'INVALID'
  else {
    try {
      const url = new URL(rawBase)
      if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        (url.pathname !== '/' && url.pathname !== '')
      )
        errors['baseUrl'] = 'INVALID'
      else baseUrl = url.origin
    } catch {
      errors['baseUrl'] = 'INVALID'
    }
  }
  const rawPageSize = input['pageSize'] ?? 100
  const pageSize =
    typeof rawPageSize === 'number' &&
    Number.isInteger(rawPageSize) &&
    rawPageSize >= 1 &&
    rawPageSize <= 200
      ? rawPageSize
      : undefined
  if (!pageSize) errors['pageSize'] = 'INVALID'
  return Object.keys(errors).length
    ? { ok: false, errors }
    : { ok: true, value: { baseUrl, pageSize: pageSize! } }
}

/**
 * Minimized wire projection. It deliberately excludes patient names, phones/e-mails, diagnoses,
 * notes, documents, consultation text, lab results, images and all other clinical free text.
 */
export type RenovatioProjectedRecord = {
  id: string
  createdAt?: string
  updatedAt?: string
  deleted?: boolean
  status?: string
  label?: string
  clinicId?: string
  userId?: string
  serviceId?: string
  patientId?: string
  amountMinor?: number
  currency?: string
}

export type RenovatioListRequest = {
  resource: RenovatioResource
  offset: number
  limit: number
  /** Internal adapter cursor, not a claim about Renovatio's HTTP parameter names. */
  updatedAfter?: string
}

export type RenovatioListResult = {
  records: RenovatioProjectedRecord[]
  hasMore: boolean
}

/**
 * Transport boundary. Production HTTP serialization intentionally does not exist until the current
 * Renovatio instruction/test tenant proves API-key placement, body encoding and v2 route shapes.
 */
export type RenovatioTransport = {
  probe(ctx: ConnectorContext, config: RenovatioConfig): Promise<string>
  list(
    ctx: ConnectorContext,
    config: RenovatioConfig,
    request: RenovatioListRequest,
  ): Promise<RenovatioListResult>
}

export const RENOVATIO_SCAFFOLD_CAPABILITIES = defineCapabilities({
  practitioners: true,
  locations: true,
  appointments: true,
  services: true,
  payments: true,
  invoices: true,
  schedules: true,
  verifiedRevenue: false,
  polling: true,
  historicalSync: true,
  incrementalSync: true,
  customStatuses: true,
})

const CANONICAL_FOR_RESOURCE: Partial<Record<RenovatioResource, CanonicalType>> = {
  clinics: 'location',
  users: 'staff_member',
  services: 'product_or_service',
  appointments: 'booking',
  payments: 'payment',
}

type Watermark = { at: string; ids: string[] }
type ScanState = {
  v: 1
  mode: 'incremental' | 'full'
  r: number
  offset: number
  hw: Partial<Record<RenovatioResource, Watermark>>
  pending: Partial<Record<RenovatioResource, Watermark>>
}

const freshState = (
  mode: ScanState['mode'],
  hw: Partial<Record<RenovatioResource, Watermark>> = {},
): ScanState => ({ v: 1, mode, r: 0, offset: 0, hw, pending: {} })

function decodeCursor(cursor: string | null, mode: ScanState['mode']): ScanState {
  if (!cursor) return freshState(mode)
  try {
    const state = JSON.parse(cursor) as ScanState
    if (
      state?.v !== 1 ||
      state.mode !== mode ||
      typeof state.r !== 'number' ||
      typeof state.offset !== 'number' ||
      !state.hw ||
      !state.pending
    )
      throw new Error('invalid')
    if (state.r >= RENOVATIO_RESOURCES.length)
      return freshState(mode, mode === 'incremental' ? state.hw : {})
    return state
  } catch {
    throw new ConnectorError('SYNC_CURSOR_INVALID', 'Renovatio sync cursor could not be decoded')
  }
}

function iso(value: unknown): string | undefined {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) return undefined
  return new Date(value).toISOString()
}

/** Build an allowlisted raw event; unknown fields on the input are intentionally discarded. */
export function toRenovatioRawEvent(
  resource: RenovatioResource,
  record: RenovatioProjectedRecord & Record<string, unknown>,
  historyFrom: string,
): RawConnectorEvent | null {
  const id = typeof record.id === 'string' ? record.id.trim() : ''
  if (!id) return null
  const createdAt = iso(record.createdAt)
  const updatedAt = iso(record.updatedAt)
  const currency = normalizeCurrency(record.currency)
  const payload: Record<string, unknown> = {
    id,
    ...(updatedAt ? { updated_at: updatedAt } : {}),
    ...(typeof record.status === 'string' && record.status.trim()
      ? { status: record.status.trim().slice(0, 120) }
      : {}),
    ...(typeof record.label === 'string' && record.label.trim()
      ? { label: record.label.trim().slice(0, 160) }
      : {}),
    ...(typeof record.clinicId === 'string' && record.clinicId ? { clinic_id: record.clinicId } : {}),
    ...(typeof record.userId === 'string' && record.userId ? { user_id: record.userId } : {}),
    ...(typeof record.serviceId === 'string' && record.serviceId
      ? { service_id: record.serviceId }
      : {}),
    ...(typeof record.patientId === 'string' && record.patientId
      ? { patient_id: record.patientId }
      : {}),
    ...(Number.isSafeInteger(record.amountMinor) ? { amount_minor: record.amountMinor } : {}),
    ...(currency ? { currency } : {}),
    ...(resource === 'payments' ? { confirmed: false } : {}),
  }
  const occurredAt = createdAt ?? updatedAt ?? historyFrom
  return {
    providerEntityType: resource,
    providerEntityId: id,
    eventType: record.deleted ? 'deleted' : createdAt && updatedAt === createdAt ? 'created' : 'updated',
    occurredAt,
    providerVersion: updatedAt ?? `sha256:${sha256(stableStringify(payload))}`,
    payload,
  }
}

export type RenovatioScaffoldOptions = {
  config: RenovatioConfig
  transport: RenovatioTransport
}

export function createRenovatioScaffoldConnector(
  options: RenovatioScaffoldOptions,
): ConnectorDefinition {
  const { config, transport } = options
  const capabilities = RENOVATIO_SCAFFOLD_CAPABILITIES
  const emits = [...new Set(Object.values(CANONICAL_FOR_RESOURCE))] as CanonicalType[]

  async function scan(
    ctx: ConnectorContext,
    cursor: string | null,
    mode: ScanState['mode'],
  ): Promise<SyncBatch> {
    const state = decodeCursor(cursor, mode)
    const events: RawConnectorEvent[] = []
    const warnings: string[] = []

    while (state.r < RENOVATIO_RESOURCES.length) {
      const resource = RENOVATIO_RESOURCES[state.r]!
      const watermark = mode === 'incremental' ? state.hw[resource] : undefined
      const result = await transport.list(ctx, config, {
        resource,
        offset: state.offset,
        limit: config.pageSize,
        ...(mode === 'incremental'
          ? { updatedAfter: watermark?.at ?? ctx.historyFrom }
          : {}),
      })

      for (const record of result.records) {
        const event = toRenovatioRawEvent(resource, record, ctx.historyFrom)
        if (!event) {
          warnings.push(`renovatio_missing_id:${resource}`)
          continue
        }
        const updatedAt = iso(record.updatedAt)
        if (watermark && updatedAt) {
          if (updatedAt < watermark.at) continue
          if (updatedAt === watermark.at && watermark.ids.includes(event.providerEntityId)) continue
        }
        events.push(event)
        if (updatedAt) {
          const seen = state.pending[resource] ?? state.hw[resource]
          if (!seen || updatedAt > seen.at)
            state.pending[resource] = { at: updatedAt, ids: [event.providerEntityId] }
          else if (updatedAt === seen.at)
            state.pending[resource] = {
              at: updatedAt,
              ids: [...new Set([...seen.ids, event.providerEntityId])].slice(0, 200),
            }
        }
      }

      if (result.hasMore) {
        state.offset += config.pageSize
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
      state.offset = 0
      if (events.length > 0 && state.r < RENOVATIO_RESOURCES.length)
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
    key: RENOVATIO_CONNECTOR_KEY,
    displayName: 'Renovatio',
    version: RENOVATIO_CONNECTOR_VERSION,
    categories: ['healthcare'],
    emits,
    authStrategy: { kind: 'static_token', fields: ['apiKey'] },
    capabilities,

    async testConnection(ctx) {
      try {
        const descriptor = await transport.probe(ctx, config)
        return { ok: true, accountDescriptor: descriptor, capabilities }
      } catch (error) {
        if (error instanceof ConnectorError)
          return { ok: false, code: error.code, message: error.message }
        throw error
      }
    },

    async startInitialSync(ctx) {
      return { cursor: null, historyFrom: ctx.historyFrom, resources: [...RENOVATIO_RESOURCES] }
    },

    runIncrementalSync(ctx, cursor) {
      return scan(ctx, cursor, 'incremental')
    },

    reconcile(ctx, cursor) {
      return scan(ctx, cursor, 'full')
    },

    async getSchemaMetadata() {
      return {
        entities: RENOVATIO_RESOURCES.map((resource) => ({
          providerEntityType: resource,
          fields: [
            { name: 'id', type: 'string' },
            { name: 'updated_at', type: 'date-time' },
          ],
          ...(resource === 'appointments' ? { statuses: [] } : {}),
        })),
      }
    },

    async normalize({ envelope, payload }): Promise<NormalizedEnvelope[]> {
      const presentFields = presentFieldsOf(payload)
      const resource = envelope.providerEntityType as RenovatioResource
      switch (resource) {
        case 'clinics':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'location',
              attributes: {
                displayLabel:
                  readString(payload, 'label') ?? `Renovatio Clinic #${envelope.providerEntityId}`,
              },
              presentFields,
            }),
          ]
        case 'users':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'staff_member',
              attributes: {
                displayLabel:
                  readString(payload, 'label') ?? `Renovatio Staff #${envelope.providerEntityId}`,
              },
              presentFields,
            }),
          ]
        case 'services':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'product_or_service',
              attributes: {
                displayLabel:
                  readString(payload, 'label') ?? `Renovatio Service #${envelope.providerEntityId}`,
              },
              presentFields,
            }),
          ]
        case 'appointments': {
          const staff = ref('users', readString(payload, 'user_id'))
          const location = ref('clinics', readString(payload, 'clinic_id'))
          const product = ref('services', readString(payload, 'service_id'))
          const customer = ref('patient', readString(payload, 'patient_id'))
          return [
            buildEnvelope(envelope, {
              canonicalType: 'booking',
              attributes: {},
              nativeStatus: readString(payload, 'status') ?? '',
              relations: {
                ...(staff ? { staff } : {}),
                ...(location ? { location } : {}),
                ...(product ? { product } : {}),
                ...(customer ? { customer } : {}),
              },
              presentFields,
            }),
          ]
        }
        case 'payments': {
          const amountMinor = readNumber(payload, 'amount_minor')
          const currency = normalizeCurrency(payload['currency'])
          if (amountMinor === undefined || !currency)
            throw new ConnectorError(
              'MAPPING_INVALID',
              'Renovatio payment projection has no usable amount',
            )
          const customer = ref('patient', readString(payload, 'patient_id'))
          return [
            buildEnvelope(envelope, {
              canonicalType: 'payment',
              attributes: {
                direction: 'incoming',
                amount: { amountMinor: Math.abs(Math.trunc(amountMinor)), currency },
                confirmed: false,
              },
              operation: envelope.eventType === 'deleted' ? 'deleted' : 'payment_recorded',
              relations: customer ? { customer } : {},
              presentFields,
            }),
          ]
        }
        case 'invoices':
        case 'schedule':
          return []
      }
    },
  })
}
