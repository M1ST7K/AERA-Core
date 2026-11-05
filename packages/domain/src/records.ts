import type { CanonicalType, Money, OutcomeState, PaymentDirection } from './entities'
import type { IdentityMethod } from './identity'

export type ProviderRef = { providerEntityType: string; providerEntityId: string }

export type RecordRelationRole = 'customer' | 'lead' | 'outcome' | 'product' | 'staff' | 'location'

/**
 * Provider funnel evidence attached to the canonical deal/order row. `observedAt` is the moment
 * AERA actually observed this stage unless `stageHistory[].evidence === 'provider'` explicitly
 * says the connector imported native history. IDs, not names, are the stable source identity.
 */
export type FunnelStageEvidence = {
  pipelineId: string
  stageId: string
  observedAt: string
  pipelineName?: string
  stageName?: string
  order?: number
}

export type FunnelStageTransition = FunnelStageEvidence & {
  evidence: 'provider' | 'observed'
}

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
    /** The provider's coarse class of `nativeStatus` (EntityFieldMap.status.classPath). */
    statusClass?: string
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
    /** Communication records: channel and direction. Content is never stored. */
    channel?: 'email'
    messageDirection?: 'incoming' | 'outgoing'
    /** An incoming message the manager closed in the source without writing back. */
    closedWithoutReply?: boolean
    /** Current provider funnel position, only when the connector exposes a stable native stage. */
    funnelStage?: FunnelStageEvidence
    /** Bounded native/observed transitions. Missing entries are unknown history, never implied. */
    stageHistory?: FunnelStageTransition[]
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

/**
 * A person's answer to "whose payment is this?" on the payment check. It overrides automatic
 * matching for that one payment: `linked` ties it to an outcome, `confirmed` accepts the
 * automatic match as reviewed, and `not_customer` (own transfer, loan, refund from a supplier)
 * takes it out of paid revenue and out of the check.
 */
export const PAYMENT_DECISION_KINDS = ['confirmed', 'linked', 'not_customer'] as const
export type PaymentDecisionKind = (typeof PAYMENT_DECISION_KINDS)[number]

export type PaymentDecision = {
  workspaceId: string
  paymentId: string
  kind: PaymentDecisionKind
  /** An outcome-bearing record of the chosen outcome; only for `linked`. */
  outcomeRecordId: string | null
  decidedBy: string
  decidedAt: string
}
