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

export const PABAU_CONNECTOR_KEY = 'pabau'
export const PABAU_CONNECTOR_VERSION = '0.1.0-scaffold'

/** Internal projection names only; they are not claims about Pabau endpoint names. */
export const PABAU_PROJECTED_EVENT_TYPES = [
  'patient_ref',
  'practitioner',
  'location',
  'service',
  'appointment',
] as const
export type PabauProjectedEventType =
  (typeof PABAU_PROJECTED_EVENT_TYPES)[number]

export type PabauProjectedEvent = {
  type: PabauProjectedEventType
  id: string
  updatedAt: string
  status?: string
  label?: string
  patientId?: string
  practitionerId?: string
  locationId?: string
  serviceId?: string
}

export const PABAU_SCAFFOLD_CAPABILITIES = defineCapabilities({
  patients: true,
  practitioners: true,
  locations: true,
  services: true,
  appointments: true,
  payments: false,
  verifiedRevenue: false,
  polling: false,
  historicalSync: false,
  incrementalSync: false,
  webhooks: false,
})

function iso(value: unknown): string | undefined {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value)))
    return undefined
  return new Date(value).toISOString()
}

function eventType(value: unknown): PabauProjectedEventType | undefined {
  return typeof value === 'string' &&
    PABAU_PROJECTED_EVENT_TYPES.includes(value as PabauProjectedEventType)
    ? (value as PabauProjectedEventType)
    : undefined
}

/**
 * Converts an already-minimized future wire record into a raw event. Unknown properties are ignored,
 * so patient demographics/contact data, appointment free text and clinical resources cannot enter the
 * healthcare v1 payload through this boundary when a production wire adapter is added later.
 */
export function toPabauRawEvent(
  input: PabauProjectedEvent & Record<string, unknown>,
): RawConnectorEvent {
  const type = eventType(input.type)
  const id = typeof input.id === 'string' ? input.id.trim() : ''
  const updatedAt = iso(input.updatedAt)
  if (!type || !id || !updatedAt)
    throw new ConnectorError(
      'MAPPING_INVALID',
      'Pabau projected event requires an allowed type, id and updatedAt',
    )

  const label =
    typeof input.label === 'string' && input.label.trim()
      ? input.label.trim().slice(0, 160)
      : undefined
  const patientId =
    typeof input.patientId === 'string' ? input.patientId.trim() : ''
  const practitionerId =
    typeof input.practitionerId === 'string' ? input.practitionerId.trim() : ''
  const locationId =
    typeof input.locationId === 'string' ? input.locationId.trim() : ''
  const serviceId =
    typeof input.serviceId === 'string' ? input.serviceId.trim() : ''
  const status =
    typeof input.status === 'string' ? input.status.trim().slice(0, 120) : ''

  const payload: Record<string, unknown> = { source_event_id: id }
  if (label) payload['label'] = label
  if (patientId) payload['patient_id'] = patientId
  if (practitionerId) payload['practitioner_id'] = practitionerId
  if (locationId) payload['location_id'] = locationId
  if (serviceId) payload['service_id'] = serviceId
  if (status) payload['status'] = status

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
    'Pabau production API wire contract is not directly verified; network integration is disabled',
  )
}

export function createPabauScaffoldConnector(): ConnectorDefinition {
  const capabilities = PABAU_SCAFFOLD_CAPABILITIES
  const ref = (
    type: string,
    value: string | undefined,
  ): EntityRef | undefined =>
    value ? { providerEntityType: type, providerEntityId: value } : undefined

  return defineConnector({
    key: PABAU_CONNECTOR_KEY,
    displayName: 'Pabau',
    version: PABAU_CONNECTOR_VERSION,
    categories: ['healthcare'],
    emits: [
      'customer',
      'staff_member',
      'location',
      'product_or_service',
      'booking',
    ],
    // Pabau officially exposes API keys through Developer Hub / Private Apps, but the exact
    // production wire placement is deliberately undefined until the current contract is verified.
    authStrategy: { kind: 'static_token', fields: ['apiKey'] },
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
        entities: PABAU_PROJECTED_EVENT_TYPES.map((type) => ({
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
              attributes: {
                displayLabel: `Pabau Patient #${envelope.providerEntityId}`,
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
                  readString(payload, 'label') ??
                  `Pabau Practitioner #${envelope.providerEntityId}`,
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
                  readString(payload, 'label') ??
                  `Pabau Location #${envelope.providerEntityId}`,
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
                  readString(payload, 'label') ??
                  `Pabau Service #${envelope.providerEntityId}`,
              },
              presentFields,
            }),
          ]
        case 'appointment': {
          const customer = ref('patient', readString(payload, 'patient_id'))
          const staff = ref(
            'practitioner',
            readString(payload, 'practitioner_id'),
          )
          const location = ref(
            'location',
            readString(payload, 'location_id'),
          )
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
        default:
          return []
      }
    },
  })
}
