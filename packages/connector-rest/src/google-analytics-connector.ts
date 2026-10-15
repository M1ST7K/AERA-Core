import type { NormalizedEnvelope } from '@aera/connector-sdk'
import {
  createRestConnector as createBaseRestConnector,
  type RestConnectorOptions,
} from './connector'

const numberValue = (payload: Record<string, unknown>, key: string): number | undefined =>
  typeof payload[key] === 'number' && Number.isSafeInteger(payload[key]) && payload[key] >= 0
    ? (payload[key] as number)
    : undefined

const stringValue = (payload: Record<string, unknown>, key: string): string | undefined =>
  typeof payload[key] === 'string' && payload[key] ? (payload[key] as string) : undefined

function enrichGoogleAnalytics(
  envelope: NormalizedEnvelope,
  payload: Record<string, unknown>,
): NormalizedEnvelope {
  if (envelope.canonicalType !== 'marketing_performance') return envelope

  const currency = stringValue(payload, 'currency')
  const conversionValueMinor = numberValue(payload, 'conversion_value_minor')
  const eventType = stringValue(payload, 'event_type')
  const landingPage = stringValue(payload, 'landing_page')
  const audience = stringValue(payload, 'audience_type')
  const audienceType = audience === 'new' || audience === 'returning' ? audience : undefined
  const utm = Object.fromEntries(
    (['source', 'medium', 'campaign', 'content', 'term'] as const)
      .filter((key) => typeof payload[`utm_${key}`] === 'string')
      .map((key) => [key, payload[`utm_${key}`] as string]),
  )

  return {
    ...envelope,
    attributes: {
      ...envelope.attributes,
      ...(eventType ? { eventType } : {}),
      ...(landingPage ? { landingPage } : {}),
      ...(audienceType ? { audienceType } : {}),
      ...(numberValue(payload, 'event_count') !== undefined
        ? { eventCount: numberValue(payload, 'event_count') }
        : {}),
      ...(numberValue(payload, 'sessions') !== undefined
        ? { sessions: numberValue(payload, 'sessions') }
        : {}),
      ...(numberValue(payload, 'active_users') !== undefined
        ? { activeUsers: numberValue(payload, 'active_users') }
        : {}),
      ...(numberValue(payload, 'engaged_sessions') !== undefined
        ? { engagedSessions: numberValue(payload, 'engaged_sessions') }
        : {}),
      ...(numberValue(payload, 'views') !== undefined
        ? { views: numberValue(payload, 'views') }
        : {}),
      ...(numberValue(payload, 'add_to_carts') !== undefined
        ? { addToCarts: numberValue(payload, 'add_to_carts') }
        : {}),
      ...(numberValue(payload, 'checkouts') !== undefined
        ? { checkouts: numberValue(payload, 'checkouts') }
        : {}),
      ...(numberValue(payload, 'transactions') !== undefined
        ? { transactions: numberValue(payload, 'transactions') }
        : {}),
      ...(numberValue(payload, 'conversions') !== undefined
        ? { conversions: numberValue(payload, 'conversions') }
        : {}),
      ...(conversionValueMinor !== undefined && currency
        ? { conversionValue: { amountMinor: conversionValueMinor, currency } }
        : {}),
      ...(Object.keys(utm).length ? { utm } : {}),
    },
  }
}

/**
 * The ordinary REST connector remains provider-neutral. Only the trusted GA4 catalog template
 * gets the analytics enrichment required for acquisition, audience and funnel reporting.
 */
export function createRestConnector(options: RestConnectorOptions) {
  const connector = createBaseRestConnector(options)
  if (options.config.template !== 'google-analytics') return connector

  return {
    ...connector,
    async normalize(input: Parameters<typeof connector.normalize>[0]) {
      const normalized = await connector.normalize(input)
      return normalized.map((envelope) => enrichGoogleAnalytics(envelope, input.payload))
    },
  }
}
