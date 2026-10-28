/** Read models beside the sales-operations section API: pipeline forecast and deal scores. */

export type SalesAvailability = 'available' | 'degraded' | 'unavailable'

/** Mirrors the rules-v1 factors in `@aera/metrics`; a key is a stable i18n handle. */
export type DealScoreFactorKeyDto =
  | 'stage_commit'
  | 'stage_best_case'
  | 'stage_pipeline'
  | 'value_known'
  | 'value_missing'
  | 'recent_change'
  | 'stale'
  | 'long_stale'
  | 'partial_payment'
  | 'source_stale'

export type SalesPipelineCategoryDto = {
  key: 'closed' | 'commit' | 'best_case' | 'pipeline'
  count: number
  /** Minor units. For `closed` this is verified paid revenue in the month. */
  amount: number | null
  weighted: number | null
  missingValues: number
}

export type SalesPipelineDto = {
  /** `YYYY-MM-01`. */
  month: string
  period: { from: string; to: string }
  currency: string
  categories: SalesPipelineCategoryDto[]
  /** Verified paid in the month plus stage-weighted open deals. A forecast, not revenue. */
  forecast: number | null
  availability: SalesAvailability
  confidence: number | null
  /** The active team `verified_paid_revenue` goal for exactly this month. */
  goal: { id: string; name: string | null; target: number } | null
  gap: number | null
  /** The latest manual commit of each person for the month, newest first. */
  commits: Array<{
    id: string
    userId: string
    amount: number
    note: string | null
    committedAt: string
  }>
  committedTotal: number | null
  evidence: {
    dealCount: number
    staleOpen: number
    missingValues: number
    freshness: string | null
  }
  limitations: Array<'NO_CLOSE_DATE' | 'NO_OUTCOME_SOURCE' | 'NO_PAYMENT_SOURCE'>
}

export type DealScoreDto = {
  outcomeId: string
  label: string | null
  /** The deal's id in its source system. */
  externalId: string | null
  state: string
  category: 'commit' | 'best_case' | 'pipeline'
  expectedValue: number | null
  currency: string
  connectionId: string | null
  lastChangeAt: string
  ageDays: number
  score: number
  band: 'high' | 'medium' | 'low'
  factors: Array<{ key: DealScoreFactorKeyDto; points: number }>
}

export type DealScoreListDto = {
  model: string
  availability: SalesAvailability
  unavailableReason: 'SOURCE_NOT_CONNECTED' | null
  calculatedAt: string
  total: number
  items: DealScoreDto[]
  nextCursor: string | null
}
