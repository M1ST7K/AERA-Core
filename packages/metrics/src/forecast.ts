import type { OutcomeState } from '@aera/domain'
import type { ResolvedOutcome } from './resolve'

/** Stage probability for weighted pipeline. Not a live close-date model. */
export const PIPELINE_STAGE_WEIGHTS: Readonly<Partial<Record<OutcomeState, number>>> = {
  created: 0.2,
  qualified: 0.5,
  committed: 0.8,
}

export const STALE_OPEN_DEAL_MS = 14 * 86_400_000

export type WeightedPipeline = {
  weightedMinor: number | null
  dealCount: number
  missingValueCount: number
  staleOpenCount: number
}

/**
 * Weighted open pipeline in base-currency minor units. Outcomes with unknown expected value are
 * counted but not treated as 0; if every open deal is unknown the total is null.
 */
export function weightedPipeline(
  outcomes: readonly ResolvedOutcome[],
  now: Date,
): WeightedPipeline {
  const open = outcomes.filter((outcome) => outcome.state in PIPELINE_STAGE_WEIGHTS)
  let known = 0
  let missingValueCount = 0
  let staleOpenCount = 0
  for (const outcome of open) {
    const age = now.getTime() - Date.parse(outcome.cluster.occurredAt)
    if (Number.isFinite(age) && age > STALE_OPEN_DEAL_MS && outcome.payments.length === 0)
      staleOpenCount += 1
    if (outcome.expectedValueBase === null) {
      missingValueCount += 1
      continue
    }
    const weight = PIPELINE_STAGE_WEIGHTS[outcome.state] ?? 0
    known += Math.round(outcome.expectedValueBase * weight)
  }
  return {
    weightedMinor: open.length > 0 && open.length === missingValueCount ? null : known,
    dealCount: open.length,
    missingValueCount,
    staleOpenCount,
  }
}

/**
 * Projected month = verified paid + weighted pipeline. Missing paid or missing pipeline is not
 * replaced with 0: the projection is null unless at least one side is known and the other is
 * genuinely absent (no outcome source) rather than unknown.
 */
export function projectedMonth(input: {
  paidMinor: number | null
  paidAvailable: boolean
  pipeline: WeightedPipeline
  hasOutcomeSource: boolean
}): number | null {
  const pipelineKnown = !input.hasOutcomeSource
    ? 0
    : input.pipeline.weightedMinor === null
      ? null
      : input.pipeline.weightedMinor
  if (!input.paidAvailable && pipelineKnown === null) return null
  if (!input.paidAvailable) return pipelineKnown
  if (pipelineKnown === null) return null
  return (input.paidMinor ?? 0) + pipelineKnown
}

export function forecastConfidence(input: {
  paidAvailable: boolean
  pipeline: WeightedPipeline
  coverage: number | null
  freshnessSeconds: number | null
  unmatchedPayments: number
}): number | null {
  if (!input.paidAvailable && input.pipeline.weightedMinor === null) return null
  let score = 0.75
  if (input.pipeline.missingValueCount > 0) score -= 0.15
  if (input.unmatchedPayments > 0) score -= 0.15
  if (input.coverage !== null && input.coverage < 0.8) score -= 0.1
  if (input.freshnessSeconds !== null && input.freshnessSeconds > 3600) score -= 0.1
  return Math.max(0.1, Math.min(1, score))
}

export const FORECAST_CATEGORY_OF_STATE: Readonly<
  Partial<Record<OutcomeState, 'commit' | 'best_case' | 'pipeline'>>
> = {
  committed: 'commit',
  qualified: 'best_case',
  created: 'pipeline',
}

export type ForecastOpenCategory = {
  key: 'commit' | 'best_case' | 'pipeline'
  count: number
  /** Unweighted expected value of deals with a known value; null when none is known. */
  amountMinor: number | null
  weightedMinor: number | null
  missingValueCount: number
}

/**
 * Open deals split into forecast categories by stage. Values are summed only where known;
 * a category whose every deal lacks a value is null, never 0.
 */
export function forecastOpenCategories(
  outcomes: readonly ResolvedOutcome[],
): ForecastOpenCategory[] {
  const keys = ['commit', 'best_case', 'pipeline'] as const
  return keys.map((key) => {
    const deals = outcomes.filter((outcome) => FORECAST_CATEGORY_OF_STATE[outcome.state] === key)
    let amount = 0
    let weighted = 0
    let missingValueCount = 0
    for (const deal of deals) {
      if (deal.expectedValueBase === null) {
        missingValueCount += 1
        continue
      }
      amount += deal.expectedValueBase
      weighted += Math.round(deal.expectedValueBase * (PIPELINE_STAGE_WEIGHTS[deal.state] ?? 0))
    }
    const known = deals.length - missingValueCount
    return {
      key,
      count: deals.length,
      amountMinor: known > 0 ? amount : deals.length === 0 ? 0 : null,
      weightedMinor: known > 0 ? weighted : deals.length === 0 ? 0 : null,
      missingValueCount,
    }
  })
}
