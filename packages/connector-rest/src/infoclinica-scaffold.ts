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

export const INFOCLINICA_CONNECTOR_KEY = 'infoclinica'
export const INFOCLINICA_CONNECTOR_VERSION = '0.1.0-scaffold'

export type InfoclinicaConfig = { portalUrl: string }

export function parseInfoclinicaConfig(
  input: Readonly<Record<string, unknown>>,
): { ok: true; value: InfoclinicaConfig } | { ok: false; errors: Record<string, string> } {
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

export const INFOCLINICA_PROJECTED_EVENT_TYPES = [
  'patient_ref',
  'practitioner',
  'location',
  'appointment',
  'payment',
] as const
export type InfoclinicaProjectedEventType = (typeof INFOCLINICA_PROJECTED_EVENT_TYPES)[number]

export type InfoclinicaProjectedEvent = {
  type: InfoclinicaProjectedEventType
  id: string
  updatedAt: string
  status?: string
  label?: string
  patientId?: string
  practitionerId?: string
  locationId?: string
  amountMinor?: number
  currency?: string
}

export const INFOCLINICA_SCAFFOLD_CAPABILITIES = defineCapabilities({
  patients: true,
  practitioners: true,
  locations: true,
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

function allowedType(value: unknown): InfoclinicaProjectedEventType | undefined {
  return typeof value === 'string' &&
    INFOCLINICA_PROJECTED_EVENT_TYPES.includes(value as InfoclinicaProjectedEventType)
    ? (value as InfoclinicaProjectedEventType)
    : undefined
}

/** Unknown properties are deliberately dropped at the healthcare v1 boundary. */
export function toInfoclinicaRawEvent(
  input: InfoclinicaProjectedEvent & Record<string, unknown>,
): RawConnectorEvent {
  const type = allowedType(input.type)
  const id = typeof input.id === 'string' ? input.id.trim() : ''
  const updatedAt = iso(input.updatedAt)
  if (!type || !id || !updatedAt)
    throw new ConnectorError(
      'MAPPING_INVALID',
      'Infoclinica projected event requires an allowed type, id and updatedAt',
    )

  const payload: Record<string, unknown> = { source_event_id: id }
  const label = typeof input.label === 'string' && input.label.trim()
    ? input.label.trim().slice(0, 160)
    : undefined
  const status = typeof input.status === 'string' ? input.status.trim().slice(0, 120) : ''
  const patientId = typeof input.patientId === 'string' ? input.patientId.trim() : ''
  const practitionerId =
    typeof input.practitionerId === 'string' ? input.practitionerId.trim() : ''
  const locationId = typeof input.locationId === 'string' ? input.locationId.trim() : ''
  if (label) payload['label'] = label
  if (status) payload['status'] = status
  if (patientId) payload['patient_id'] = patientId
  if (practitionerId) payload['practitioner_id'] = practitionerId
  if (locationId) payload['location_id'] = locationId
  if (type === 'payment') {
    const currency = normalizeCurrency(input.currency)
    if (!Number.isSafeInteger(input.amountMinor) || !currency)
      throw new ConnectorError(
        'MAPPING_INVALID',
        'Infoclinica payment projection requires integer amountMinor and ISO currency',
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
    'Infoclinica portal API endpoint/auth contract is not directly verified; network integration is disabled',
  )
}

export function createInfoclinicaScaffoldConnector(
  config: InfoclinicaConfig,
): ConnectorDefinition {
  const capabilities = INFOCLINICA_SCAFFOLD_CAPABILITIES
  const ref = (type: string, value: string | undefined): EntityRef | undefined =>
    value ? { providerEntityType: type, providerEntityId: value } : undefined

  return defineConnector({
    key: INFOCLINICA_CONNECTOR_KEY,
    displayName: 'Инфоклиника',
    version: INFOCLINICA_CONNECTOR_VERSION,
    categories: ['healthcare'],
    emits: ['customer', 'staff_member', 'location', 'booking', 'payment'],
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
        entities: INFOCLINICA_PROJECTED_EVENT_TYPES.map((type) => ({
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
            attributes: { displayLabel: `Infoclinica Patient #${envelope.providerEntityId}` },
            presentFields,
          })]
        case 'practitioner':
          return [buildEnvelope(envelope, {
            canonicalType: 'staff_member',
            attributes: {
              displayLabel:
                readString(payload, 'label') ?? `Infoclinica Staff #${envelope.providerEntityId}`,
            },
            presentFields,
          })]
        case 'location':
          return [buildEnvelope(envelope, {
            canonicalType: 'location',
            attributes: {
              displayLabel:
                readString(payload, 'label') ?? `Infoclinica Location #${envelope.providerEntityId}`,
            },
            presentFields,
          })]
        case 'appointment': {
          const customer = ref('patient', readString(payload, 'patient_id'))
          const staff = ref('practitioner', readString(payload, 'practitioner_id'))
          const location = ref('location', readString(payload, 'location_id'))
          return [buildEnvelope(envelope, {
            canonicalType: 'booking',
            attributes: {},
            nativeStatus: readString(payload, 'status') ?? '',
            relations: {
              ...(customer ? { customer } : {}),
              ...(staff ? { staff } : {}),
              ...(location ? { location } : {}),
            },
            presentFields,
          })]
        }
        case 'payment': {
          const amountMinor = readNumber(payload, 'amount_minor')
          const currency = normalizeCurrency(payload['currency'])
          if (amountMinor === undefined || !currency)
            throw new ConnectorError('MAPPING_INVALID', 'Infoclinica payment has no usable amount')
          const customer = ref('patient', readString(payload, 'patient_id'))
          return [buildEnvelope(envelope, {
            canonicalType: 'payment',
            attributes: {
              direction: 'incoming',
              amount: { amountMinor: Math.abs(Math.trunc(amountMinor)), currency },
              confirmed: false,
            },
            operation: 'payment_recorded',
            relations: customer ? { customer } : {},
            presentFields,
          })]
        }
        default:
          return []
      }
    },
  })
}
