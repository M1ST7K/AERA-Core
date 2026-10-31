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

export const INFODENT_CONNECTOR_KEY = 'infodent'
export const INFODENT_CONNECTOR_VERSION = '0.1.0-scaffold'

export type InfodentConfig = { portalUrl: string }

export function parseInfodentConfig(
  input: Readonly<Record<string, unknown>>,
): { ok: true; value: InfodentConfig } | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {}
  let portalUrl = ''
  if (typeof input['portalUrl'] !== 'string') errors['portalUrl'] = 'REQUIRED'
  else {
    try {
      const url = new URL(input['portalUrl'])
      if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        (url.pathname !== '/' && url.pathname !== '')
      )
        errors['portalUrl'] = 'INVALID'
      else portalUrl = url.origin
    } catch {
      errors['portalUrl'] = 'INVALID'
    }
  }
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, value: { portalUrl } }
}

/** Internal analytics-safe projection names; not claims about portal endpoint names. */
export const INFODENT_PROJECTED_EVENT_TYPES = [
  'patient_ref',
  'practitioner',
  'location',
  'service',
  'appointment',
  'payment',
] as const
export type InfodentProjectedEventType = (typeof INFODENT_PROJECTED_EVENT_TYPES)[number]

export type InfodentProjectedEvent = {
  type: InfodentProjectedEventType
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

export const INFODENT_SCAFFOLD_CAPABILITIES = defineCapabilities({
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

function allowedType(value: unknown): InfodentProjectedEventType | undefined {
  return typeof value === 'string' &&
    INFODENT_PROJECTED_EVENT_TYPES.includes(value as InfodentProjectedEventType)
    ? (value as InfodentProjectedEventType)
    : undefined
}

/** Unknown properties are dropped before raw ingestion to enforce the healthcare v1 boundary. */
export function toInfodentRawEvent(
  input: InfodentProjectedEvent & Record<string, unknown>,
): RawConnectorEvent {
  const type = allowedType(input.type)
  const id = typeof input.id === 'string' ? input.id.trim() : ''
  const updatedAt = iso(input.updatedAt)
  if (!type || !id || !updatedAt)
    throw new ConnectorError(
      'MAPPING_INVALID',
      'Infodent projected event requires an allowed type, id and updatedAt',
    )

  const payload: Record<string, unknown> = { source_event_id: id }
  const label =
    typeof input.label === 'string' && input.label.trim()
      ? input.label.trim().slice(0, 160)
      : undefined
  const status = typeof input.status === 'string' ? input.status.trim().slice(0, 120) : ''
  const patientId = typeof input.patientId === 'string' ? input.patientId.trim() : ''
  const practitionerId =
    typeof input.practitionerId === 'string' ? input.practitionerId.trim() : ''
  const locationId = typeof input.locationId === 'string' ? input.locationId.trim() : ''
  const serviceId = typeof input.serviceId === 'string' ? input.serviceId.trim() : ''

  if (label) payload['label'] = label
  if (status) payload['status'] = status
  if (patientId) payload['patient_id'] = patientId
  if (practitionerId) payload['practitioner_id'] = practitionerId
  if (locationId) payload['location_id'] = locationId
  if (serviceId) payload['service_id'] = serviceId

  if (type === 'payment') {
    const currency = normalizeCurrency(input.currency)
    if (!Number.isSafeInteger(input.amountMinor) || !currency)
      throw new ConnectorError(
        'MAPPING_INVALID',
        'Infodent payment projection requires integer amountMinor and ISO currency',
      )
    payload['amount_minor'] = input.amountMinor
    payload['currency'] = currency
    payload['confirmed'] = false
  }

  return {
    providerEntityType: type === 'patient_ref' ? 'patient' : type,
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
    'Infodent portal endpoint/auth serialization is not directly verified; network integration is disabled',
  )
}

export function createInfodentScaffoldConnector(config: InfodentConfig): ConnectorDefinition {
  const capabilities = INFODENT_SCAFFOLD_CAPABILITIES
  const ref = (type: string, value: string | undefined): EntityRef | undefined =>
    value ? { providerEntityType: type, providerEntityId: value } : undefined

  return defineConnector({
    key: INFODENT_CONNECTOR_KEY,
    displayName: 'Инфодент',
    version: INFODENT_CONNECTOR_VERSION,
    categories: ['healthcare'],
    emits: ['customer', 'staff_member', 'location', 'product_or_service', 'booking', 'payment'],
    authStrategy: { kind: 'static_token', fields: ['secretKey'] },
    capabilities,

    async testConnection() {
      void config.portalUrl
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
        entities: INFODENT_PROJECTED_EVENT_TYPES.map((type) => ({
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
              attributes: { displayLabel: `Infodent Patient #${envelope.providerEntityId}` },
              presentFields,
            }),
          ]
        case 'practitioner':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'staff_member',
              attributes: {
                displayLabel:
                  readString(payload, 'label') ?? `Infodent Staff #${envelope.providerEntityId}`,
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
                  readString(payload, 'label') ?? `Infodent Location #${envelope.providerEntityId}`,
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
                  readString(payload, 'label') ?? `Infodent Service #${envelope.providerEntityId}`,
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
            throw new ConnectorError('MAPPING_INVALID', 'Infodent payment has no usable amount')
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
