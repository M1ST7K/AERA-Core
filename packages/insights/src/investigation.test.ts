import type { BusinessGraphEdge, CanonicalRecord, MetricResult } from '@aera/domain'
import { METRIC_KEYS, type Analysis, type MetricKey } from '@aera/metrics'
import { describe, expect, it } from 'vitest'
import { buildInvestigation, type Insight } from './index'

const AT = '2026-09-28T06:00:00.000Z'
const period = { from: '2026-09-27T00:00:00.000Z', to: '2026-09-28T00:00:00.000Z' }
const comparison = { from: '2026-09-26T00:00:00.000Z', to: '2026-09-27T00:00:00.000Z' }

const metric = (key: MetricKey): MetricResult => ({
  key,
  unit: key.includes('revenue')
    ? 'money'
    : key.includes('rate') || key.includes('coverage')
      ? 'ratio'
      : 'count',
  value: 0,
  trust: 'VERIFIED',
  availability: 'available',
  provenance: [],
  calculatedAt: AT,
  dataFreshnessSeconds: 60,
  calculationVersion: 1,
})

const current = (): Analysis => {
  const metrics = Object.fromEntries(METRIC_KEYS.map((key) => [key, metric(key)])) as Record<
    MetricKey,
    MetricResult
  >
  metrics.verified_paid_revenue = {
    ...metrics.verified_paid_revenue,
    value: 800,
    currency: 'RUB',
    revenueType: 'VERIFIED_PAID_REVENUE',
    provenance: [
      {
        connectionId: 'conn_payments',
        capability: 'verifiedRevenue',
        sourceEntity: 'payment',
        role: 'authoritative',
      },
    ],
  }
  return {
    period,
    metrics,
    funnel: [],
    sources: [],
    sourceDaily: [],
    revenue: { daily: [], byConnection: [], byProduct: [] },
    resolution: {
      outcomes: [],
      payments: [],
      refunds: [],
      currencyMismatches: [],
      conflicts: [],
    },
    unmappedOutcomeShare: 0,
    unmatchedPaymentCount: 0,
  }
}

const record = (
  id: string,
  connectionId: string,
  canonicalType: CanonicalRecord['canonicalType'],
): CanonicalRecord => ({
  id,
  workspaceId: 'ws',
  connectionId,
  canonicalType,
  source: { providerEntityType: canonicalType, providerEntityId: id },
  mappingVersion: 1,
  attributes: {},
  relations: {},
  identifiers: [],
  crossReferences: [],
  presentFields: [],
  occurredAt: period.from,
  updatedAt: period.from,
  deleted: false,
  provenance: { provider: 'test', connectorVersion: '1' },
})

