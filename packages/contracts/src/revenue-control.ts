export const REVENUE_CONTROL_CHECKOUT_PROVIDERS = [
  'TBANK',
  'CLOUDPAYMENTS',
  'YOOKASSA',
  'NONE',
] as const

export type RevenueControlCheckoutProvider = (typeof REVENUE_CONTROL_CHECKOUT_PROVIDERS)[number]

export type RevenueControlCheckoutDto = {
  ready: boolean
  provider: RevenueControlCheckoutProvider
}

export type RevenueControlCheckoutSessionDto = {
  checkoutId: string
  provider: 'TBANK' | 'CLOUDPAYMENTS'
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
  title: string
  claimClass: RevenueControlClaimClass
  trust: RevenueControlEvidenceDto['trust']
  freshness: string | null
  action: string | null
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
    nextAction: string | null
  }
  freeAiAllowance: { limit: number; used: number; remaining: number } | null
  checkout: RevenueControlCheckoutDto | null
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
  feedback: InsightFeedbackValue
  recordedAt: string
}

export type RevenueControlActivationDto = {
  /** First valid business sync with canonical data. Not a mere connection_created event. */
  sourceConnected: boolean
  firstValidSync: boolean
  firstRevenueBriefViewed: boolean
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
  const supported = input.provider === 'TBANK' || input.provider === 'CLOUDPAYMENTS'
  return {
    provider: input.provider,
    ready: supported && input.providerReady,
  }
}
