import {
  buildEnvelope,
  ConnectorError,
  defineConnector,
  presentFieldsOf,
  readString,
  sha256,
  stableStringify,
  type ConnectorDefinition,
  type NormalizedEnvelope,
  type RawConnectorEvent,
} from '@aera/connector-sdk'
import { defineCapabilities } from '@aera/domain'

export const ZABOTA_CONNECTOR_KEY = 'zabota-2'
export const ZABOTA_CONNECTOR_VERSION = '0.1.0-scaffold'

/**
 * Public product capabilities confirmed by Забота 2.0 materials. These are internal projection
 * names, not claims about a private API endpoint/event catalogue.
 */
export const ZABOTA_PROJECTED_EVENT_TYPES = [
  'appointment_status',
  'rfm_segment',
  'cohort_metric',
  'campaign',
  'communication_delivery',
  'nps',
  'reputation',
  'loyalty',
] as const
export type ZabotaProjectedEventType = (typeof ZABOTA_PROJECTED_EVENT_TYPES)[number]

export const ZABOTA_CHANNELS = [
  'max',
  'telegram',
  'sms',
  'whatsapp',
  'viber',
  'voice',
  'email',
  'other',
] as const
export type ZabotaChannel = (typeof ZABOTA_CHANNELS)[number]

export const ZABOTA_RFM_SEGMENTS = [
  'champions',
  'loyal',
  'new_loyal',
  'growing',
  'at_risk',
  'sleeping',
  'regular',
] as const
export type ZabotaRfmSegment = (typeof ZABOTA_RFM_SEGMENTS)[number]

/**
 * Minimal internal projection. It deliberately has no patient name, phone/e-mail, message body,
 * diagnosis, clinical note, treatment detail or free-text feedback field.
 */
export type ZabotaProjectedEvent = {
  type: ZabotaProjectedEventType
  id: string
  updatedAt: string
  appointmentId?: string
  status?: string
  rfmSegment?: ZabotaRfmSegment
  channel?: ZabotaChannel
  delivered?: boolean
  score?: number
  rating?: number
  loyaltyLevel?: string
}

export const ZABOTA_SCAFFOLD_CAPABILITIES = defineCapabilities({
  appointments: true,
  outcomes: true,
  campaigns: true,
  communications: true,
  nps: true,
  reputation: true,
  loyalty: true,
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

function enumValue<T extends string>(value: unknown, values: readonly T[]): T | undefined {
  return typeof value === 'string' && values.includes(value as T) ? (value as T) : undefined
}

/**
 * Builds a deliberately minimized raw event from a future partner/private adapter. Unknown input
 * fields are dropped, so adding a message body or patient PII upstream does not silently cross the
 * AERA healthcare v1 boundary.
 */
export function toZabotaRawEvent(
  input: ZabotaProjectedEvent & Record<string, unknown>,
): RawConnectorEvent {
  const type = enumValue(input.type, ZABOTA_PROJECTED_EVENT_TYPES)
  const id = typeof input.id === 'string' ? input.id.trim() : ''
  const updatedAt = iso(input.updatedAt)
  if (!type || !id || !updatedAt)
    throw new ConnectorError(
      'MAPPING_INVALID',
      'Zabota projected event requires an allowed type, id and updatedAt',
    )

  if (type === 'appointment_status') {
    const appointmentId =
      typeof input.appointmentId === 'string' ? input.appointmentId.trim() : ''
    const status = typeof input.status === 'string' ? input.status.trim() : ''
    if (!appointmentId || !status)
      throw new ConnectorError(
        'MAPPING_INVALID',
        'Zabota appointment status projection requires appointmentId and status',
      )
    const payload = {
      status: status.slice(0, 120),
      source_event_id: id,
    }
    return {
      providerEntityType: 'appointment',
      providerEntityId: appointmentId,
      eventType: 'updated',
      occurredAt: updatedAt,
      providerVersion: `sha256:${sha256(stableStringify(payload))}:${updatedAt}`,
      payload,
    }
  }

  const payload: Record<string, unknown> = { source_event_id: id }
  const segment = enumValue(input.rfmSegment, ZABOTA_RFM_SEGMENTS)
  const channel = enumValue(input.channel, ZABOTA_CHANNELS)
  if (segment) payload['rfm_segment'] = segment
  if (channel) payload['channel'] = channel
  if (typeof input.delivered === 'boolean') payload['delivered'] = input.delivered
  if (
    typeof input.score === 'number' &&
    Number.isFinite(input.score) &&
    input.score >= 0 &&
    input.score <= 10
  )
    payload['score'] = input.score
  if (
    typeof input.rating === 'number' &&
    Number.isFinite(input.rating) &&
    input.rating >= 0 &&
    input.rating <= 5
  )
    payload['rating'] = input.rating
  if (typeof input.loyaltyLevel === 'string' && input.loyaltyLevel.trim())
    payload['loyalty_level'] = input.loyaltyLevel.trim().slice(0, 80)

  return {
    providerEntityType: type,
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
    'Zabota 2.0 partner API contract is unavailable; network integration is disabled',
  )
}

/**
 * Fail-closed scaffold only. There is intentionally no transport, auth field, endpoint, polling or
 * webhook implementation until #249 provides an official partner/private contract.
 */
export function createZabotaScaffoldConnector(): ConnectorDefinition {
  const capabilities = ZABOTA_SCAFFOLD_CAPABILITIES
  return defineConnector({
    key: ZABOTA_CONNECTOR_KEY,
    displayName: 'Забота 2.0',
    version: ZABOTA_CONNECTOR_VERSION,
    categories: ['medical_crm'],
    emits: ['booking'],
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
        entities: ZABOTA_PROJECTED_EVENT_TYPES.map((eventType) => ({
          providerEntityType: eventType,
          fields: [{ name: 'source_event_id', type: 'string' }],
        })),
      }
    },

    async normalize({ envelope, payload }): Promise<NormalizedEnvelope[]> {
      if (envelope.providerEntityType !== 'appointment') return []
      const status = readString(payload, 'status')
      if (!status)
        throw new ConnectorError('MAPPING_INVALID', 'Zabota appointment event has no status')
      return [
        buildEnvelope(envelope, {
          canonicalType: 'booking',
          attributes: {},
          nativeStatus: status,
          presentFields: presentFieldsOf(payload),
        }),
      ]
    },
  })
}
