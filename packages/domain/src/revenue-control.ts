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

export const REVENUE_TRUTH_FACTOR_IMPACTS = ['positive', 'negative', 'neutral'] as const
export type RevenueTruthFactorImpact = (typeof REVENUE_TRUTH_FACTOR_IMPACTS)[number]

export type RevenueTruthFactor = {
  key: string
  status: RevenueTruthFactorStatus
  label: string
  explanation?: string
  impact?: RevenueTruthFactorImpact
}

export type RevenueTruth = {
  score: number | null
  factors: RevenueTruthFactor[]
}

export type InsightEvidenceProjection = {
  metric: string
  /** The rule's own unit; needed for evidence keys outside the metric registry (reconciliation.*). */
  unit: 'money' | 'count' | 'ratio' | null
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

/**
 * Provider-agnostic checkout authority. Provider-specific identifiers belong to payment connector
 * packages and are projected to public DTOs by the API composition layer.
 */
export type RevenueControlCheckoutAuthority = {
  ready: boolean
  providerCode: string | null
}

export function revenueTruthFactorImpact(
  status: RevenueTruthFactorStatus,
): RevenueTruthFactorImpact {
  if (status === 'OK') return 'positive'
  if (status === 'WARNING') return 'negative'
  return 'neutral'
}

export function normalizeRevenueTruth(input: RevenueTruth): RevenueTruth {
  const factors = input.factors.map((factor) => ({
    ...factor,
    impact: factor.impact ?? revenueTruthFactorImpact(factor.status),
  }))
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

export function revenueControlCheckoutAuthority(input: {
  providerCode: string | null
  providerSupported: boolean
  providerReady: boolean
}): RevenueControlCheckoutAuthority {
  return {
    providerCode: input.providerCode,
    ready: input.providerCode !== null && input.providerSupported && input.providerReady,
  }
}
