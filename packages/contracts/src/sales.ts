import type { SalesGoalMetric, SalesGoalPace, SalesGoalScope, SalesPeriodKind } from '@aera/domain'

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

export type SalesAvailability = 'available' | 'degraded' | 'unavailable'

export type SalesGoalProgressDto = {
  /** Minor units for money goals, a count for `completed_outcomes`; null when not computable. */
  actual: number | null
  attainment: number | null
  expectedByNow: number
  pace: SalesGoalPace | null
  availability: SalesAvailability
  unavailableReason: 'OWNER_NOT_MAPPED' | 'SOURCE_NOT_CONNECTED' | 'INSUFFICIENT_DATA' | null
  /** ISO-8601 duration since the newest data behind `actual`, or null. */
  freshness: string | null
}

export type SalesGoalDto = {
  id: string
  metric: SalesGoalMetric
  scope: SalesGoalScope
  ownerUserId: string | null
  periodKind: SalesPeriodKind
  periodStart: string
  period: { from: string; to: string }
  target: number
  currency: string | null
  createdBy: string
  createdAt: string
  updatedAt: string
  progress: SalesGoalProgressDto
}

export type SalesGoalListDto = {
  /** Month the list was asked for, `YYYY-MM-01`. */
  month: string
  canManage: boolean
  items: SalesGoalDto[]
}

export type SalesGoalCreateRequestDto = {
  metric: SalesGoalMetric
  scope: SalesGoalScope
  ownerUserId?: string | null
  periodKind: SalesPeriodKind
  periodStart: string
  target: number
}

export type SalesGoalUpdateRequestDto = { target: number }

export type ForecastCategoryDto = {
  key: 'closed' | 'commit' | 'best_case' | 'pipeline'
  count: number
  /** Unweighted; for `closed` this is verified paid revenue in the month. */
  amount: number | null
  weighted: number | null
  missingValues: number
}

export type ForecastSubmissionDto = {
  id: string
  userId: string
  amount: number
  currency: string
  note: string | null
  submittedAt: string
}

export type SalesForecastDto = {
  month: string
  period: { from: string; to: string }
  currency: string
  categories: ForecastCategoryDto[]
  /** Verified paid in the month plus stage-weighted open pipeline. Not revenue. */
  forecast: number | null
  availability: SalesAvailability
  goal: { id: string; target: number } | null
  gap: number | null
  confidence: number | null
  /** The latest call of every person, newest first, and their sum. */
  submissions: ForecastSubmissionDto[]
  submittedTotal: number | null
  evidence: {
    dealCount: number
    staleOpen: number
    missingValues: number
    freshness: string | null
  }
  limitations: Array<'NO_CLOSE_DATE' | 'NO_OUTCOME_SOURCE' | 'NO_PAYMENT_SOURCE'>
}

export type ForecastSubmissionRequestDto = {
  month: string
  amount: number
  note?: string | null
}

export type DealScoreDto = {
  outcomeId: string
  label: string | null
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
