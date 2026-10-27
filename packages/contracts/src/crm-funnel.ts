export type CrmFunnelHistoryOrigin =
  | 'none'
  | 'native_change'
  | 'sync_observation'
  | 'provider_history'
  | 'mixed'

export type CrmFunnelLimitation =
  | 'NO_PIPELINES'
  | 'NO_STAGES'
  | 'OBSERVED_HISTORY_INCOMPLETE'
  | 'PROVIDER_HISTORY_UNAVAILABLE'
  | 'CHANNEL_UNAVAILABLE'
  | 'MIXED_CURRENCY'
  | 'BASELINE_UNAVAILABLE'

export type CrmFunnelPipelineDto = {
  id: string
  name: string
  position: number
  isDefault: boolean
}

export type CrmFunnelStageDto = {
  id: string
  name: string
  position: number
  kind: 'open' | 'won' | 'lost'
  count: number
  /** null when any deal amount in this stage is unknown or currencies cannot be compared. */
  amountMinor: number | null
  amountKnown: number
  /** Direct observed transitions from the previous ordered stage divided by observed exits from it. */
  conversionFromPrevious: number | null
  conversionSample: number
  /** Completed observed intervals only; an open interval is never guessed. */
  averageTimeHours: number | null
  medianTimeHours: number | null
  durationSamples: number
}

export type CrmFunnelChannelDto = {
  /** null means the CRM did not provide a trustworthy acquisition channel. */
  key: string | null
  label: string
  count: number
  amountMinor: number | null
  amountKnown: number
}

export type CrmFunnelSignalDto = {
  type: 'conversion_drop'
  severity: 'warning' | 'critical'
  fromStageId: string
  toStageId: string
  currentRate: number
  baselineRate: number
  /** currentRate - baselineRate; a drop is negative. */
  delta: number
  currentSample: number
  baselineSample: number
}

/** Read-only native CRM funnel. It never replaces the provider-neutral dashboard funnel. */
export type CrmFunnelDto = {
  generatedAt: string
  pipelineId: string | null
  pipelines: CrmFunnelPipelineDto[]
  currency: string | null
  stages: CrmFunnelStageDto[]
  channels: CrmFunnelChannelDto[]
  historyCoverage: number
  historyOrigin: CrmFunnelHistoryOrigin
  limitations: CrmFunnelLimitation[]
  signal: CrmFunnelSignalDto | null
}
