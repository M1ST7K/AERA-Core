import type { AiRequestUsage } from '@aera/domain'

export type AskAeraLocale = 'ru' | 'en'

export type AskAeraSourceDto = {
  id: string
  displayName: string
  status: string
}

/** Client-bound keys only. Money in `current`/`comparison` always comes from Core, never the LLM. */
export type AskAeraBoundEvidenceDto = {
  metricKey: string
  current: number | null
  comparison: number | null
  unit: string
}

export type AskAeraBoundContextDto = {
  briefId: string | null
  insightId: string | null
  metricKeys: string[]
  evidence: AskAeraBoundEvidenceDto[]
}

export type AskAeraRequestDto = {
  message: string
  locale?: AskAeraLocale
  briefId?: string
  insightId?: string
  metricKeys?: string[]
  /** Bind keys only. Client-supplied amounts are ignored. */
  evidence?: Array<string | { metricKey: string }>
}

export type AskAeraResponseDto = {
  workspaceId: string
  recognized: boolean
  kind: 'help' | 'sources' | 'changes' | 'metric' | 'insight' | 'brief' | 'open' | 'confirmation_required'
  answer: string
  periodDays: number | null
  sources: AskAeraSourceDto[]
  /** Current metering state after a consumed business question; null when no quota was spent. */
  aiRequests: AiRequestUsage | null
  context: AskAeraBoundContextDto
  /**
   * «Почему упала выручка?» drilldown. Sent with `kind: 'changes'` so clients that do not know the
   * report yet still show `answer`; clients that do render this structure instead.
   */
  investigation?: RevenueInvestigationDto
}

export type RevenueDriverDimension = 'channel' | 'source' | 'owner'

/**
 * One slice of the revenue change. Values are base-currency minor units from Core facts; a
 * driver is a measured contribution, never a proven cause.
 */
export type RevenueDriverDto = {
  dimension: RevenueDriverDimension
  /** Channel key (`unattributed` included), connection id or CRM staff id. */
  key: string
  /** Human label when Core has one (connection name); null otherwise. */
  label: string | null
  currentMinor: number
  comparisonMinor: number
  deltaMinor: number
  /** deltaMinor / total delta; null when the total did not change. */
  shareOfChange: number | null
  rows: number
  comparisonRows: number
  /** Access-checked records endpoint (analytics.read) for exactly this slice and period. */
  drilldownPath: string
}

export type RevenueHypothesisCode =
  | 'VOLUME_DECLINE'
  | 'VOLUME_GROWTH'
  | 'AVERAGE_CHECK_DECLINE'
  | 'AVERAGE_CHECK_GROWTH'
  | 'CHANNEL_DECLINE'
  | 'CHANNEL_GROWTH'
  | 'SOURCE_DECLINE'
  | 'SOURCE_GROWTH'
  | 'OWNER_DECLINE'
  | 'OWNER_GROWTH'

export type RevenueNextActionCode =
  | 'REVIEW_CHANNEL'
  | 'REVIEW_SOURCE_SYNC'
  | 'REVIEW_OWNER'
  | 'REVIEW_AVERAGE_CHECK'
  | 'REVIEW_FUNNEL'
  | 'CONNECT_PAYMENTS'
  | 'CHECK_ATTRIBUTION'

export type RevenueInvestigationLimitation =
  | 'REVENUE_UNAVAILABLE'
  | 'COMPARISON_UNAVAILABLE'
  | 'DEGRADED_REVENUE'
  | 'DECOMPOSITION_UNAVAILABLE'
  | 'UNKNOWN_AMOUNTS'
  | 'LOW_CHANNEL_COVERAGE'
  | 'LOW_OWNER_COVERAGE'
  | 'PIPELINE_DIMENSION_ABSENT'
  | 'GROUPS_TRUNCATED'

export type RevenueInvestigationDto = {
  version: 1
  metricKey: 'verified_paid_revenue'
  /** Always `not_established`: AERA shows where the change sits, not why it happened. */
  causality: 'not_established'
  currency: string
  timeZone: string
  period: { from: string; to: string }
  comparisonPeriod: { from: string; to: string }
  total: {
    currentMinor: number | null
    comparisonMinor: number | null
    deltaMinor: number | null
    trust: string
  }
  direction: 'down' | 'up' | 'flat' | 'unknown'
  /** Revenue = completed deals × average paid check; residual reconciles to the total. */
  decomposition: {
    completed: { current: number | null; comparison: number | null }
    averageCheckMinor: { current: number | null; comparison: number | null }
    volumeEffectMinor: number | null
    checkEffectMinor: number | null
    residualMinor: number | null
  }
  drivers: RevenueDriverDto[]
  /** Share of current revenue with a known slice value; null when there is no revenue. */
  coverage: { channel: number | null; owner: number | null; unknownAmountRows: number }
  hypotheses: Array<{
    code: RevenueHypothesisCode
    claim: 'contribution'
    dimension: RevenueDriverDimension | 'decomposition'
    key: string | null
    deltaMinor: number
  }>
  nextActions: Array<{
    code: RevenueNextActionCode
    dimension: RevenueDriverDimension | null
    key: string | null
  }>
  limitations: RevenueInvestigationLimitation[]
  sources: AskAeraSourceDto[]
}

export type AskAeraHistoryMessageDto = {
  id: string
  role: 'user' | 'assistant'
  text: string
  kind: string | null
  createdAt: string
  /** True for turns of the caller's current login session; only these reach the model. */
  currentSession: boolean
}

export type AskAeraHistoryDto = {
  workspaceId: string
  messages: AskAeraHistoryMessageDto[]
}
