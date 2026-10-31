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

export const CLINIC_ONLINE_CONNECTOR_KEY = 'clinic-online'
export const CLINIC_ONLINE_CONNECTOR_VERSION = '0.1.0-scaffold'
export const CLINIC_ONLINE_ECOSYSTEM = '1denta'

export const CLINIC_ONLINE_PROJECTED_EVENT_TYPES = [
  'patient_ref',
  'practitioner',
  'service',
  'appointment',
  'schedule_slot',
] as const
export type ClinicOnlineProjectedEventType = (typeof CLINIC_ONLINE_PROJECTED_EVENT_TYPES)[number]

export type ClinicOnlineProjectedEvent = {
  type: ClinicOnlineProjectedEventType
  id: string
  updatedAt: string
  status?: string
  label?: string
  patientId?: string
  practitionerId?: string
  serviceId?: string
  startsAt?: string
}

export const CLINIC_ONLINE_SCAFFOLD_CAPABILITIES = defineCapabilities({
  patients: true,
  practitioners: true,
  services: true,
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

function allowedType(value: unknown): ClinicOnlineProjectedEventType | undefined {
  return typeof value === 'string' &&
    CLINIC_ONLINE_PROJECTED_EVENT_TYPES.includes(value as ClinicOnlineProjectedEventType)
    ? (value as ClinicOnlineProjectedEventType)
    : undefined
}

export function toClinicOnlineRawEvent(
  input: ClinicOnlineProjectedEvent & Record<string, unknown>,
): RawConnectorEvent {
  const type = allowedType(input.type)
  const id = typeof input.id === 'string' ? input.id.trim() : ''
  const updatedAt = iso(input.updatedAt)
  if (!type || !id || !updatedAt)
    throw new ConnectorError(
      'MAPPING_INVALID',
      'Clinic Online projected event requires an allowed type, id and updatedAt',
    )

  const payload: Record<string, unknown> = { source_event_id: id }
  const status = typeof input.status === 'string' ? input.status.trim().slice(0, 120) : ''
  const label = typeof input.label === 'string' && input.label.trim()
    ? input.label.trim().slice(0, 160)
    : undefined
  const patientId = typeof input.patientId === 'string' ? input.patientId.trim() : ''
  const practitionerId =
    typeof input.practitionerId === 'string' ? input.practitionerId.trim() : ''
  const serviceId = typeof input.serviceId === 'string' ? input.serviceId.trim() : ''
  const startsAt = iso(input.startsAt)
  if (status) payload['status'] = status
  if (label) payload['label'] = label
  if (patientId) payload['patient_id'] = patientId
  if (practitionerId) payload['practitioner_id'] = practitionerId
  if (serviceId) payload['service_id'] = serviceId
  if (startsAt) payload['starts_at'] = startsAt

  return {
    providerEntityType: type === 'patient_ref' ? 'patient' : type,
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
    'Clinic Online / 1denta endpoint and authentication contract is not directly verified; network integration is disabled',
  )
}

export function createClinicOnlineScaffoldConnector(): ConnectorDefinition {
  const capabilities = CLINIC_ONLINE_SCAFFOLD_CAPABILITIES
  const ref = (type: string, value: string | undefined): EntityRef | undefined =>
    value ? { providerEntityType: type, providerEntityId: value } : undefined

  return defineConnector({
    key: CLINIC_ONLINE_CONNECTOR_KEY,
    displayName: 'Клиника Онлайн',
    version: CLINIC_ONLINE_CONNECTOR_VERSION,
    categories: ['healthcare'],
    emits: ['customer', 'staff_member', 'product_or_service', 'booking'],
    authStrategy: { kind: 'none' },
    capabilities,
    async testConnection() {
      const error = disabled()
      return { ok: false, code: error.code, message: error.message }
    },
    async startInitialSync() { throw disabled() },
    async runIncrementalSync() { throw disabled() },
    async getSchemaMetadata() {
      return {
        entities: CLINIC_ONLINE_PROJECTED_EVENT_TYPES.map((type) => ({
          providerEntityType: type,
          fields: [{ name: 'source_event_id', type: 'string' }],
        })),
      }
    },
    async normalize({ envelope, payload }): Promise<NormalizedEnvelope[]> {
      const presentFields = presentFieldsOf(payload)
      switch (envelope.providerEntityType) {
        case 'patient':
          return [buildEnvelope(envelope, {
            canonicalType: 'customer',
            attributes: { displayLabel: `Clinic Online Patient #${envelope.providerEntityId}` },
            presentFields,
          })]
        case 'practitioner':
          return [buildEnvelope(envelope, {
            canonicalType: 'staff_member',
            attributes: { displayLabel: readString(payload, 'label') ?? `Clinic Online Practitioner #${envelope.providerEntityId}` },
            presentFields,
          })]
        case 'service':
          return [buildEnvelope(envelope, {
            canonicalType: 'product_or_service',
            attributes: { displayLabel: readString(payload, 'label') ?? `Clinic Online Service #${envelope.providerEntityId}` },
            presentFields,
          })]
        case 'appointment': {
          const customer = ref('patient', readString(payload, 'patient_id'))
          const staff = ref('practitioner', readString(payload, 'practitioner_id'))
          const product = ref('service', readString(payload, 'service_id'))
          return [buildEnvelope(envelope, {
            canonicalType: 'booking',
            attributes: {},
            nativeStatus: readString(payload, 'status') ?? '',
            relations: {
              ...(customer ? { customer } : {}),
              ...(staff ? { staff } : {}),
              ...(product ? { product } : {}),
            },
            presentFields,
          })]
        }
        case 'schedule_slot':
        default:
          return []
      }
    },
  })
}