describe('investigation builder', () => {
  it('keeps evidence inspectable and never invents a causal hypothesis', () => {
    const insight: Insight = {
      id: 'REVENUE_DROP:2026-09-27',
      type: 'REVENUE_DROP',
      severity: 'warning',
      trust: 'VERIFIED',
      titleKey: 'insight.revenueDrop',
      params: { percent: 20 },
      magnitude: -0.2,
      evidence: [
        {
          metricKey: 'verified_paid_revenue',
          current: 800,
          comparison: 1000,
          unit: 'money',
        },
      ],
      period,
      comparisonPeriod: comparison,
      affected: [{ kind: 'metric', id: 'verified_paid_revenue' }],
      nextView: 'revenue',
      calculationVersion: 1,
    }
    const records = [
      record('order-1', 'conn_orders', 'order'),
      record('payment-1', 'conn_payments', 'payment'),
    ]
    const graphEdges: BusinessGraphEdge[] = [
      {
        workspaceId: 'ws',
        fromRecordId: 'order-1',
        toRecordId: 'payment-1',
        relationType: 'outcome_settled_by_payment',
        sourceConnectionId: 'conn_payments',
        attributionMethod: 'provider_relationship',
        confidence: 1,
        validFrom: period.from,
        validTo: null,
        calculatedAt: AT,
      },
    ]

    const investigation = buildInvestigation({
      id: 'inv-1',
      workspaceId: 'ws',
      insight,
      current: current(),
      records,
      graphEdges,
      createdBy: 'user-1',
      now: new Date(AT),
    })

    expect(investigation.primaryMetricKey).toBe('verified_paid_revenue')
    expect(investigation.confidence).toBe('high')
    expect(investigation.estimatedImpact).toEqual({
      metricKey: 'verified_paid_revenue',
      unit: 'money',
      min: -200,
      max: -200,
      currency: 'RUB',
      method: 'observed_delta',
    })
    expect(investigation.evidence).toContainEqual(
      expect.objectContaining({
        kind: 'graph_edge',
        relationType: 'outcome_settled_by_payment',
        fromRecordId: 'order-1',
        toRecordId: 'payment-1',
      }),
    )
    expect(investigation.hypotheses).toEqual([])
    expect(investigation.recommendations).toEqual(['inspect_revenue'])
  })

  it('adds material adjacent business movements as ranked inspectable candidates', () => {
    const currentAnalysis = current()
    currentAnalysis.metrics.completed_outcomes = {
      ...currentAnalysis.metrics.completed_outcomes,
      value: 8,
    }
    currentAnalysis.metrics.avg_verified_revenue_per_completed = {
      ...currentAnalysis.metrics.avg_verified_revenue_per_completed,
      value: 100,
    }
    const comparisonAnalysis = current()
    comparisonAnalysis.metrics.verified_paid_revenue = {
      ...comparisonAnalysis.metrics.verified_paid_revenue,
      value: 1_000,
    }
    comparisonAnalysis.metrics.completed_outcomes = {
      ...comparisonAnalysis.metrics.completed_outcomes,
      value: 10,
    }
    comparisonAnalysis.metrics.avg_verified_revenue_per_completed = {
      ...comparisonAnalysis.metrics.avg_verified_revenue_per_completed,
      value: 100,
    }
    const insight: Insight = {
      id: 'REVENUE_DROP:2026-09-27',
      type: 'REVENUE_DROP',
      severity: 'warning',
      trust: 'VERIFIED',
      titleKey: 'insight.revenueDrop',
      params: { percent: 20 },
      magnitude: -0.2,
      evidence: [
        {
          metricKey: 'verified_paid_revenue',
          current: 800,
          comparison: 1_000,
          unit: 'money',
        },
      ],
      period,
      comparisonPeriod: comparison,
      affected: [{ kind: 'metric', id: 'verified_paid_revenue' }],
      nextView: 'revenue',
      calculationVersion: 1,
    }

    const investigation = buildInvestigation({
      id: 'inv-business-candidates',
      workspaceId: 'ws',
      insight,
      current: currentAnalysis,
      comparison: comparisonAnalysis,
      records: [],
      graphEdges: [],
      createdBy: 'user-1',
      now: new Date(AT),
    })

    expect(investigation.evidence).toContainEqual(
      expect.objectContaining({
        kind: 'metric',
        metricKey: 'completed_outcomes',
        current: 8,
        comparison: 10,
        note: 'upstream_of:verified_paid_revenue',
      }),
    )
    expect(investigation.hypotheses).toEqual([
      {
        key: 'business_metric_movement:completed_outcomes',
        interpretation: 'hypothesis',
        confidence: 'medium',
        evidenceScore: 0.63,
        evidenceStrength: 'moderate',
        candidateMetricKey: 'completed_outcomes',
        relationship: 'upstream',
        relativeMovement: -0.2,
        evidenceIndexes: [0, 1],
        rank: 1,
      },
    ])
  })

  it('ranks technical events in the same period by deterministic evidence strength', () => {
    const insight: Insight = {
      id: 'REVENUE_DROP:2026-09-27',
      type: 'REVENUE_DROP',
      severity: 'warning',
      trust: 'VERIFIED',
      titleKey: 'insight.revenueDrop',
      params: { percent: 20 },
      magnitude: -0.2,
      evidence: [
        {
          metricKey: 'verified_paid_revenue',
          current: 800,
          comparison: 1000,
          unit: 'money',
        },
      ],
      period,
      comparisonPeriod: comparison,
      affected: [{ kind: 'metric', id: 'verified_paid_revenue' }],
      nextView: 'revenue',
      calculationVersion: 1,
    }
    const signal: CanonicalRecord = {
      ...record('signal-1', 'conn_observability', 'operational_signal'),
      occurredAt: '2026-09-27T12:00:00.000Z',
      updatedAt: '2026-09-27T12:00:00.000Z',
      attributes: {
        kind: 'metric',
        signalKey: 'payment_api_latency',
        unit: 'milliseconds',
        value: 420,
        baselineValue: 100,
        changeRatio: 3.2,
        service: 'payments',
        environment: 'production',
        severity: 'critical',
      },
    }
    const weakSignal: CanonicalRecord = {
      ...record('signal-2', 'conn_observability', 'operational_signal'),
      occurredAt: '2026-09-27T10:00:00.000Z',
      updatedAt: '2026-09-27T10:00:00.000Z',
      attributes: {
        kind: 'incident',
        signalKey: 'provider_notice',
        unit: 'event',
      },
    }

    const investigation = buildInvestigation({
      id: 'inv-technical',
      workspaceId: 'ws',
      insight,
      current: current(),
      records: [weakSignal, signal],
      graphEdges: [],
      createdBy: 'user-1',
      now: new Date(AT),
    })

    expect(investigation.evidence).toContainEqual(
      expect.objectContaining({
        kind: 'operational_signal',
        signalKey: 'payment_api_latency',
        connectionId: 'conn_observability',
      }),
    )
    expect(investigation.hypotheses).toEqual([
      {
        key: 'technical_signal_in_window:payment_api_latency',
        interpretation: 'temporal_correlation',
        confidence: 'medium',
        evidenceScore: 0.85,
        evidenceStrength: 'strong',
        rank: 1,
        evidenceIndexes: [0, 1],
      },
      {
        key: 'technical_signal_in_window:provider_notice',
        interpretation: 'temporal_correlation',
        confidence: 'low',
        evidenceScore: 0.25,
        evidenceStrength: 'weak',
        rank: 2,
        evidenceIndexes: [0, 2],
      },
    ])
    expect(investigation.recommendations).toEqual(['inspect_revenue', 'inspect_integrations'])
  })

  it('upgrades repeated technical measurements to ranked statistical correlation when history is sufficient', () => {
    const longPeriod = {
      from: '2026-09-01T00:00:00.000Z',
      to: '2026-09-11T00:00:00.000Z',
    }
    const longComparison = {
      from: '2026-08-22T00:00:00.000Z',
      to: '2026-09-01T00:00:00.000Z',
    }
    const analysis = current()
    analysis.period = longPeriod
    analysis.revenue.daily = Array.from({ length: 10 }, (_, index) => ({
      date: `2026-09-${String(index + 1).padStart(2, '0')}`,
      verifiedPaid: 1_000 - index * 100,
      refunded: 0,
    }))

    const insight: Insight = {
      id: 'REVENUE_DROP:2026-09-10',
      type: 'REVENUE_DROP',
      severity: 'warning',
      trust: 'VERIFIED',
      titleKey: 'insight.revenueDrop',
      params: { percent: 20 },
      magnitude: -0.2,
      evidence: [
        {
          metricKey: 'verified_paid_revenue',
          current: 550,
          comparison: 800,
          unit: 'money',
        },
      ],
      period: longPeriod,
      comparisonPeriod: longComparison,
      affected: [{ kind: 'metric', id: 'verified_paid_revenue' }],
      nextView: 'revenue',
      calculationVersion: 1,
    }

    const signals = Array.from({ length: 10 }, (_, index): CanonicalRecord => ({
      ...record(`error-${index + 1}`, 'conn_observability', 'operational_signal'),
      occurredAt: `2026-09-${String(index + 1).padStart(2, '0')}T12:00:00.000Z`,
      updatedAt: `2026-09-${String(index + 1).padStart(2, '0')}T12:00:00.000Z`,
      attributes: {
        kind: 'metric',
        signalKey: 'checkout_error_rate',
        unit: 'ratio',
        value: (index + 1) / 100,
        service: 'checkout',
        environment: 'production',
      },
    }))

    const investigation = buildInvestigation({
      id: 'inv-statistical',
      workspaceId: 'ws',
      insight,
      current: analysis,
      records: signals,
      graphEdges: [],
      createdBy: 'user-1',
      now: new Date(AT),
    })

    expect(investigation.hypotheses).toHaveLength(1)
    expect(investigation.hypotheses[0]).toMatchObject({
      key: 'technical_signal_in_window:checkout_error_rate',
      interpretation: 'statistical_correlation',
      confidence: 'medium',
      rank: 1,
      evidenceStrength: 'strong',
      sampleSize: 10,
      correlationCoefficient: -1,
    })
    expect(investigation.hypotheses[0]!.evidenceScore).toBeGreaterThan(0.85)
  })

  it('correlates a channel funnel series without mixing other acquisition channels', () => {
    const longPeriod = {
      from: '2026-09-01T00:00:00.000Z',
      to: '2026-09-11T00:00:00.000Z',
    }
    const analysis = current()
    analysis.period = longPeriod
    analysis.sourceDaily = Array.from({ length: 10 }, (_, index) => [
      {
        date: `2026-09-${String(index + 1).padStart(2, '0')}`,
        channel: 'google_ads',
        sessions: 100,
        intents: 10,
        committed: 10 - index,
        completed: 10 - index,
        verifiedRevenue: (10 - index) * 100,
        attributed: true,
        leadToCompletedRate: (10 - index) / 10,
        revenuePerCompleted: 100,
      },
      {
        date: `2026-09-${String(index + 1).padStart(2, '0')}`,
        channel: 'direct',
        sessions: 100,
        intents: 10,
        committed: index + 1,
        completed: index + 1,
        verifiedRevenue: (index + 1) * 100,
        attributed: true,
        leadToCompletedRate: (index + 1) / 10,
        revenuePerCompleted: 100,
      },
    ]).flat()

    const insight: Insight = {
      id: 'SOURCE_QUALITY_GAP:google_ads:2026-09-01',
      type: 'SOURCE_QUALITY_GAP',
      severity: 'warning',
      trust: 'ATTRIBUTED',
      titleKey: 'insight.sourceQualityGap',
      params: { channel: 'google_ads', rate: 10, overall: 50 },
      magnitude: -0.8,
      evidence: [
        {
          metricKey: 'lead_to_completed_rate',
          current: 0.1,
          comparison: 0.5,
          unit: 'ratio',
          note: 'channel_vs_workspace',
        },
      ],
      period: longPeriod,
      comparisonPeriod: comparison,
      affected: [{ kind: 'channel', id: 'google_ads' }],
      nextView: 'sources',
      calculationVersion: 1,
    }
    const signals = Array.from({ length: 10 }, (_, index): CanonicalRecord => ({
      ...record(`checkout-errors-${index + 1}`, 'conn-observability', 'operational_signal'),
      occurredAt: `2026-09-${String(index + 1).padStart(2, '0')}T12:00:00.000Z`,
      updatedAt: `2026-09-${String(index + 1).padStart(2, '0')}T12:00:00.000Z`,
      attributes: {
        kind: 'metric',
        signalKey: 'checkout_error_rate',
        unit: 'ratio',
        value: (index + 1) / 100,
        service: 'checkout',
        environment: 'production',
      },
    }))

    const investigation = buildInvestigation({
      id: 'inv-channel-funnel',
      workspaceId: 'ws',
      insight,
      current: analysis,
      records: signals,
      graphEdges: [],
      createdBy: 'user-1',
      now: new Date(AT),
    })

    expect(investigation.hypotheses[0]).toMatchObject({
      interpretation: 'statistical_correlation',
      correlationCoefficient: -1,
      sampleSize: 10,
      evidenceStrength: 'strong',
    })
  })
})
