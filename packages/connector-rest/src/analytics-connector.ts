import type { NormalizedEnvelope } from '@aera/connector-sdk'
import {
  createRestConnector as createBaseRestConnector,
  type RestConnectorOptions,
} from './connector'

const nonNegativeInt = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined

/**
 * Provider-neutral REST connector plus analytics-only canonical attributes. The base connector
 * still owns transport, OAuth, pagination, mapping and safety; this wrapper only promotes the
 * already-minimized mapped payload into typed marketing-performance attributes.
 */
export function createRestConnector(options: RestConnectorOptions) {
  const base = createBaseRestConnector(options)
  if (options.config.template !== 'google-analytics') return base

  return {
    ...base,
    async normalize(input: Parameters<typeof base.normalize>[0]): Promise<NormalizedEnvelope[]> {
      const envelopes = await base.normalize(input)
      return envelopes.map((envelope) => {
        if (envelope.canonicalType !== 'marketing_performance') return envelope
        const payload = input.payload
        const currency = text(payload['currency'])
        const conversionMinor = nonNegativeInt(payload['conversion_value_minor'])
        const audience = text(payload['audience_type'])
        const audienceType = audience === 'new' || audience === 'returning' ? audience : undefined
        const utm = Object.fromEntries(
          (['source', 'medium', 'campaign', 'content', 'term'] as const)
            .filter((key) => typeof payload[`utm_${key}`] === 'string')
            .map((key) => [key, payload[`utm_${key}`] as string]),
        )
        const attributes = {
          ...envelope.attributes,
          ...(text(payload['event_type']) ? { eventType: text(payload['event_type']) } : {}),
          ...(nonNegativeInt(payload['event_count']) !== undefined
            ? { eventCount: nonNegativeInt(payload['event_count']) }
            : {}),
          ...(text(payload['landing_page']) ? { landingPage: text(payload['landing_page']) } : {}),
          ...(audienceType ? { audienceType } : {}),
          ...(nonNegativeInt(payload['sessions']) !== undefined
            ? { sessions: nonNegativeInt(payload['sessions']) }
            : {}),
          ...(nonNegativeInt(payload['active_users']) !== undefined
            ? { activeUsers: nonNegativeInt(payload['active_users']) }
            : {}),
          ...(nonNegativeInt(payload['engaged_sessions']) !== undefined
            ? { engagedSessions: nonNegativeInt(payload['engaged_sessions']) }
            : {}),
          ...(nonNegativeInt(payload['views']) !== undefined
            ? { views: nonNegativeInt(payload['views']) }
            : {}),
          ...(nonNegativeInt(payload['add_to_carts']) !== undefined
            ? { addToCarts: nonNegativeInt(payload['add_to_carts']) }
            : {}),
          ...(nonNegativeInt(payload['checkouts']) !== undefined
            ? { checkouts: nonNegativeInt(payload['checkouts']) }
            : {}),
          ...(nonNegativeInt(payload['transactions']) !== undefined
            ? { transactions: nonNegativeInt(payload['transactions']) }
            : {}),
          ...(nonNegativeInt(payload['conversions']) !== undefined
            ? { conversions: nonNegativeInt(payload['conversions']) }
            : {}),
          ...(conversionMinor !== undefined && currency
            ? { conversionValue: { amountMinor: conversionMinor, currency } }
            : {}),
          ...(Object.keys(utm).length ? { utm } : {}),
        }
        return { ...envelope, attributes } as NormalizedEnvelope
      })
    },
  }
}
