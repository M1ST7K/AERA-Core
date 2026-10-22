import { describe, expect, it } from 'vitest'
import type { AuditEntry, MetricResult } from '@aera/domain'
import type { WorkspaceAnalysis } from '@aera/semantic-layer'
import { activationFromAudit, projectRevenueControl } from './revenue-control'

function metric(
  key: string,
  value: number | null,
  availability: MetricResult['availability'] = 'available',
  unit: MetricResult['unit'] = 'money',
): MetricResult {
  return {
    key,
    unit,
    value,
    ...(unit === 'money' ? { currency: 'RUB' } : {}),
    trust: availability === 'unavailable' ? 'UNAVAILABLE' : 'VERIFIED',
    availability,
    provenance: [],
    calculatedAt: '2026-10-19T12:00:00.000Z',
    dataFreshnessSeconds: 120,
    calculationVersion: 1,
  }
}

function analysisFixture(): WorkspaceAnalysis {
  const current = {
    verified_paid_revenue: metric('verified_paid_revenue', 123_00, 'unavailable'),
    expected_revenue: metric('expected_revenue', 0),
    committed_revenue: metric('committed_revenue', 50_00),
    net_verified_revenue: metric('net_verified_revenue', 100_00),
    refunded_revenue: metric('refunded_revenue', 23_00),
    attributed_verified_revenue: metric('attributed_verified_revenue', null, 'unavailable'),
    revenue_attribution_coverage: metric(
      'revenue_attribution_coverage',
      0.75,
      'available',
      'ratio',
    ),
  }
  const comparison = {
    verified_paid_revenue: metric('verified_paid_revenue', 90_00),
    expected_revenue: metric('expected_revenue', 10_00),
    committed_revenue: metric('committed_revenue', 40_00),
    net_verified_revenue: metric('net_verified_revenue', 80_00),
    refunded_revenue: metric('refunded_revenue', 10_00),
    attributed_verified_revenue: metric('attributed_verified_revenue', 70_00),
    revenue_attribution_coverage: metric('revenue_attribution_coverage', 0.7, 'available', 'ratio'),
  }
  return {
    workspace: {
      id: 'workspace_01',
      name: 'Test',
      baseCurrency: 'RUB',
      timezone: 'UTC',
      locale: 'ru',
      isDemo: false,
      entitlements: {
        maxBusinessConnections: 3,
        maxUsers: 5,
        maxLocations: 3,
        historyDays: 90,
        aiEnabled: true,
        advancedInsights: false,
        exportEnabled: false,
      },
    },
    connections: [],
    policy: { workspaceId: 'workspace_01', rules: [] },
    current: {
      period: { from: '2026-07-21T12:00:00.000Z', to: '2026-10-19T12:00:00.000Z' },
      metrics: current,
    },
    comparison: {
      period: { from: '2026-04-22T12:00:00.000Z', to: '2026-07-21T12:00:00.000Z' },
      metrics: comparison,
    },
    dataQuality: { issues: [], bySeverity: {}, bySection: {} },
    revenueTruth: { score: 92, factors: [] },
    insights: [],
    insightEvidence: {},
  } as unknown as WorkspaceAnalysis
}

