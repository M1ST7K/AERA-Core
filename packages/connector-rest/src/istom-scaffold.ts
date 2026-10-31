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

export const ISTOM_CONNECTOR_KEY = 'istom'
export const ISTOM_CONNECTOR_VERSION = '0.1.0-scaffold'
export const ISTOM_DEPLOYMENTS = ['cloud', 'local'] as const
export type IstomDeployment = (typeof ISTOM_DEPLOYMENTS)[number]

export const ISTOM_PUBLIC_API_STATUS = {
  cloud: 'vendor-claims-api-no-public-contract',
  local: 'no-public-third-party-api-contract',
} as const

export type IstomConfig = { deployment: IstomDeployment }

export function parseIstomConfig(
  input: Readonly<Record<string, unknown>>,
): { ok: true; value: IstomConfig } | { ok: false; errors: Record<string, string> } {
  const deployment = input['deployment']
  if (
    typeof deployment !== 'string' ||
    !ISTOM_DEPLOYMENTS.includes(deployment as IstomDeployment)
  )
    return { ok: false, errors: { deployment: 'INVALID' } }
  return { ok: true, value: { deployment: deployment as IstomDeployment } }
}

/** Internal analytics-safe projection names; not claims about iStom API resource names. */
export const ISTOM_PROJECTED_EVENT_TYPES = [
  'patient_ref',
  'practitioner',
  'location',
  'service',
  'appointment',
  'payment',
] as const
export type IstomProjectedEventType = (typeof ISTOM_PROJECTED_EVENT_TYPES)[number]

export type IstomProjectedEvent = {
  type: IstomProjectedEventType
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

export const ISTOM_SCAFFOLD_CAPABILITIES = defineCapabilities({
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

function allowedType(value: unknown): IstomProjectedEventType | undefined {
  return typeof value === 'string' && ISTOM_PROJECTED_EVENT_TYPES.includes(value as IstomProjectedEventType)
    ? (value as IstomProjectedEventType)
    : undefined
}

/** Unknown properties are dropped before raw ingestion to enforce the healthcare v1 boundary. */
export function toIstomRawEvent(
  input: IstomProjectedEvent & Record<string, unknown>,
): RawConnectorEvent {
  const type = allowedType(input.type)
  const id = typeof input.id === 'string' ? input.id.trim() : ''
  const updatedAt = iso(input.updatedAt)
  if (!type || !id || !updatedAt)
    throw new ConnectorError(
      'MAPPING_INVALID',
      'iStom projected event requires an allowed type, id and updatedAt',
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
        'iStom payment projection requires integer amountMinor and ISO currency',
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

function disabled(config: IstomConfig): ConnectorError {
  return new ConnectorError(
    'VALIDATION_FAILED',
    `iStom ${config.deployment} API/auth contract is not directly verified; network integration is disabled`,
  )
}

export function createIstomScaffoldConnector(config: IstomConfig): ConnectorDefinition {
  const capabilities = ISTOM_SCAFFOLD_CAPABILITIES
  const ref = (type: string, value: string | undefined): EntityRef | undefined =>
    value ? { providerEntityType: type, providerEntityId: value } : undefined

  return defineConnector({
    key: ISTOM_CONNECTOR_KEY,
    displayName: 'iStom',
    version: ISTOM_CONNECTOR_VERSION,
    categories: ['healthcare'],
    emits: ['customer', 'staff_member', 'location', 'product_or_service', 'booking', 'payment'],
    authStrategy: { kind: 'none' },
    capabilities,

    async testConnection() {
      const error = disabled(config)
      return { ok: false, code: error.code, message: error.message }
    },
    async startInitialSync() {
      throw disabled(config)
    },
    async runIncrementalSync() {
      throw disabled(config)
    },
    async getSchemaMetadata() {
      return {
        entities: ISTOM_PROJECTED_EVENT_TYPES.map((type) => ({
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
              attributes: { displayLabel: `iStom Patient #${envelope.providerEntityId}` },
              presentFields,
            }),
          ]
        case 'practitioner':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'staff_member',
              attributes: {
                displayLabel:
                  readString(payload, 'label') ?? `iStom Practitioner #${envelope.providerEntityId}`,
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
                  readString(payload, 'label') ?? `iStom Location #${envelope.providerEntityId}`,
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
                  readString(payload, 'label') ?? `iStom Service #${envelope.providerEntityId}`,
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
            throw new ConnectorError('MAPPING_INVALID', 'iStom payment has no usable amount')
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
