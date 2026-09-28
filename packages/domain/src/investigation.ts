import type { BusinessGraphRelation, IdentityMethod } from './identity'
import type { DataQualitySeverity } from './data-quality'
import type { MetricProvenance, MetricUnit, Period, TrustClass } from './metrics'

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

export type InvestigationHypothesis = {
  key: string
  interpretation: 'temporal_correlation' | 'statistical_correlation' | 'hypothesis'
  confidence: InvestigationConfidence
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
