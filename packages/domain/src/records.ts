import type { CanonicalType, Money, OutcomeState, PaymentDirection } from './entities'
import type { IdentityMethod } from './identity'

export type ProviderRef = { providerEntityType: string; providerEntityId: string }

export type RecordRelationRole = 'customer' | 'lead' | 'outcome' | 'product' | 'staff' | 'location'

/**
 * The stored canonical form of one provider record. Each provider record becomes exactly one
 * canonical record per connection; records from several sources that describe the same
 * real-world thing are joined by the identity graph, never by overwriting each other.
 */
export type CanonicalRecord = {
  id: string
  workspaceId: string
  connectionId: string
  canonicalType: CanonicalType
  source: ProviderRef
  state?: OutcomeState
  nativeStatus?: string
  mappingVersion: number | null
  attributes: {
    displayLabel?: string
    expectedValue?: Money
    direction?: PaymentDirection
    amount?: Money
    confirmed?: boolean
    utm?: Partial<Record<'source' | 'medium' | 'campaign' | 'content' | 'term', string>>
    clickIds?: Partial<Record<'gclid' | 'yclid' | 'fbclid', string>>
    landingPage?: string
    referrer?: string
    analyticsClientId?: string
    eventType?: string
    eventCount?: number
    periodStart?: string
    periodEnd?: string
    campaignId?: string
    campaignName?: string
    adAccountId?: string
    adGroupId?: string
    adId?: string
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
    /** Marketing facts: advertising cost (never revenue; ADR-018). */
    spend?: Money
    conversions?: number
    conversionValue?: Money
  }
  relations: Partial<Record<RecordRelationRole, ProviderRef>>
  identifiers: Array<{ method: IdentityMethod; value: string }>
  crossReferences: Array<{ field: string; value: string }>
  presentFields: string[]
  /** Business time the record first appeared. */
  occurredAt: string
  /** Business time of the latest applied provider change (used for out-of-order protection). */
  updatedAt: string
  deleted: boolean
  provenance: { provider: string; connectorVersion: string }
}

/**
 * Workspace rule for joining records across connections (blueprint §104), e.g.
 * "order.external_code in connection B references a deal id in connection A".
 */
export type CrossConnectionLinkRule = {
  id: string
  workspaceId: string
  fromConnectionId: string
  field: string
  toConnectionId: string
  toProviderEntityType: string
  method: 'exact_external_id' | 'verified_form_mapping' | 'manual_resolution'
}
