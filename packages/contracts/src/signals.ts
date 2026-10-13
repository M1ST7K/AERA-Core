import type { ConnectionStatus, MetricUnit, Period, TrustClass } from '@aera/domain'
import type { DataQualityIssueDto, MetricDto } from './index'

export const EVIDENCE_KINDS = [
  'metric',
  'aggregate',
  'connection_health',
  'data_quality',
  'conflict',
] as const
export type EvidenceKindDto = (typeof EVIDENCE_KINDS)[number]

export type EvidenceRefDto = {
  id: string
  kind: EvidenceKindDto
  asOf: string
  version: number
  period: Period
  comparisonPeriod: Period | null
}

export type MetricEvidenceItemDto = {
  kind: 'metric'
  ref: EvidenceRefDto
  metricKey: string
  metric: MetricDto
}

export type AggregateEvidenceItemDto = {
  kind: 'aggregate'
  ref: EvidenceRefDto
  key: string
  scope: { kind: 'workspace' | 'channel'; id: string | null }
  current: number | null
  comparison: number | null
  unit: MetricUnit | 'text'
  trust: TrustClass
  note?: string
}

export type ConnectionHealthEvidenceItemDto = {
  kind: 'connection_health'
  ref: EvidenceRefDto
  connectionId: string
  displayName: string
  status: ConnectionStatus
  lastSyncAt: string | null
  lastWebhookAt: string | null
  freshnessSeconds: number | null
}

export type DataQualityEvidenceItemDto = {
  kind: 'data_quality'
  ref: EvidenceRefDto
  issue: DataQualityIssueDto
}

export type ConflictEvidenceItemDto = {
  kind: 'conflict'
  ref: EvidenceRefDto
  concept: string
  currentCount: number
  comparisonCount: number
}

export type EvidenceItemDto =
  | MetricEvidenceItemDto
  | AggregateEvidenceItemDto
  | ConnectionHealthEvidenceItemDto
  | DataQualityEvidenceItemDto
  | ConflictEvidenceItemDto

export type SignalEvidenceStateDto = 'available' | 'partial' | 'unavailable'

export type SignalDto = {
  id: string
  type: string
  severity: 'critical' | 'warning' | 'info'
  trust: TrustClass
  titleKey: string
  params: Record<string, string | number>
  magnitude: number | null
  period: Period
  comparisonPeriod: Period | null
  affected: Array<{ kind: 'connection' | 'channel' | 'metric'; id: string }>
  evidenceRefs: EvidenceRefDto[]
  evidenceState: SignalEvidenceStateDto
  nextView: 'funnel' | 'sources' | 'revenue' | 'data-quality' | 'integrations' | null
  ruleVersion: number
  generatedAt: string
}

/** Self-contained, authorization-scoped Signal snapshot. Evidence refs resolve inside this bundle. */
export type SignalsDto = {
  period: Period
  comparison: Period
  generatedAt: string
  signals: SignalDto[]
  evidence: EvidenceItemDto[]
}
