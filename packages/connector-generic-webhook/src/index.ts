import {
  ConnectorError,
  buildEnvelope,
  defineConnector,
  presentFieldsOf,
  readNumber,
  readString,
  toMinorUnits,
  verifyWebhookSignature,
  verifyWebhookToken,
  type ConnectorDefinition,
  type EntityRef,
  type NormalizedEnvelope,
  type RawConnectorEvent,
} from '@aera/connector-sdk'
import { CAPABILITY_FOR_TYPE, defineCapabilities, type CanonicalType } from '@aera/domain'

export const GENERIC_WEBHOOK_KEY = 'generic-webhook'

export const GENERIC_ENTITY_TYPES = [
  'customer',
  'lead',
  'opportunity',
  'booking',
  'order',
  'payment',
] as const
export type GenericEntityType = (typeof GENERIC_ENTITY_TYPES)[number]

/** AERA Generic Event format (blueprint §47). Documented in docs/connectors/generic-webhook.md. */
export type GenericEvent = {
  event_id: string
  occurred_at: string
  entity_type: GenericEntityType
  operation: 'created' | 'updated' | 'deleted'
  external_id: string
  fields: Record<string, unknown>
}

function parseEvents(body: string): GenericEvent[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    throw new ConnectorError('VALIDATION_FAILED', 'Body is not valid JSON')
  }
  const list = Array.isArray(parsed) ? parsed : [parsed]
  return list.map((raw, index) => {
    const e = raw as Partial<GenericEvent>
    const valid =
      typeof e.event_id === 'string' &&
      typeof e.external_id === 'string' &&
      typeof e.occurred_at === 'string' &&
      !Number.isNaN(Date.parse(e.occurred_at)) &&
      GENERIC_ENTITY_TYPES.includes(e.entity_type as GenericEntityType) &&
      ['created', 'updated', 'deleted'].includes(e.operation as string) &&
      typeof e.fields === 'object' &&
      e.fields !== null
    if (!valid)
      throw new ConnectorError(
        'VALIDATION_FAILED',
        `Event ${index} does not match the Generic Event format`,
      )
    return e as GenericEvent
  })
}

/**
 * Capabilities are declared by the customer when configuring the endpoint: which entity types
 * their system will send. Never inferred from the sender's name.
 */
export type WebhookVerification = 'hmac' | 'token'

