import {
  ConnectorError,
  MissingFieldError,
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
  type NormalizedEnvelopeOf,
  type RawConnectorEvent,
} from '@aera/connector-sdk'
import { parseTildaEvents } from './tilda'
import {
  CAPABILITY_FOR_TYPE,
  defineCapabilities,
  type CanonicalType,
  type Money,
} from '@aera/domain'

/** The sender put an amount on the record, in either field. */
const hasAmount = (payload: Readonly<Record<string, unknown>>): boolean =>
  ['amount_minor', 'amount'].some((key) => {
    const value = payload[key]
    return typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')
  })

export const GENERIC_WEBHOOK_KEY = 'generic-webhook'

export const GENERIC_ENTITY_TYPES = [
  'customer',
  'lead',
  'opportunity',
  'booking',
  'order',
  'payment',
  'marketing_performance',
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
  /** Direct Tilda form webhook: authenticated raw provider payload, never an AERA event. */
  payloadFormat?: 'tilda'
  /** The configured marketing events carry advertising spend (ADR-018). */
  adSpend?: boolean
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
    adSpend: options.adSpend === true && options.entityTypes.includes('marketing_performance'),
    webhooks: true,
    customStatuses: true,
  })
  const ref = (type: string, id: string | undefined): EntityRef | undefined =>
    id ? { providerEntityType: type, providerEntityId: id } : undefined

  const definition = defineConnector({
    key: GENERIC_WEBHOOK_KEY,
    displayName: 'Generic Webhook',
    version: '1.1.0',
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
      return (options.payloadFormat === 'tilda'
        ? parseTildaEvents(request.body, request.headers['content-type'], request.receivedAt)
        : parseEvents(request.body))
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
      const moneyFrom = (minorKey: string, majorKey: string): Money | undefined => {
        const major = payload[majorKey]
        const amountMinor =
          readNumber(payload, minorKey) ??
          (currency && (typeof major === 'string' || typeof major === 'number')
            ? toMinorUnits(major, 'major', currency)
            : undefined)
        return amountMinor !== undefined && currency
          ? { amountMinor: Math.round(amountMinor), currency }
          : undefined
      }
      // `amount` (major units, e.g. "1 234,50") is accepted for senders that cannot convert.
      const money = moneyFrom('amount_minor', 'amount')
      const aeraLeadId = readString(payload, 'aera_lead_id')
      const identifiers = aeraLeadId ? [{ method: 'aera_lead_id' as const, value: aeraLeadId }] : []
      const customer = ref('customer', readString(payload, 'customer_id'))
      const status = readString(payload, 'status') ?? ''
      const label = readString(payload, 'label')?.trim().slice(0, 160) || undefined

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
              // The deal or order name as the source shows it (ADR-022); none means none.
              attributes: {
                ...(label ? { displayLabel: label } : {}),
                ...(money ? { expectedValue: money } : {}),
              },
              nativeStatus: status,
              relations: { ...(customer ? { customer } : {}), ...(lead ? { lead } : {}) },
              identifiers,
              presentFields,
            }),
          ]
        }
        case 'payment': {
          // An amount without a currency is not money AERA can count: say so, never drop it.
          if (!money && !currency && hasAmount(payload))
            throw new MissingFieldError('payment', 'currency', 'Payment has an amount but no currency')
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
        case 'marketing_performance': {
          const spend = moneyFrom('spend_minor', 'spend')
          const conversionValue = moneyFrom('conversion_value_minor', 'conversion_value')
          const number = (key: string) => {
            const value = readNumber(payload, key)
            return value !== undefined && Number.isFinite(value) ? value : undefined
          }
          const attributes: NormalizedEnvelopeOf<'marketing_performance'>['attributes'] = {}
          const eventType = readString(payload, 'event_type')
          const periodStart = readString(payload, 'period_start')
          const periodEnd = readString(payload, 'period_end')
          const campaignId = readString(payload, 'campaign_id')
          const campaignName = readString(payload, 'campaign_name')
          const adGroupId = readString(payload, 'ad_group_id')
          const adId = readString(payload, 'ad_id')
          const impressions = number('impressions')
          const clicks = number('clicks')
          const conversions = number('conversions')
          if (eventType !== undefined) attributes.eventType = eventType
          if (periodStart !== undefined) attributes.periodStart = periodStart
          if (periodEnd !== undefined) attributes.periodEnd = periodEnd
          if (campaignId !== undefined) attributes.campaignId = campaignId
          if (campaignName !== undefined) attributes.campaignName = campaignName
          if (adGroupId !== undefined) attributes.adGroupId = adGroupId
          if (adId !== undefined) attributes.adId = adId
          if (impressions !== undefined) attributes.impressions = impressions
          if (clicks !== undefined) attributes.clicks = clicks
          if (spend !== undefined) attributes.spend = spend
          if (conversions !== undefined) attributes.conversions = conversions
          if (conversionValue !== undefined) attributes.conversionValue = conversionValue
          return [
            buildEnvelope(envelope, {
              canonicalType: 'marketing_performance',
              attributes,
              presentFields,
            }),
          ]
        }
      }
    },
  })
  return definition
}
