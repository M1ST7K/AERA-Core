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

export const MEDODS_CONNECTOR_KEY = 'medods'
export const MEDODS_CONNECTOR_VERSION = '0.1.0-scaffold'
export const MEDODS_API_PREFIX = '/api/v2/'

/** Public MEDODS API V2 resource names used by the analytics-first scaffold. */
export const MEDODS_V2_RESOURCES = [
  'clients',
  'users',
  'clinics',
  'appointments',
  'entry_types',
  'payments',
  'entries',
  'orders',
  'attraction_sources',
  'schedule',
] as const
export type MedodsResource = (typeof MEDODS_V2_RESOURCES)[number]

/**
 * Minimized projection between the future wire adapter and AERA normalization.
 * It intentionally contains no names/phones/e-mails/notes/diagnoses/protocols/files.
 */
export type MedodsProjectedRecord = {
  id: string
  createdAt?: string
  updatedAt?: string
  deleted?: boolean
  status?: string
  label?: string
  clientId?: string
  userId?: string
  clinicId?: string
  entryTypeId?: string
  amountMinor?: number
  currency?: string
}

export type MedodsListRequest = {
  resource: MedodsResource
  offset: number
  limit: number
  /** Inclusive lower bound. Equal timestamps are deduplicated by ids in the connector cursor. */
  updatedAfter?: string
}

export type MedodsListResult = {
  records: MedodsProjectedRecord[]
  hasMore: boolean
}

/**
 * Test seam / future wire boundary. No production implementation is provided until the official
 * MEDODS API V2 authentication serialization is confirmed (#248). This prevents guessing a secret
 * header/token format and accidentally shipping a fake integration.
 */
export type MedodsTransport = {
  probe(ctx: ConnectorContext, config: MedodsConfig): Promise<string>
  list(
    ctx: ConnectorContext,
    config: MedodsConfig,
    request: MedodsListRequest,
  ): Promise<MedodsListResult>
}

export type MedodsConfig = {
  instanceUrl: string
  pageSize: number
}

export function parseMedodsConfig(
  input: Readonly<Record<string, unknown>>,
): { ok: true; value: MedodsConfig } | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {}
  let instanceUrl = ''
  if (typeof input['instanceUrl'] !== 'string') errors['instanceUrl'] = 'REQUIRED'
  else {
    try {
      const url = new URL(input['instanceUrl'])
      if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        (url.pathname !== '/' && url.pathname !== '')
      )
        errors['instanceUrl'] = 'INVALID'
      else instanceUrl = url.origin
    } catch {
      errors['instanceUrl'] = 'INVALID'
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
    : { ok: true, value: { instanceUrl, pageSize: pageSize! } }
}

export const MEDODS_SCAFFOLD_CAPABILITIES = defineCapabilities({
  patients: true,
  practitioners: true,
  locations: true,
  appointments: true,
  encounters: true,
  invoices: true,
  schedules: true,
  services: true,
  payments: true,
  outcomes: true,
  verifiedRevenue: false,
  polling: true,
  historicalSync: true,
  incrementalSync: true,
  customStatuses: true,
})

const CANONICAL_FOR_RESOURCE: Partial<Record<MedodsResource, CanonicalType>> = {
  clients: 'customer',
  users: 'staff_member',
  clinics: 'location',
  appointments: 'booking',
  entry_types: 'product_or_service',
  payments: 'payment',
}

type Watermark = { at: string; ids: string[] }
type ScanState = {
  v: 1
  mode: 'incremental' | 'full'
  r: number
  offset: number
  hw: Partial<Record<MedodsResource, Watermark>>
  pending: Partial<Record<MedodsResource, Watermark>>
}

const fresh = (
  mode: ScanState['mode'],
  hw: Partial<Record<MedodsResource, Watermark>> = {},
): ScanState => ({ v: 1, mode, r: 0, offset: 0, hw, pending: {} })

function decode(cursor: string | null, mode: ScanState['mode']): ScanState {
  if (!cursor) return fresh(mode)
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
    if (state.r >= MEDODS_V2_RESOURCES.length)
      return fresh(mode, mode === 'incremental' ? state.hw : {})
    return state
  } catch {
    throw new ConnectorError('SYNC_CURSOR_INVALID', 'MEDODS scaffold cursor could not be decoded')
  }
}

function iso(value: unknown): string | undefined {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) return undefined
  return new Date(value).toISOString()
}