export function createGenericWebhookConnector(options: {
  entityTypes: GenericEntityType[]
  /** `hmac` (default) for senders that sign; `token` for no-code platforms (see the ADR). */
  verification?: WebhookVerification
}): ConnectorDefinition {
  const flags = Object.fromEntries(options.entityTypes.map((t) => [CAPABILITY_FOR_TYPE[t], true]))
  const hasOutcomes = options.entityTypes.some(
    (t) => t === 'opportunity' || t === 'booking' || t === 'order',
  )
  const capabilities = defineCapabilities({
    ...flags,
    outcomes: hasOutcomes,
    expectedValue: hasOutcomes,
    verifiedRevenue: options.entityTypes.includes('payment'),
    webhooks: true,
    customStatuses: true,
  })
  const ref = (type: string, id: string | undefined): EntityRef | undefined =>
    id ? { providerEntityType: type, providerEntityId: id } : undefined

  const definition = defineConnector({
    key: GENERIC_WEBHOOK_KEY,
    displayName: 'Generic Webhook',
    version: '1.0.0',
    categories: ['custom_api', 'other'],
    emits: [...options.entityTypes] as CanonicalType[],
    authStrategy: { kind: 'hmac_webhook' },
    capabilities,

    async testConnection(ctx) {
      if (!ctx.credentials.webhookSecret)
        return { ok: false, code: 'AUTH_INVALID', message: 'Signing secret not configured' }
      if (ctx.credentials.status === 'expired')
        return { ok: false, code: 'AUTH_EXPIRED', message: 'Signing secret expired' }
      if (ctx.credentials.status === 'revoked')
        return { ok: false, code: 'AUTH_REVOKED', message: 'Signing secret revoked' }
      return { ok: true, accountDescriptor: 'Generic webhook endpoint', capabilities }
    },
    async startInitialSync(ctx) {
      return { cursor: null, historyFrom: ctx.historyFrom, resources: [] }
    },
    async runIncrementalSync() {
      return { events: [], nextCursor: null, hasMore: false }
    },

    async handleWebhook(ctx, request): Promise<RawConnectorEvent[]> {
      const secret = ctx.credentials.webhookSecret
      if (!secret)
        throw new ConnectorError('WEBHOOK_SIGNATURE_INVALID', 'No signing secret configured')
      if (options.verification === 'token') verifyWebhookToken(secret, request)
      else verifyWebhookSignature(secret, request)
      return parseEvents(request.body)
        .filter((e) => options.entityTypes.includes(e.entity_type))
        .map((e) => ({
          providerEventId: e.event_id,
          providerEntityType: e.entity_type,
          providerEntityId: e.external_id,
          eventType: e.operation,
          occurredAt: e.occurred_at,
          payload: e.fields,
        }))
    },

    async normalize({ envelope, payload }): Promise<NormalizedEnvelope[]> {
      const type = envelope.providerEntityType as GenericEntityType
      if (!options.entityTypes.includes(type)) return []
      const presentFields = presentFieldsOf(payload)
      const currency = readString(payload, 'currency')?.trim().toUpperCase()
      // `amount` (major units, e.g. "1 234,50") is accepted for senders that cannot convert.
      const major = payload['amount']
      const amountMinor =
        readNumber(payload, 'amount_minor') ??
        (currency && (typeof major === 'string' || typeof major === 'number')
          ? toMinorUnits(major, 'major', currency)
          : undefined)
      const money =
        amountMinor !== undefined && currency
          ? { amountMinor: Math.round(amountMinor), currency }
          : undefined
      const aeraLeadId = readString(payload, 'aera_lead_id')
      const identifiers = aeraLeadId ? [{ method: 'aera_lead_id' as const, value: aeraLeadId }] : []
      const customer = ref('customer', readString(payload, 'customer_id'))
      const status = readString(payload, 'status') ?? ''

      switch (type) {
        case 'customer':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'customer',
              attributes: {
                displayLabel: readString(payload, 'label') ?? envelope.providerEntityId,
              },
              presentFields,
            }),
          ]
        case 'lead':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'lead',
              attributes: {},
              nativeStatus: status,
              relations: customer ? { customer } : {},
              identifiers,
              presentFields,
            }),
          ]
        case 'opportunity':
        case 'booking':
        case 'order': {
          const lead = ref('lead', readString(payload, 'lead_id'))
          return [
            buildEnvelope(envelope, {
              canonicalType: type,
              attributes: money ? { expectedValue: money } : {},
              nativeStatus: status,
              relations: { ...(customer ? { customer } : {}), ...(lead ? { lead } : {}) },
              identifiers,
              presentFields,
            }),
          ]
        }
        case 'payment': {
          if (!money) return []
          const outcomeType = readString(payload, 'outcome_type') ?? 'order'
          const outcome = ref(outcomeType, readString(payload, 'outcome_id'))
          const refund = readString(payload, 'direction') === 'refund'
          return [
            buildEnvelope(envelope, {
              canonicalType: 'payment',
              attributes: {
                direction: refund ? 'refund' : 'incoming',
                amount: money,
                confirmed: payload.confirmed === true || payload.confirmed === 'true',
              },
              operation:
                envelope.eventType === 'deleted'
                  ? 'deleted'
                  : refund
                    ? 'refunded'
                    : 'payment_recorded',
              relations: { ...(customer ? { customer } : {}), ...(outcome ? { outcome } : {}) },
              presentFields,
            }),
          ]
        }
      }
    },
  })
  return definition
}
