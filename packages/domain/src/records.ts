export type CanonicalType =
  | 'customer'
  | 'lead'
  | 'opportunity'
  | 'booking'
  | 'order'
  | 'payment'
  | 'product_or_service'
  | 'staff_member'
  | 'location'
  | 'web_session'
  | 'marketing_performance'
  | 'marketing_event'

export type OutcomeState =
  | 'created'
  | 'qualified'
  | 'committed'
  | 'completed'
  | 'lost'
  | 'cancelled'

export type Money = {
  amountMinor: number
  currency: string
}

export type ProviderRef = {
  providerEntityType: string
  providerEntityId: string
}

export type IdentityIdentifier = {
  method: 'email' | 'phone' | 'provider_customer_id' | 'tracking_id'
  value: string
  confidence: 'high' | 'medium' | 'low'
}

/**
 * Provider funnel evidence attached to the canonical deal/order row. `observedAt` is the
 * provider's change time where available, not AERA's receive time. Names/order are labels only;
 * pipelineId/stageId are the stable source identity.
 */
export type FunnelStageEvidence = {
  pipelineId: string
  stageId: string
  observedAt: string
  pipelineName?: string
  stageName?: string
  order?: number
}

/**
 * An observed stage change. This history is deliberately honest: unless a connector imports
 * provider-native history, it starts with the first status AERA actually observed and never
 * fabricates earlier entered/exited timestamps.
 */
export type FunnelStageTransition = FunnelStageEvidence & {
  evidence: 'provider' | 'observed'
}

export type CanonicalAttributes = {
  displayLabel?: string
  expectedValue?: Money
  amount?: Money
  confirmed?: boolean
  direction?: 'incoming' | 'refund'
  eventType?: string
  eventCount?: number
  spend?: Money
  impressions?: number
  clicks?: number
  conversions?: number
  conversionValue?: Money
  sessions?: number
  activeUsers?: number
  engagedSessions?: number
  views?: number
  addToCarts?: number
  checkouts?: number
  transactions?: number
  audienceType?: 'new' | 'returning'
  landingPage?: string
  adAccountId?: string
  campaignId?: string
  campaignName?: string
  funnelStage?: FunnelStageEvidence
  stageHistory?: FunnelStageTransition[]
  utm?: {
    source?: string
    medium?: string
    campaign?: string
    content?: string
    term?: string
  }
}

export type CanonicalRecord = {
  id: string
  workspaceId: string
  connectionId: string
  canonicalType: CanonicalType
  source: ProviderRef
  state?: OutcomeState
  nativeStatus?: string
  mappingVersion: number | null
  attributes: CanonicalAttributes
  relations: Partial<Record<'customer' | 'lead' | 'outcome' | 'staff', ProviderRef>>
  identifiers: IdentityIdentifier[]
  crossReferences: { field: string; value: string }[]
  /** Fields actually present in the provider payload; absence must never be read as zero. */
  presentFields: string[]
  occurredAt: string
  updatedAt: string
  deleted: boolean
  provenance: {
    provider: string
    connectorVersion: string
  }
}

export function isOutcomeBearing(type: CanonicalType): boolean {
  return type === 'opportunity' || type === 'booking' || type === 'order'
}

export function isFinancial(type: CanonicalType): boolean {
  return type === 'payment'
}

export function externalReferenceKey(connectionId: string, source: ProviderRef): string {
  return `${connectionId}:${source.providerEntityType}:${source.providerEntityId}`
}

export function recordReferenceKey(record: CanonicalRecord): string {
  return externalReferenceKey(record.connectionId, record.source)
}

export function assertRecordBelongsToWorkspace(record: CanonicalRecord, workspaceId: string): void {
  if (record.workspaceId !== workspaceId) throw new Error('Cross-workspace record rejected')
}
