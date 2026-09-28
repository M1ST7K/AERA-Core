import type { BusinessGraphRelation, IdentityMethod } from './identity'
import type { DataQualitySeverity } from './data-quality'
import type { MetricProvenance, MetricUnit, Period, TrustClass } from './metrics'
import type { OperationalSignalKind, OperationalSignalUnit } from './entities'

export const INVESTIGATION_STATUSES = ['open', 'resolved', 'dismissed'] as const
export type InvestigationStatus = (typeof INVESTIGATION_STATUSES)[number]

export const INVESTIGATION_CONFIDENCE = ['low', 'medium', 'high'] as const
export type InvestigationConfidence = (typeof INVESTIGATION_CONFIDENCE)[number]

export type InvestigationEvidence =
  | {
      kind: 'metric'
      metricKey: string
      current: number | null
      comparison: number | null
      unit: MetricUnit | 'text'
      trust: TrustClass
      provenance: MetricProvenance[]
      note?: string
    }
  | {
      kind: 'graph_edge'
      fromRecordId: string
      toRecordId: string
      relationType: BusinessGraphRelation
      sourceConnectionId: string | null
      attributionMethod: IdentityMethod
      confidence: 1
      validFrom: string
    }
  | {
      kind: 'data_quality'
      issueId: string
      code: string
      severity: DataQualitySeverity
      connectionId: string | null
    }
  | {
      kind: 'operational_signal'
      recordId: string
      connectionId: string
      signalKind: OperationalSignalKind
      signalKey: string
      unit: OperationalSignalUnit
      value: number | null
      baselineValue: number | null
      changeRatio: number | null
      service: string | null
      environment: string | null
      deploymentVersion: string | null
      severity: 'info' | 'warning' | 'critical' | null
      occurredAt: string
      endedAt: string | null
    }

export type InvestigationHypothesis = {
  key: string
  interpretation: 'temporal_correlation' | 'statistical_correlation' | 'hypothesis'
  confidence: InvestigationConfidence
  /** Deterministic evidence-strength score. It is not a probability of causation. */
  evidenceScore?: number
  evidenceStrength?: 'weak' | 'moderate' | 'strong'
  /** 1 = strongest candidate in this investigation. */
  rank?: number
  /** Pearson r over aligned daily series when sufficient data exists. */
  correlationCoefficient?: number
  sampleSize?: number
  /** Present for automatically generated adjacent business-metric candidates. */
  candidateMetricKey?: string
  relationship?: 'upstream' | 'downstream'
  relativeMovement?: number
  evidenceIndexes: number[]
}

export type InvestigationEstimatedImpact = {
  metricKey: string
  unit: MetricUnit
  min: number
  max: number
  currency?: string
  method: 'observed_delta' | 'estimated'
}

export type InvestigationRecommendation =
  | 'inspect_funnel'
  | 'inspect_sources'
  | 'inspect_revenue'
  | 'inspect_data_quality'
  | 'inspect_integrations'

export type Investigation = {
  id: string
  workspaceId: string
  trigger: { kind: 'insight'; id: string; type: string }
  titleKey: string
  status: InvestigationStatus
  period: Period
  comparisonPeriod: Period
  primaryMetricKey: string | null
  evidence: InvestigationEvidence[]
  hypotheses: InvestigationHypothesis[]
  confidence: InvestigationConfidence
  estimatedImpact: InvestigationEstimatedImpact | null
  recommendations: InvestigationRecommendation[]
  createdBy: string
  createdAt: string
  updatedAt: string
}
