import type { ConnectorCapabilities } from './capabilities'

export const CANONICAL_TYPES = [
  'customer',
  'lead',
  'opportunity',
  'booking',
  'order',
  'payment',
  'product_or_service',
  /** External-provider task, read only and distinct from AERA-managed work. */
  'external_task',
  'staff_member',
  'location',
  'web_session',
  'marketing_performance',
  /** Email/messages with a client: metadata only (direction, time, linked deal), never content. */
  'communication',
] as const
export type CanonicalType = (typeof CANONICAL_TYPES)[number]

/** Entities whose lifecycle represents business progression (blueprint §17). */
export const OUTCOME_BEARING_TYPES = ['opportunity', 'booking', 'order'] as const
export type OutcomeBearingType = (typeof OUTCOME_BEARING_TYPES)[number]

export function isOutcomeBearing(type: CanonicalType): type is OutcomeBearingType {
  return (OUTCOME_BEARING_TYPES as readonly string[]).includes(type)
}

/** Which capability must be declared for a connection to emit a canonical type. */
export const CAPABILITY_FOR_TYPE: Record<
  CanonicalType,
  keyof Omit<ConnectorCapabilities, 'writeBack'>
> = {
  customer: 'customers',
  lead: 'leads',
  opportunity: 'opportunities',
  booking: 'bookings',
  order: 'orders',
  payment: 'payments',
  product_or_service: 'products',
  external_task: 'externalTasks',
  staff_member: 'staff',
  location: 'locations',
  web_session: 'webSessions',
  marketing_performance: 'marketingPerformance',
  communication: 'communications',
}

export const OUTCOME_STATES = [
  'created',
  'qualified',
  'committed',
  'completed',
  'cancelled',
  'lost',
  'refunded',
  'unknown',
] as const
export type OutcomeState = (typeof OUTCOME_STATES)[number]

export const OPEN_OUTCOME_STATES: readonly OutcomeState[] = ['created', 'qualified', 'committed']

/** Money is always integer minor units + explicit currency. Never floats, never implicit. */
export type Money = {
  amountMinor: number
  currency: string
}

export type PaymentDirection = 'incoming' | 'refund'

type EntityBase = {
  /** Canonical AERA id, stable across provider records that resolve to the same entity. */
  id: string
  workspaceId: string
  occurredAt: string
  updatedAt: string
  deleted: boolean
}

export type CustomerEntity = EntityBase & {
  type: 'customer'
  /** Pseudonymous display label. Real names only through the permitted-PII boundary. */
  displayLabel: string
  locationId?: string
}

export type LeadEntity = EntityBase & {
  type: 'lead'
  customerId?: string
  aeraLeadId?: string
  state: OutcomeState
  nativeStatus?: string
  locationId?: string
}

export type OutcomeEntity = EntityBase & {
  type: OutcomeBearingType
  customerId?: string
  leadId?: string
  state: OutcomeState
  nativeStatus?: string
  expectedValue?: Money
  productOrServiceId?: string
  staffMemberId?: string
  locationId?: string
}

export type PaymentEntity = EntityBase & {
  type: 'payment'
  direction: PaymentDirection
  amount: Money
  /** Base-currency conversion is explicit and optional; absent means "not convertible". */
  amountBase?: {
    amountMinor: number
    conversionRate: number
    conversionSource: string
    convertedAt: string
  }
  outcomeId?: string
  customerId?: string
  /** A provider-confirmed money movement. Unconfirmed payments are never verified revenue. */
  confirmed: boolean
}

export type WebSessionEntity = EntityBase & {
  type: 'web_session'
  aeraSessionId: string
  landingPage?: string
  referrer?: string
  utm: Partial<Record<'source' | 'medium' | 'campaign' | 'content' | 'term', string>>
  clickIds: Partial<Record<'gclid' | 'yclid' | 'fbclid', string>>
  analyticsClientId?: string
}

/**
 * One marketing reporting row or discrete campaign event. Advertising APIs usually fill the
 * numeric fields; analytics APIs may add acquisition, engagement, audience and funnel aggregates.
 */
export type MarketingPerformanceEntity = EntityBase & {
  type: 'marketing_performance'
  eventType?: string
  eventCount?: number
  periodStart?: string
  periodEnd?: string
  campaignId?: string
  campaignName?: string
  /** Provider ID of the ad account (cabinet) the row belongs to, when the report carries it. */
  adAccountId?: string
  adGroupId?: string
  adId?: string
  landingPage?: string
  audienceType?: 'new' | 'returning'
  impressions?: number
  clicks?: number
  sessions?: number
  activeUsers?: number
  engagedSessions?: number
  views?: number
  addToCarts?: number
  checkouts?: number
  transactions?: number
  spend?: Money
  conversions?: number
  conversionValue?: Money
  /** UTM/acquisition values associated with this reporting row. */
  utm?: Partial<Record<'source' | 'medium' | 'campaign' | 'content' | 'term', string>>
}

export type ReferenceEntity = EntityBase & {
  type: 'product_or_service' | 'staff_member' | 'location'
  displayLabel: string
}

/** Read-only record from another provider. It is NOT an AERA-managed work task
 * or a sales funnel outcome, and native status is not a financial stage. */
export type ExternalTaskEntity = EntityBase & {
  type: 'external_task'
  displayLabel: string
  nativeStatus?: string
}

export type CanonicalEntity =
  | CustomerEntity
  | LeadEntity
  | OutcomeEntity
  | PaymentEntity
  | WebSessionEntity
  | MarketingPerformanceEntity
  | ReferenceEntity
  | ExternalTaskEntity

/** Blueprint §105: one provider record maps to exactly one canonical record per connection. */
export type ExternalEntityReference = {
  workspaceId: string
  connectionId: string
  providerEntityType: string
  providerEntityId: string
  canonicalType: CanonicalType
  canonicalId: string
  tombstoned: boolean
}

export function externalReferenceKey(
  ref: Pick<ExternalEntityReference, 'connectionId' | 'providerEntityType' | 'providerEntityId'>,
): string {
  return `${ref.connectionId}::${ref.providerEntityType}::${ref.providerEntityId}`
}
