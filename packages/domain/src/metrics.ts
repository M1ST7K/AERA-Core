/** Strict revenue semantics — there is no generic "revenue" (blueprint §21). */
export const REVENUE_TYPES = [
  'EXPECTED_REVENUE',
  'COMMITTED_REVENUE',
  'VERIFIED_PAID_REVENUE',
  'REFUNDED_REVENUE',
  'NET_VERIFIED_REVENUE',
  'ATTRIBUTED_VERIFIED_REVENUE',
] as const
export type RevenueType = (typeof REVENUE_TYPES)[number]

/** Blueprint §32. */
export const TRUST_CLASSES = [
  'VERIFIED',
  'OBSERVED',
  'ATTRIBUTED',
  'DERIVED',
  'ESTIMATED',
  'DEGRADED',
  'UNAVAILABLE',
] as const
export type TrustClass = (typeof TRUST_CLASSES)[number]

export type MetricUnit = 'count' | 'money' | 'ratio'

export type ProvenanceRole = 'authoritative' | 'secondary_validation' | 'contributing'

export type MetricProvenance = {
  connectionId: string
  capability: string
  sourceEntity: string
  role: ProvenanceRole
}

export type MetricAvailability = 'available' | 'degraded' | 'unavailable'

/**
 * A metric value. `value === null` means unknown — it is never coerced to 0 (blueprint §69).
 */
export type MetricResult = {
  key: string
  unit: MetricUnit
  value: number | null
  currency?: string
  revenueType?: RevenueType
  trust: TrustClass
  availability: MetricAvailability
  provenance: MetricProvenance[]
  coverage?: number
  unavailableReason?: MetricUnavailableReason
  calculatedAt: string
  dataFreshnessSeconds: number | null
  calculationVersion: number
}

export type MetricUnavailableReason =
  | 'SOURCE_NOT_CONNECTED'
  | 'CAPABILITY_MISSING'
  | 'AWAITING_FIRST_SYNC'
  | 'INSUFFICIENT_DATA'
  | 'MAPPING_REQUIRED'
  | 'SPEND_SOURCE_NOT_CONNECTED'
  | 'CURRENCY_CONVERSION_REQUIRED'

export type Period = { from: string; to: string }

export function isInPeriod(iso: string, period: Period): boolean {
  return iso >= period.from && iso < period.to
}

/** Blueprint §31 thresholds. */
export const ATTRIBUTION_COVERAGE_THRESHOLDS = { normal: 0.8, warning: 0.5 } as const

export type CoverageLevel = 'normal' | 'warning' | 'insufficient'

export function coverageLevel(coverage: number | null): CoverageLevel {
  if (coverage === null) return 'insufficient'
  if (coverage >= ATTRIBUTION_COVERAGE_THRESHOLDS.normal) return 'normal'
  if (coverage >= ATTRIBUTION_COVERAGE_THRESHOLDS.warning) return 'warning'
  return 'insufficient'
}
