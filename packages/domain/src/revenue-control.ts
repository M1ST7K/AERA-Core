import type { TrustClass } from './metrics'

export const FIRST_REVENUE_BRIEF_STATES = ['NOT_READY', 'SYNCING', 'READY', 'VIEWED'] as const
export type FirstRevenueBriefState = (typeof FIRST_REVENUE_BRIEF_STATES)[number]

export type FirstRevenueBriefLifecycle = {
  state: FirstRevenueBriefState
  eligibleAt: string | null
  generatedAt: string | null
  firstViewedAt: string | null
}

export const REVENUE_TRUTH_FACTOR_STATUSES = ['OK', 'WARNING', 'UNAVAILABLE'] as const
export type RevenueTruthFactorStatus = (typeof REVENUE_TRUTH_FACTOR_STATUSES)[number]

export type RevenueTruthFactor = {
  key: string
  status: RevenueTruthFactorStatus
  label: string
  explanation?: string
}

export type RevenueTruth = {
  score: number | null
  factors: RevenueTruthFactor[]
}

export type InsightEvidenceProjection = {
  metric: string
  current: number | null
  comparison: number | null
  delta: number | null
  period: { from: string; to: string }
  comparisonPeriod: { from: string; to: string }
  source: string[]
  trust: TrustClass
  freshnessSeconds: number | null
  coverage: number | null
  calculationVersion: number
  dataQualityIssues: string[]
  limitations: string[]
}

export type FreeAiAllowance = {
  limit: number
  used: number
  remaining: number
}

export const REVENUE_CONTROL_CHECKOUT_PROVIDERS = [
  'TBANK',
  'CLOUDPAYMENTS',
  'YOOKASSA',
  'NONE',
] as const
export type RevenueControlCheckoutProvider = (typeof REVENUE_CONTROL_CHECKOUT_PROVIDERS)[number]

/**
 * Single checkout authority consumed by projections. `ready` is intentionally inseparable from
 * provider selection so clients cannot reconstruct readiness from legacy billing flags.
 */
export type RevenueControlCheckout = {
  ready: boolean
  provider: RevenueControlCheckoutProvider
}

export function normalizeRevenueTruth(input: RevenueTruth): RevenueTruth {
  const factors = input.factors.map((factor) => ({ ...factor }))
  if (factors.length === 0) return { score: null, factors }
  if (input.score === null) return { score: null, factors }
  return { score: Math.max(0, Math.min(100, Math.round(input.score))), factors }
}

export function freeAiAllowance(limit: number, used: number): FreeAiAllowance {
  const safeLimit = Math.max(0, Math.floor(limit))
  const safeUsed = Math.max(0, Math.floor(used))
  return {
    limit: safeLimit,
    used: safeUsed,
    remaining: Math.max(0, safeLimit - safeUsed),
  }
}

export function revenueControlCheckout(input: {
  provider: RevenueControlCheckoutProvider
  providerReady: boolean
}): RevenueControlCheckout {
  const supported = input.provider === 'TBANK' || input.provider === 'CLOUDPAYMENTS'
  return {
    provider: input.provider,
    ready: supported && input.providerReady,
  }
}
