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
  type ConnectorDefinition,
  type EntityRef,
  type NormalizedEnvelope,
  type RawConnectorEvent,
} from '@aera/connector-sdk'
import { defineCapabilities } from '@aera/domain'

export const MEDESK_CONNECTOR_KEY = 'medesk'
export const MEDESK_CONNECTOR_VERSION = '0.1.0-scaffold'

/** Internal projection names only; they are not claims about Medesk endpoint names. */
export const MEDESK_PROJECTED_EVENT_TYPES = [
  'patient_ref',
  'practitioner',
  'location',
  'service',
  'appointment',
  'payment',
] as const
export type MedeskProjectedEventType = (typeof MEDESK_PROJECTED_EVENT_TYPES)[number]

export type MedeskProjectedEvent = {
  type: MedeskProjectedEventType
  id: string
  updatedAt: string
  status?: string
  label?: string
  patientId?: string
  practitionerId?: string
  locationId?: string
  serviceId?: string
  amountMinor?: number
  currency?: string
}

export const MEDESK_SCAFFOLD_CAPABILITIES = defineCapabilities({
  patients: true,
  practitioners: true,
  locations: true,
  services: true,
  appointments: true,
  payments: true,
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

function eventType(value: unknown): MedeskProjectedEventType | undefined {
  return typeof value === 'string' &&
    MEDESK_PROJECTED_EVENT_TYPES.includes(value as MedeskProjectedEventType)
    ? (value as MedeskProjectedEventType)
    : undefined
}

/**
 * Converts an already-minimized future wire record to a raw event. Unknown properties are ignored,
 * which prevents EHR notes, diagnoses, labs, prescriptions, documents and patient contact data
 * from silently entering AERA's healthcare v1 ingestion payload.
 */
export function toMedeskRawEvent(
  input: MedeskProjectedEvent & Record<string, unknown>,
): RawConnectorEvent {
  const type = eventType(input.type)
  const id = typeof input.id === 'string' ? input.id.trim() : ''
  const updatedAt = iso(input.updatedAt)
  if (!type || !id || !updatedAt)
    throw new ConnectorError(
      'MAPPING_INVALID',
      'Medesk projected event requires an allowed type, id and updatedAt',
    )

  const label = typeof input.label === 'string' && input.label.trim()
    ? input.label.trim().slice(0, 160)
    : undefined
  const patientId = typeof input.patientId === 'string' ? input.patientId.trim() : ''
  const practitionerId =
    typeof input.practitionerId === 'string' ? input.practitionerId.trim() : ''
  const locationId = typeof input.locationId === 'string' ? input.locationId.trim() : ''
  const serviceId = typeof input.serviceId === 'string' ? input.serviceId.trim() : ''
  const status = typeof input.status === 'string' ? input.status.trim().slice(0, 120) : ''
  const currency = normalizeCurrency(input.currency)

  const payload: Record<string, unknown> = { source_event_id: id }
  if (label) payload['label'] = label
  if (patientId) payload['patient_id'] = patientId
  if (practitionerId) payload['practitioner_id'] = practitionerId
  if (locationId) payload['location_id'] = locationId
  if (serviceId) payload['service_id'] = serviceId
  if (status) payload['status'] = status
  if (type === 'payment') {
    if (!Number.isSafeInteger(input.amountMinor) || !currency)
      throw new ConnectorError(
        'MAPPING_INVALID',
        'Medesk payment projection requires integer amountMinor and ISO currency',
      )
    payload['amount_minor'] = input.amountMinor
    payload['currency'] = currency
    payload['confirmed'] = false
  }

  const providerEntityType = type === 'patient_ref' ? 'patient' : type
  return {
    providerEntityType,
    providerEntityId: id,
    eventType: 'updated',
    occurredAt: updatedAt,
    providerVersion: `sha256:${sha256(stableStringify(payload))}:${updatedAt}`,
    payload,
  }
}

function disabled(): ConnectorError {
  return new ConnectorError(
    'VALIDATION_FAILED',
    'Medesk public API wire contract is not directly verified; production network integration is disabled',
  )
}

export function createMedeskScaffoldConnector(): ConnectorDefinition {
  const capabilities = MEDESK_SCAFFOLD_CAPABILITIES
  const ref = (type: string, value: string | undefined): EntityRef | undefined =>
    value ? { providerEntityType: type, providerEntityId: value } : undefined

  return defineConnector({
    key: MEDESK_CONNECTOR_KEY,
    displayName: 'Medesk',
    version: MEDESK_CONNECTOR_VERSION,
    categories: ['healthcare'],
    emits: ['customer', 'staff_member', 'location', 'product_or_service', 'booking', 'payment'],
    // Official production integrations use an API user id + token, but network placement/encoding
    // is intentionally undefined until Medesk's developer contract is directly verified.
    authStrategy: { kind: 'static_token', fields: ['apiUserId', 'apiToken'] },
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
        entities: MEDESK_PROJECTED_EVENT_TYPES.map((type) => ({
          providerEntityType: type,
          fields: [{ name: 'source_event_id', type: 'string' }],
        })),
      }
    },

    async normalize({ envelope, payload }): Promise<NormalizedEnvelope[]> {
      const presentFields = presentFieldsOf(payload)
      switch (envelope.providerEntityType) {
        case 'patient':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'customer',
              attributes: { displayLabel: `Medesk Patient #${envelope.providerEntityId}` },
              presentFields,
            }),
          ]
        case 'practitioner':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'staff_member',
              attributes: {
                displayLabel:
                  readString(payload, 'label') ?? `Medesk Practitioner #${envelope.providerEntityId}`,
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
                  readString(payload, 'label') ?? `Medesk Location #${envelope.providerEntityId}`,
              },
              presentFields,
            }),
          ]
        case 'service':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'product_or_service',
              attributes: {
                displayLabel:
                  readString(payload, 'label') ?? `Medesk Service #${envelope.providerEntityId}`,
              },
              presentFields,
            }),
          ]
        case 'appointment': {
          const customer = ref('patient', readString(payload, 'patient_id'))
          const staff = ref('practitioner', readString(payload, 'practitioner_id'))
          const location = ref('location', readString(payload, 'location_id'))
          const product = ref('service', readString(payload, 'service_id'))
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
        case 'payment': {
          const amountMinor = readNumber(payload, 'amount_minor')
          const currency = normalizeCurrency(payload['currency'])
          if (amountMinor === undefined || !currency)
            throw new ConnectorError('MAPPING_INVALID', 'Medesk payment has no usable amount')
          const customer = ref('patient', readString(payload, 'patient_id'))
          return [
            buildEnvelope(envelope, {
              canonicalType: 'payment',
              attributes: {
                direction: 'incoming',
                amount: { amountMinor: Math.abs(Math.trunc(amountMinor)), currency },
                confirmed: false,
              },
              operation: 'payment_recorded',
              relations: customer ? { customer } : {},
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
