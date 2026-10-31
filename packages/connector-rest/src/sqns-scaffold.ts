import {
  buildEnvelope,
  ConnectorError,
  defineConnector,
  presentFieldsOf,
  readString,
  sha256,
  stableStringify,
  type ConnectorDefinition,
  type EntityRef,
  type NormalizedEnvelope,
  type RawConnectorEvent,
} from '@aera/connector-sdk'
import { defineCapabilities } from '@aera/domain'

export const SQNS_CONNECTOR_KEY = 'sqns'
export const SQNS_CONNECTOR_VERSION = '0.1.0-scaffold'
export const SQNS_PUBLIC_SWAGGER_DOCS = [
  'https://crm3.sqns.ru/docs/swagger/',
  'https://crm2.sqns.ru/docs/swagger/',
] as const

/**
 * Internal analytics-safe projection only. These names do not claim exact SQNS endpoint/event names.
 * The public Swagger hosts must be directly verified before a production adapter is written.
 */
export const SQNS_PROJECTED_EVENT_TYPES = ['patient_ref', 'appointment', 'schedule_slot'] as const
export type SqnsProjectedEventType = (typeof SQNS_PROJECTED_EVENT_TYPES)[number]

export type SqnsProjectedEvent = {
  type: SqnsProjectedEventType
  id: string
  updatedAt: string
  status?: string
  patientId?: string
  startsAt?: string
}

export const SQNS_SCAFFOLD_CAPABILITIES = defineCapabilities({
  patients: true,
  appointments: true,
  schedules: true,
  payments: false,
  invoices: false,
  verifiedRevenue: false,
  polling: false,
  historicalSync: false,
  incrementalSync: false,
  webhooks: false,
})

function iso(value: unknown): string | undefined {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) return undefined
  return new Date(value).toISOString()
}

function projectedType(value: unknown): SqnsProjectedEventType | undefined {
  return typeof value === 'string' && SQNS_PROJECTED_EVENT_TYPES.includes(value as SqnsProjectedEventType)
    ? (value as SqnsProjectedEventType)
    : undefined
}

/** Unknown input fields are dropped so PII/clinical fields cannot silently cross the v1 boundary. */
export function toSqnsRawEvent(
  input: SqnsProjectedEvent & Record<string, unknown>,
): RawConnectorEvent {
  const type = projectedType(input.type)
  const id = typeof input.id === 'string' ? input.id.trim() : ''
  const updatedAt = iso(input.updatedAt)
  if (!type || !id || !updatedAt)
    throw new ConnectorError(
      'MAPPING_INVALID',
      'SQNS projected event requires an allowed type, id and updatedAt',
    )

  if (type === 'patient_ref') {
    const payload = { source_event_id: id }
    return {
      providerEntityType: 'patient',
      providerEntityId: id,
      eventType: 'updated',
      occurredAt: updatedAt,
      providerVersion: `sha256:${sha256(stableStringify(payload))}:${updatedAt}`,
      payload,
    }
  }

  if (type === 'appointment') {
    const status = typeof input.status === 'string' ? input.status.trim() : ''
    if (!status)
      throw new ConnectorError('MAPPING_INVALID', 'SQNS appointment projection requires status')
    const patientId = typeof input.patientId === 'string' ? input.patientId.trim() : ''
    const payload = {
      source_event_id: id,
      status: status.slice(0, 120),
      ...(patientId ? { patient_id: patientId } : {}),
    }
    return {
      providerEntityType: 'appointment',
      providerEntityId: id,
      eventType: 'updated',
      occurredAt: updatedAt,
      providerVersion: `sha256:${sha256(stableStringify(payload))}:${updatedAt}`,
      payload,
    }
  }

  const startsAt = iso(input.startsAt)
  const payload = {
    source_event_id: id,
    ...(startsAt ? { starts_at: startsAt } : {}),
  }
  return {
    providerEntityType: 'schedule_slot',
    providerEntityId: id,
    eventType: 'updated',
    occurredAt: startsAt ?? updatedAt,
    providerVersion: `sha256:${sha256(stableStringify(payload))}:${updatedAt}`,
    payload,
  }
}

function disabled(): ConnectorError {
  return new ConnectorError(
    'VALIDATION_FAILED',
    'SQNS Swagger/auth contract is not directly verified; production network integration is disabled',
  )
}

export function createSqnsScaffoldConnector(): ConnectorDefinition {
  const capabilities = SQNS_SCAFFOLD_CAPABILITIES
  const patientRef = (value: string | undefined): EntityRef | undefined =>
    value ? { providerEntityType: 'patient', providerEntityId: value } : undefined

  return defineConnector({
    key: SQNS_CONNECTOR_KEY,
    displayName: 'SQNS',
    version: SQNS_CONNECTOR_VERSION,
    categories: ['healthcare'],
    emits: ['customer', 'booking'],
    authStrategy: { kind: 'none' },
    capabilities,

    async testConnection() {
      const error = disabled()
      return { ok: false, code: error.code, message: error.message }
    },

    async startInitialSync() {
      throw disabled()
    },

    async runIncrementalSync() {
      throw disabled()
    },

    async getSchemaMetadata() {
      return {
        entities: SQNS_PROJECTED_EVENT_TYPES.map((type) => ({
          providerEntityType: type,
          fields: [{ name: 'source_event_id', type: 'string' }],
        })),
      }
    },

    async normalize({ envelope, payload }): Promise<NormalizedEnvelope[]> {
      const presentFields = presentFieldsOf(payload)
      if (envelope.providerEntityType === 'patient')
        return [
          buildEnvelope(envelope, {
            canonicalType: 'customer',
            attributes: { displayLabel: `SQNS Patient #${envelope.providerEntityId}` },
            presentFields,
          }),
        ]

      if (envelope.providerEntityType === 'appointment') {
        const status = readString(payload, 'status')
        if (!status)
          throw new ConnectorError('MAPPING_INVALID', 'SQNS appointment event has no status')
        const customer = patientRef(readString(payload, 'patient_id'))
        return [
          buildEnvelope(envelope, {
            canonicalType: 'booking',
            attributes: {},
            nativeStatus: status,
            relations: customer ? { customer } : {},
            presentFields,
          }),
        ]
      }

      return []
    },
  })
}
