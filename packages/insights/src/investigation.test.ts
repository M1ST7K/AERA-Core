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

  it('records technical events in the same period as low-confidence temporal correlations', () => {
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

    const investigation = buildInvestigation({
      id: 'inv-technical',
      workspaceId: 'ws',
      insight,
      current: current(),
      records: [signal],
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
        confidence: 'low',
        evidenceIndexes: [0, 1],
      },
    ])
    expect(investigation.recommendations).toEqual(['inspect_revenue', 'inspect_integrations'])
  })
})
