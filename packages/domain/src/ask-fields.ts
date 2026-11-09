import { CANONICAL_TYPES, type CanonicalType } from './entities'

/**
 * Field-level, purpose-limited READ catalog for stored canonical observations.
 * This is NOT the provider's native schema and NOT an AI-disclosure grant.
 * Tokens, customer identifiers, message bodies and provider raw documents are
 * intentionally outside this catalog pending legal/provider-specific review.
 */
export const ASK_CANONICAL_FIELD_TYPES = {
  displayLabel: CANONICAL_TYPES,
  nativeStatus: CANONICAL_TYPES,
  amount: ['payment'],
  direction: ['payment'],
  confirmed: ['payment'],
  expectedValue: ['opportunity', 'booking', 'order'],
  funnelStage: ['opportunity', 'booking', 'order'],
  campaignName: ['marketing_performance'],
  campaignId: ['marketing_performance'],
  adAccountId: ['marketing_performance'],
  adGroupId: ['marketing_performance'],
  adId: ['marketing_performance'],
  impressions: ['marketing_performance'],
  clicks: ['marketing_performance'],
  conversions: ['marketing_performance'],
  conversionValue: ['marketing_performance'],
  spend: ['marketing_performance'],
  sessions: ['marketing_performance', 'web_session'],
  activeUsers: ['marketing_performance', 'web_session'],
  engagedSessions: ['web_session'],
  views: ['web_session'],
  addToCarts: ['web_session'],
  checkouts: ['web_session'],
  transactions: ['web_session'],
  eventType: ['web_session'],
  eventCount: ['web_session', 'communication'],
  messageDirection: ['communication'],
  channel: ['communication'],
  closedWithoutReply: ['communication'],
} as const satisfies Record<string, readonly CanonicalType[]>

export type AskCanonicalField = keyof typeof ASK_CANONICAL_FIELD_TYPES
export const ASK_FIELD_PURPOSE = 'first_party_answer' as const
export const ASK_FIELD_GRANT_MAX_DAYS = 30
export const ASK_FIELD_GRANT_MAX_FIELDS = 32

export function isAskCanonicalField(value: unknown): value is AskCanonicalField {
  return typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(ASK_CANONICAL_FIELD_TYPES, value)
}

export function isAskCanonicalFieldScope(
  canonicalType: unknown,
  fields: unknown,
): fields is AskCanonicalField[] {
  return typeof canonicalType === 'string' &&
    (CANONICAL_TYPES as readonly string[]).includes(canonicalType) &&
    Array.isArray(fields) && fields.length > 0 &&
    fields.length <= ASK_FIELD_GRANT_MAX_FIELDS &&
    new Set(fields).size === fields.length &&
    fields.every((field) => isAskCanonicalField(field) &&
      (ASK_CANONICAL_FIELD_TYPES[field] as readonly string[]).includes(canonicalType))
}