function toEvent(
  resource: MedodsResource,
  record: MedodsProjectedRecord,
  ctx: ConnectorContext,
): RawConnectorEvent | null {
  const id = record.id?.trim()
  if (!id) return null
  const updatedAt = iso(record.updatedAt)
  const createdAt = iso(record.createdAt)
  const occurredAt = createdAt ?? updatedAt ?? ctx.historyFrom
  const currency = normalizeCurrency(record.currency)
  const payload: Record<string, unknown> = {
    id,
    ...(updatedAt ? { updated_at: updatedAt } : {}),
    ...(record.status ? { status: record.status } : {}),
    ...(record.label ? { label: record.label.slice(0, 160) } : {}),
    ...(record.clientId ? { client_id: record.clientId } : {}),
    ...(record.userId ? { user_id: record.userId } : {}),
    ...(record.clinicId ? { clinic_id: record.clinicId } : {}),
    ...(record.entryTypeId ? { entry_type_id: record.entryTypeId } : {}),
    ...(Number.isSafeInteger(record.amountMinor) ? { amount_minor: record.amountMinor } : {}),
    ...(currency ? { currency } : {}),
    // Until provider payment semantics are confirmed, the scaffold never marks revenue verified.
    ...(resource === 'payments' ? { confirmed: false } : {}),
  }
  return {
    providerEntityType: resource,
    providerEntityId: id,
    eventType: record.deleted ? 'deleted' : createdAt && updatedAt === createdAt ? 'created' : 'updated',
    occurredAt,
    providerVersion: updatedAt ?? `sha256:${sha256(stableStringify(payload))}`,
    payload,
  }
}

export type MedodsScaffoldOptions = {
  config: MedodsConfig
  transport: MedodsTransport
}

/**
 * Non-network MEDODS scaffold. It cannot be reconstructed by the production registry and therefore
 * cannot be activated accidentally before the official auth contract is implemented.
 */
export function createMedodsScaffoldConnector(options: MedodsScaffoldOptions): ConnectorDefinition {
  const { config, transport } = options
  const capabilities = MEDODS_SCAFFOLD_CAPABILITIES
  const emits = [...new Set(Object.values(CANONICAL_FOR_RESOURCE))] as CanonicalType[]

  async function scan(
    ctx: ConnectorContext,
    cursor: string | null,
    mode: ScanState['mode'],
  ): Promise<SyncBatch> {
    const state = decode(cursor, mode)
    const events: RawConnectorEvent[] = []
    const warnings: string[] = []

    while (state.r < MEDODS_V2_RESOURCES.length) {
      const resource = MEDODS_V2_RESOURCES[state.r]!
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
        const event = toEvent(resource, record, ctx)
        if (!event) {
          warnings.push(`medods_missing_id:${resource}`)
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
      if (events.length > 0 && state.r < MEDODS_V2_RESOURCES.length)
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

  const ref = (type: MedodsResource, value: string | undefined): EntityRef | undefined =>
    value ? { providerEntityType: type, providerEntityId: value } : undefined

  return defineConnector({
    key: MEDODS_CONNECTOR_KEY,
    displayName: 'MEDODS',
    version: MEDODS_CONNECTOR_VERSION,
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
      return { cursor: null, historyFrom: ctx.historyFrom, resources: [...MEDODS_V2_RESOURCES] }
    },

    runIncrementalSync(ctx, cursor) {
      return scan(ctx, cursor, 'incremental')
    },

    reconcile(ctx, cursor) {
      return scan(ctx, cursor, 'full')
    },

    async getSchemaMetadata() {
      return {
        entities: MEDODS_V2_RESOURCES.map((resource) => ({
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
      const resource = envelope.providerEntityType as MedodsResource
      switch (resource) {
        case 'clients':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'customer',
              attributes: { displayLabel: `MEDODS Patient #${envelope.providerEntityId}` },
              presentFields,
            }),
          ]
        case 'users':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'staff_member',
              attributes: { displayLabel: `MEDODS Staff #${envelope.providerEntityId}` },
              presentFields,
            }),
          ]
        case 'clinics':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'location',
              attributes: {
                displayLabel: readString(payload, 'label') ?? `MEDODS Clinic #${envelope.providerEntityId}`,
              },
              presentFields,
            }),
          ]
        case 'entry_types':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'product_or_service',
              attributes: {
                displayLabel: readString(payload, 'label') ?? `MEDODS Service #${envelope.providerEntityId}`,
              },
              presentFields,
            }),
          ]
        case 'appointments': {
          const customer = ref('clients', readString(payload, 'client_id'))
          const staff = ref('users', readString(payload, 'user_id'))
          const location = ref('clinics', readString(payload, 'clinic_id'))
          const product = ref('entry_types', readString(payload, 'entry_type_id'))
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
        case 'payments': {
          const amountMinor = readNumber(payload, 'amount_minor')
          const currency = normalizeCurrency(payload['currency'])
          if (amountMinor === undefined || !currency)
            throw new ConnectorError('MAPPING_INVALID', 'MEDODS payment projection has no usable amount')
          const customer = ref('clients', readString(payload, 'client_id'))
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
        case 'entries':
        case 'orders':
        case 'attraction_sources':
        case 'schedule':
          // Kept as minimized provider evidence until the official wire semantics prove a safe
          // canonical interpretation. No clinical content is needed for the healthcare v1 metrics.
          return []
      }
    },
  })
}
