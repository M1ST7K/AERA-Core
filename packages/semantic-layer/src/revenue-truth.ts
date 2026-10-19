import type { DataQualityReport } from '@aera/data-quality'
import {
  ATTRIBUTION_COVERAGE_THRESHOLDS,
  normalizeRevenueTruth,
  revenueTruthFactorImpact,
  type RevenueTruth,
  type RevenueTruthFactor,
} from '@aera/domain'
import { STALE_AFTER_SECONDS, type Analysis } from '@aera/metrics'

const FACTOR_WEIGHTS = {
  verified_revenue: 40,
  freshness: 20,
  data_quality: 25,
  attribution_coverage: 15,
} as const

const STATUS_SCORE = {
  OK: 100,
  WARNING: 55,
} as const

function factor(
  key: keyof typeof FACTOR_WEIGHTS,
  status: RevenueTruthFactor['status'],
  explanation?: string,
): RevenueTruthFactor {
  return {
    key,
    status,
    label: key,
    impact: revenueTruthFactorImpact(status),
    ...(explanation ? { explanation } : {}),
  }
}

function verifiedRevenueFactor(analysis: Analysis): RevenueTruthFactor {
  const metric = analysis.metrics.verified_paid_revenue
  if (metric.value === null || metric.availability === 'unavailable') {
    return factor(
      'verified_revenue',
      'UNAVAILABLE',
      metric.unavailableReason ?? 'VERIFIED_REVENUE_UNAVAILABLE',
    )
  }
  if (metric.availability === 'degraded' || metric.trust === 'DEGRADED') {
    return factor('verified_revenue', 'WARNING', 'VERIFIED_REVENUE_DEGRADED')
  }
  return factor('verified_revenue', 'OK')
}

function freshnessFactor(analysis: Analysis): RevenueTruthFactor {
  const freshness = analysis.metrics.verified_paid_revenue.dataFreshnessSeconds
  if (freshness === null) return factor('freshness', 'UNAVAILABLE', 'FRESHNESS_UNAVAILABLE')
  if (freshness > STALE_AFTER_SECONDS)
    return factor('freshness', 'WARNING', 'VERIFIED_REVENUE_STALE')
  return factor('freshness', 'OK')
}

function dataQualityFactor(report: DataQualityReport): RevenueTruthFactor {
  const severe = report.bySeverity.critical + report.bySeverity.high
  if (severe > 0) return factor('data_quality', 'WARNING', `HIGH_OR_CRITICAL_ISSUES:${severe}`)
  return factor('data_quality', 'OK')
}

function attributionFactor(analysis: Analysis): RevenueTruthFactor {
  const metric = analysis.metrics.revenue_attribution_coverage
  if (metric.value === null || metric.availability === 'unavailable')
    return factor('attribution_coverage', 'UNAVAILABLE', 'ATTRIBUTION_COVERAGE_UNAVAILABLE')
  if (metric.value < ATTRIBUTION_COVERAGE_THRESHOLDS.normal)
    return factor('attribution_coverage', 'WARNING', 'ATTRIBUTION_COVERAGE_LOW')
  return factor('attribution_coverage', 'OK')
}

/**
 * Deterministic Revenue Truth projection over existing canonical metric/DQ authorities.
 * Unknown factors are excluded from scoring rather than coerced to zero. If verified revenue
 * itself is unavailable, the overall score is null because there is no revenue truth to score.
 */
export function calculateRevenueTruth(input: {
  analysis: Analysis
  dataQuality: DataQualityReport
}): RevenueTruth {
  const factors = [
    verifiedRevenueFactor(input.analysis),
    freshnessFactor(input.analysis),
    dataQualityFactor(input.dataQuality),
    attributionFactor(input.analysis),
  ]

  const verifiedRevenue = factors.find((item) => item.key === 'verified_revenue')
  if (!verifiedRevenue || verifiedRevenue.status === 'UNAVAILABLE') {
    return normalizeRevenueTruth({ score: null, factors })
  }

  let weighted = 0
  let weight = 0
  for (const item of factors) {
    if (item.status === 'UNAVAILABLE') continue
    const itemWeight = FACTOR_WEIGHTS[item.key as keyof typeof FACTOR_WEIGHTS]
    weighted += itemWeight * STATUS_SCORE[item.status]
    weight += itemWeight
  }

  return normalizeRevenueTruth({
    score: weight === 0 ? null : weighted / weight,
    factors,
  })
}
