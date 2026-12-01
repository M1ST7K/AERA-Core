export const REVENUE_CONTROL_CHECKOUT_PROVIDERS = [
  'TBANK',
  'CLOUDPAYMENTS',
  'PRODAMUS',
  'YOOKASSA',
  'NONE',
] as const

export type RevenueControlCheckoutProvider = (typeof REVENUE_CONTROL_CHECKOUT_PROVIDERS)[number]

export type RevenueControlCheckoutDto = {
  ready: boolean
  provider: RevenueControlCheckoutProvider
  /** True only when the ready provider runs on a sandbox terminal: no real money moves. */
  testMode?: boolean
  /** Currency a checkout for this workspace is charged in. Clients price plans in it. */
  currency?: 'RUB' | 'USD'
}

export type RevenueControlCheckoutSessionDto = {
  checkoutId: string
  provider: 'TBANK' | 'CLOUDPAYMENTS' | 'PRODAMUS'
  amountMinor: number
  currency: 'RUB' | 'USD'
  confirmationUrl: string
}

export const REVENUE_CONTROL_BRIEF_UI_STATES = [
  'no_source',
  'connecting',
  'initial_sync',
  'checking_data',
  'generating',
  'ready',
  'partial',
  'source_error',
] as const
export type RevenueControlBriefUiState = (typeof REVENUE_CONTROL_BRIEF_UI_STATES)[number]

export const REVENUE_CONTROL_CLAIM_CLASSES = [
  'observation',
  'available_factor',
  'correlation',
  'hypothesis',
  'insufficient_data',
] as const
export type RevenueControlClaimClass = (typeof REVENUE_CONTROL_CLAIM_CLASSES)[number]

export type RevenueControlMoneyFactDto = {
  value: number | null
  currency: string | null
  comparison: number | null
  availability: 'available' | 'degraded' | 'unavailable'
}

export type RevenueControlEvidenceDto = {
  metricKey: string
  unit: 'money' | 'count' | 'ratio' | null
  currency: string | null
  current: number | null
  comparison: number | null
  delta: number | null
  periodFrom: string | null
  periodTo: string | null
  sources: string[]
  trust:
    | 'VERIFIED'
    | 'OBSERVED'
    | 'ATTRIBUTED'
    | 'DERIVED'
    | 'ESTIMATED'
    | 'DEGRADED'
    | 'UNAVAILABLE'
    | null
  freshness: string | null
  coverage: number | null
  calculationVersion: string | null
  dataQualityIssues: string[]
  limitations: string[]
}

export type RevenueControlAttentionItemDto = {
  id: string
  fingerprint: string
  severity: 'critical' | 'warning' | 'info'
  /** Message key; clients render it with `titleParams`, never as visible text. */
  title: string
  titleParams: Record<string, string | number>
  claimClass: RevenueControlClaimClass
  trust: RevenueControlEvidenceDto['trust']
  freshness: string | null
  action: string | null
  advisoryAction: string | null
  writeBack: false
  lifecycle: 'OPEN' | 'ACKNOWLEDGED' | 'RESOLVED' | 'DISMISSED'
  usefulness: 'USEFUL' | 'NOT_USEFUL' | null
  /** Primary evidence item; clients that need the full set must read `evidenceItems`. */
  evidence: RevenueControlEvidenceDto | null
  evidenceItems: RevenueControlEvidenceDto[]
}

export type RevenueControlTruthFactorDto = {
  key: string
  status: 'ok' | 'warning' | 'critical' | 'unknown'
  label: string
  explanation: string | null
  impact: 'positive' | 'negative' | 'neutral' | null
}

export type RevenueControlProjectionDto = {
  workspaceId: string
  currency: string
  /** The window every number below is computed for, and the window it is compared with. */
  period: { from: string; to: string }
  comparisonPeriod: { from: string; to: string }
  /** All open signals, ranked; the client decides how many to show. */
  attention: RevenueControlAttentionItemDto[]
  revenueSnapshot: {
    verifiedPaid: RevenueControlMoneyFactDto | null
    expected: RevenueControlMoneyFactDto | null
    committed: RevenueControlMoneyFactDto | null
    refunded: RevenueControlMoneyFactDto | null
    netVerified: RevenueControlMoneyFactDto | null
    attributedVerified: RevenueControlMoneyFactDto | null
    unattributed: RevenueControlMoneyFactDto | null
  }
  revenueTruth: {
    score: number | null
    factors: RevenueControlTruthFactorDto[]
  }
  dataHealth: {
    freshness: string | null
    coverage: number | null
    criticalIssues: number
    staleSources: string[]
    conflicts: number
  }
  firstBrief: {
    state: 'NOT_READY' | 'SYNCING' | 'READY' | 'VIEWED'
    ui: RevenueControlBriefUiState
    eligibleAt: string | null
    generatedAt: string | null
    firstViewedAt: string | null
    headline: string | null
    headlineParams: Record<string, string | number>
    nextAction: string | null
  }
  freeAiAllowance: { limit: number; used: number; remaining: number } | null
  checkout: RevenueControlCheckoutDto | null
  forecast: {
    plan: RevenueControlMoneyFactDto | null
    forecast: RevenueControlMoneyFactDto | null
    gap: RevenueControlMoneyFactDto | null
    confidence: number | null
    weightedPipeline: RevenueControlMoneyFactDto | null
    actualPaid: RevenueControlMoneyFactDto | null
    evidence: {
      dealCount: number
      missingValues: number
      staleOpen: number
    }
  }
  reconciliation: {
    matched: number
    partial: number
    unmatched: number
    ambiguous: number
    /** Payments a person marked as not from a customer; left out of items and paid revenue. */
    excluded: number
    items: Array<{
      paymentId: string
      outcomeId: string | null
      status: 'matched' | 'partial' | 'unmatched' | 'ambiguous'
      paymentMinor: number | null
      expectedMinor: number | null
      refund: boolean
      /** A person's answer on the payment check; null until someone looked at it. */
      decision: 'confirmed' | 'linked' | null
    }>
  }
  sourcesHealth: Array<{
    connectionId: string
    displayName: string
    state: 'HEALTHY' | 'DELAYED' | 'PARTIAL' | 'BROKEN' | 'AUTH_EXPIRED' | 'RATE_LIMITED'
    lastSuccessAt: string | null
    /** True only when reconnecting fixes it (confirmed invalid credentials or a disconnect). */
    reconnect: boolean
    /** Why a person must act; null while AERA retries by itself. */
    reason:
      | 'credentials_invalid'
      | 'access_denied'
      | 'mapping_required'
      | 'provider_approval'
      | 'disconnected'
      | 'source_error'
      | null
  }>
}