describe('Revenue Control projection', () => {
  it('preserves authoritative zero and never turns unavailable money into a value', () => {
    const result = projectRevenueControl({
      analysis: analysisFixture(),
      lifecycle: {
        state: 'NOT_READY',
        eligibleAt: null,
        generatedAt: null,
        firstViewedAt: null,
      },
      freeAllowance: { limit: 15, used: 4, remaining: 11 },
      checkout: { provider: 'YOOKASSA', ready: false },
    })

    expect(result.revenueSnapshot.verifiedPaid).toMatchObject({
      value: null,
      comparison: 9000,
      availability: 'unavailable',
    })
    expect(result.revenueSnapshot.expected?.value).toBe(0)
    expect(result.revenueSnapshot.committed?.value).toBe(5000)
    expect(result.revenueSnapshot.attributedVerified?.value).toBeNull()
    expect(result.revenueSnapshot.unattributed).toMatchObject({
      value: null,
      availability: 'unavailable',
    })
    expect(result.revenueTruth.score).toBeNull()
    expect(result.firstBrief.ui).toBe('no_source')
    expect(result.freeAiAllowance).toEqual({ limit: 15, used: 4, remaining: 11 })
    expect(result.checkout).toEqual({ provider: 'YOOKASSA', ready: false })
  })

  it('projects ranked attention evidence items and brief copy from existing insights', () => {
    const base = analysisFixture()
    const analysis = {
      ...base,
      connections: [
        {
          id: 'conn_crm',
          kind: 'business',
          health: { status: 'healthy' },
        },
      ],
      insights: [
        {
          id: 'ins_warn',
          type: 'REVENUE_DROP',
          severity: 'warning',
          trust: 'DERIVED',
          titleKey: 'insight.revenueDrop',
          nextView: 'revenue',
          calculationVersion: 1,
          affected: [],
        },
        {
          id: 'ins_crit',
          type: 'CONNECTION_STALE',
          severity: 'critical',
          trust: 'VERIFIED',
          titleKey: 'insight.connectionStale',
          nextView: 'integrations',
          calculationVersion: 1,
          affected: [],
        },
      ],
      insightEvidence: {
        ins_crit: [
          {
            metric: 'verified_paid_revenue',
            current: 1,
            comparison: 2,
            delta: -1,
            period: { from: 'a', to: 'b' },
            comparisonPeriod: { from: 'c', to: 'd' },
            source: ['conn_crm'],
            trust: 'VERIFIED',
            freshnessSeconds: 30,
            coverage: null,
            calculationVersion: 1,
            dataQualityIssues: [],
            limitations: [],
          },
          {
            metric: 'expected_revenue',
            current: 3,
            comparison: 4,
            delta: -1,
            period: { from: 'a', to: 'b' },
            comparisonPeriod: { from: 'c', to: 'd' },
            source: ['conn_crm'],
            trust: 'DERIVED',
            freshnessSeconds: 30,
            coverage: null,
            calculationVersion: 1,
            dataQualityIssues: [],
            limitations: ['NOTE'],
          },
        ],
      },
      revenueTruth: {
        score: 80,
        factors: [
          {
            key: 'freshness',
            status: 'WARNING',
            label: 'freshness',
            explanation: 'VERIFIED_REVENUE_STALE',
            impact: 'negative',
          },
        ],
      },
    } as unknown as WorkspaceAnalysis

    const result = projectRevenueControl({
      analysis,
      lifecycle: {
        state: 'READY',
        eligibleAt: '2026-10-19T12:00:00.000Z',
        generatedAt: '2026-10-19T12:00:00.000Z',
        firstViewedAt: null,
      },
      freeAllowance: { limit: 15, used: 0, remaining: 15 },
      checkout: { provider: 'TBANK', ready: false },
    })

    expect(result.attention.map((item) => item.id)).toEqual(['ins_crit', 'ins_warn'])
    expect(result.attention[0]?.evidenceItems).toHaveLength(2)
    expect(result.attention[0]?.evidence?.metricKey).toBe('verified_paid_revenue')
    expect(result.firstBrief.headline).toBe('insight.connectionStale')
    expect(result.firstBrief.headlineParams).toEqual(result.attention[0]?.titleParams)
    expect(result.attention.every((item) => typeof item.titleParams === 'object')).toBe(true)
    expect(result.firstBrief.nextAction).toBe('integrations')
    expect(result.revenueTruth.factors[0]).toMatchObject({
      explanation: 'VERIFIED_REVENUE_STALE',
      impact: 'negative',
    })
    expect(result.attention[0]?.writeBack).toBe(false)
    expect(result.forecast.forecast?.availability).toBe('unavailable')
    expect(result.reconciliation.items).toEqual([])
    expect(result.sourcesHealth[0]?.state).toBe('HEALTHY')
  })
})

describe('Revenue Control attention queue', () => {
  it('returns every open signal and the window the brief was computed for', () => {
    const base = analysisFixture()
    const insights = Array.from({ length: 5 }, (_, index) => ({
      id: `ins_${index}`,
      type: 'REVENUE_DROP',
      severity: 'warning',
      trust: 'DERIVED',
      titleKey: 'insight.revenueDrop',
      params: { index },
      nextView: 'revenue',
      calculationVersion: 1,
      affected: [],
    }))
    const projection = projectRevenueControl({
      analysis: { ...base, insights } as unknown as WorkspaceAnalysis,
      lifecycle: {
        state: 'READY',
        eligibleAt: null,
        generatedAt: null,
        firstViewedAt: null,
      } as never,
      freeAllowance: null,
      checkout: null,
    })
    expect(projection.attention).toHaveLength(5)
    expect(projection.period).toEqual({
      from: '2026-07-21T12:00:00.000Z',
      to: '2026-10-19T12:00:00.000Z',
    })
    expect(projection.comparisonPeriod.to).toBe('2026-07-21T12:00:00.000Z')
  })
})

describe('Revenue Control activation', () => {
  const audit = (action: AuditEntry['action']): AuditEntry => ({
    id: action,
    workspaceId: 'workspace_01',
    actorId: 'user_01',
    action,
    targetType: 'test',
    targetId: 'test',
    at: '2026-10-19T12:00:00.000Z',
    details: {},
  })

  it('activates only after first valid sync and first brief view both occurred', () => {
    expect(activationFromAudit([])).toEqual({
      sourceConnected: false,
      firstValidSync: false,
      firstValidSyncAt: null,
      firstRevenueBriefViewed: false,
      firstRevenueBriefViewedAt: null,
      ttfvMs: null,
      activated: false,
    })
    expect(activationFromAudit([audit('connection_created')]).activated).toBe(false)
    expect(activationFromAudit([audit('first_revenue_brief_generated')]).activated).toBe(false)
    expect(
      activationFromAudit([
        audit('first_revenue_brief_generated'),
        audit('first_revenue_brief_viewed'),
      ]),
    ).toEqual({
      sourceConnected: true,
      firstValidSync: true,
      firstValidSyncAt: '2026-10-19T12:00:00.000Z',
      firstRevenueBriefViewed: true,
      firstRevenueBriefViewedAt: '2026-10-19T12:00:00.000Z',
      ttfvMs: 0,
      activated: true,
    })
  })
})
