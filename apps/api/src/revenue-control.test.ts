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
    currency: unit === 'money' ? 'RUB' : undefined,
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
    net_verified_revenue: metric('net_verified_revenue', 100_00),
    refunded_revenue: metric('refunded_revenue', 23_00),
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
    net_verified_revenue: metric('net_verified_revenue', 80_00),
    refunded_revenue: metric('refunded_revenue', 10_00),
    revenue_attribution_coverage: metric(
      'revenue_attribution_coverage',
      0.7,
      'available',
      'ratio',
    ),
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
    current: { metrics: current },
    comparison: { metrics: comparison },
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
    expect(result.revenueTruth.score).toBeNull()
    expect(result.firstBrief.ui).toBe('no_source')
    expect(result.freeAiAllowance).toEqual({ limit: 15, used: 4, remaining: 11 })
    expect(result.checkout).toEqual({ provider: 'YOOKASSA', ready: false })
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

  it('activates only after source connection and first brief view both occurred', () => {
    expect(activationFromAudit([])).toEqual({
      sourceConnected: false,
      firstRevenueBriefViewed: false,
      activated: false,
    })
    expect(activationFromAudit([audit('connection_created')]).activated).toBe(false)
    expect(
      activationFromAudit([
        audit('connection_created'),
        audit('first_revenue_brief_viewed'),
      ]),
    ).toEqual({ sourceConnected: true, firstRevenueBriefViewed: true, activated: true })
  })
})