export const INSIGHT_FEEDBACK_VALUES = ['USEFUL', 'NOT_USEFUL'] as const
export type InsightFeedbackValue = (typeof INSIGHT_FEEDBACK_VALUES)[number]

export type InsightFeedbackRequestDto = {
  insightId: string
  feedback: InsightFeedbackValue
}

export type InsightFeedbackResponseDto = {
  accepted: true
  insightId: string
  fingerprint: string
  feedback: InsightFeedbackValue
  recordedAt: string
}

export const INSIGHT_LIFECYCLE_VALUES = ['OPEN', 'ACKNOWLEDGED', 'RESOLVED', 'DISMISSED'] as const
export type InsightLifecycleValue = (typeof INSIGHT_LIFECYCLE_VALUES)[number]

export type InsightLifecycleRequestDto = {
  insightId: string
  state: InsightLifecycleValue
}

export type InsightLifecycleResponseDto = {
  accepted: true
  insightId: string
  fingerprint: string
  state: InsightLifecycleValue
  recordedAt: string
}

export type RevenueControlActivationDto = {
  /** First valid business sync with canonical data. Not a mere connection_created event. */
  sourceConnected: boolean
  firstValidSync: boolean
  firstValidSyncAt: string | null
  firstRevenueBriefViewed: boolean
  firstRevenueBriefViewedAt: string | null
  /** Milliseconds from first valid sync to first brief viewed. Unknown = null, never 0. */
  ttfvMs: number | null
  activated: boolean
}

/**
 * New Revenue Control checkout intentionally fails closed for legacy/historical providers.
 * YooKassa may remain in historical records, but it cannot enable new checkout.
 */
export function revenueControlCheckoutDto(input: {
  provider: RevenueControlCheckoutProvider
  providerReady: boolean
}): RevenueControlCheckoutDto {
  const supported =
    input.provider === 'TBANK' ||
    input.provider === 'CLOUDPAYMENTS' ||
    input.provider === 'PRODAMUS'
  return {
    provider: input.provider,
    ready: supported && input.providerReady,
  }
}

/** One outcome a payment can belong to, as the payment check shows it. */
export type PaymentCheckOutcomeDto = {
  outcomeId: string
  title: string | null
  client: string | null
  expectedMinor: number | null
  /** Already paid on this outcome, without this payment; null when a prior amount is unknown. */
  paidMinor: number | null
}

export type PaymentCheckReason = 'amount_equal' | 'same_client'

/** A payment AERA could not settle on its own and asks a person about. */
export type PaymentCheckItemDto = {
  paymentId: string
  status: 'partial' | 'unmatched' | 'ambiguous'
  amountMinor: number | null
  refund: boolean
  occurredAt: string
  payer: string | null
  label: string | null
  /** The outcome AERA thinks it is: the current link, or the only close candidate. */
  suggestion: PaymentCheckOutcomeDto | null
  reasons: PaymentCheckReason[]
  /** Other outcomes to pick from, closest amount first (at most 20). */
  candidates: PaymentCheckOutcomeDto[]
}

export type PaymentCheckDecisionDto = {
  paymentId: string
  kind: 'confirmed' | 'linked' | 'not_customer'
  outcomeId: string | null
  amountMinor: number | null
  decidedBy: string
  decidedAt: string
}

export type PaymentCheckDto = {
  currency: string
  /** Open questions, oldest payment first. */
  open: PaymentCheckItemDto[]
  openMinor: number | null
  checked: number
  /** Latest answers, newest first (at most 50), so a person can review or undo them. */
  decisions: PaymentCheckDecisionDto[]
}

export type PaymentCheckDecisionRequestDto = {
  kind: 'confirmed' | 'linked' | 'not_customer'
  /** Required for `linked`. */
  outcomeId?: string
}
