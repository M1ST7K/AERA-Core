import type { Insight } from '@aera/insights'
import type { WorkspaceAnalysis } from '@aera/semantic-layer'
import { describe, expect, it } from 'vitest'
import {
  buildSignalEvidenceBundle,
  canonicalEvidenceJson,
  contentAddressedEvidenceId,
} from './signal-evidence'

const PERIOD = { from: '2026-10-01T00:00:00.000Z', to: '2026-11-01T00:00:00.000Z' }
const COMPARISON = { from: '2026-09-01T00:00:00.000Z', to: '2026-10-01T00:00:00.000Z' }
const GENERATED_AT = '2026-10-13T09:00:00.000Z'

function metric(key: string, value: number, trust = 'VERIFIED') {
  return {
    key,
    unit: key.includes('rate') || key.includes('coverage') ? 'ratio' : 'money',
    value,
    trust,
    availability: 'available',
    provenance: [
      { connectionId: 'c-1', capability: 'payments', sourceEntity: 'payment', role: 'authoritative' },
    ],
    calculatedAt: GENERATED_AT,
    dataFreshnessSeconds: 60,
    calculationVersion: 1,
  }
}

function insight(type: Insight['type'], options: Partial<Insight> = {}): Insight {
  return {
    id: `${type}:${PERIOD.from}`,
    type,
    severity: 'warning',
    trust: 'VERIFIED',
    titleKey: `insight.${type}`,
    params: {},
    magnitude: 0.2,
    evidence: [],
    period: PERIOD,
    comparisonPeriod: COMPARISON,
    affected: [],
    nextView: 'data-quality',
    calculationVersion: 1,
    ...options,
  }
}

function fixture(revenue = 10_000): WorkspaceAnalysis {
  const currentMetrics = {
    verified_paid_revenue: metric('verified_paid_revenue', revenue),
    lead_to_completed_rate: metric('lead_to_completed_rate', 0.2, 'DERIVED'),
    revenue_attribution_coverage: metric('revenue_attribution_coverage', 0.4, 'DERIVED'),
    attributed_verified_revenue: metric('attributed_verified_revenue', 4_000, 'ATTRIBUTED'),
  }
  const comparisonMetrics = {
    verified_paid_revenue: metric('verified_paid_revenue', 12_000),
    lead_to_completed_rate: metric('lead_to_completed_rate', 0.3, 'DERIVED'),
    revenue_attribution_coverage: metric('revenue_attribution_coverage', 0.6, 'DERIVED'),
    attributed_verified_revenue: metric('attributed_verified_revenue', 7_200, 'ATTRIBUTED'),
  }

  const insights: Insight[] = [
    insight('REVENUE_DROP', {
      evidence: [
        {
          metricKey: 'verified_paid_revenue',
          current: revenue,
          comparison: 12_000,
          unit: 'money',
        },
      ],
      nextView: 'revenue',
      affected: [{ kind: 'metric', id: 'verified_paid_revenue' }],
    }),
    insight('SOURCE_QUALITY_GAP', {
      trust: 'ATTRIBUTED',
      affected: [{ kind: 'channel', id: 'yandex / cpc' }],
      evidence: [
        {
          metricKey: 'lead_to_completed_rate',
          current: 0.1,
          comparison: 0.2,
          unit: 'ratio',
          note: 'channel_vs_workspace',
        },
        { metricKey: 'intents', current: 20, comparison: null, unit: 'count' },
        {
          metricKey: 'revenue_attribution_coverage',
          current: 0.4,
          comparison: null,
          unit: 'ratio',
        },
      ],
      nextView: 'sources',
    }),
    insight('CONNECTION_STALE', {
      affected: [{ kind: 'connection', id: 'c-stale' }],
      evidence: [
        {
          metricKey: 'connection_health',
          current: null,
          comparison: null,
          unit: 'text',
        },
      ],
      nextView: 'integrations',
    }),
    insight('SCHEMA_MAPPING_BROKEN', {
      affected: [{ kind: 'connection', id: 'c-stale' }],
      evidence: [{ metricKey: 'mapping', current: null, comparison: null, unit: 'text' }],
    }),
    insight('UNMATCHED_PAYMENT_SPIKE', {
      evidence: [{ metricKey: 'unmatched_payments', current: 8, comparison: 2, unit: 'count' }],
    }),
    insight('CROSS_SOURCE_CONFLICT_SPIKE', {
      evidence: [
        { metricKey: 'cross_source_conflicts', current: 6, comparison: 2, unit: 'count' },
      ],
    }),
  ]

  return {
    workspace: { id: 'ws-1' },
    connections: [
      {
        id: 'c-stale',
        displayName: 'CRM stale',
        health: {
          status: 'degraded',
          lastIncrementalSyncAt: '2026-10-13T07:00:00.000Z',
          lastWebhookAt: undefined,
          lastApiSuccessAt: '2026-10-13T06:30:00.000Z',
        },
      },
    ],
    records: [],
    policy: {},
    current: {
      period: PERIOD,
      metrics: currentMetrics,
      sources: [
        {
          channel: 'yandex / cpc',
          attributed: true,
          sessions: 100,
          intents: 20,
          committed: 8,
          completed: 2,
          verifiedRevenue: 2_000,
          leadToCompletedRate: 0.1,
          revenuePerCompleted: 1_000,
        },
        {
          channel: 'unattributed',
          attributed: false,
          sessions: null,
          intents: 2,
          committed: 1,
          completed: 1,
          verifiedRevenue: 6_000,
          leadToCompletedRate: 0.5,
          revenuePerCompleted: 6_000,
        },
      ],
      unmatchedPaymentCount: 8,
      resolution: {
        conflicts: [
          { concept: 'outcome_state', canonicalEntityId: 'oc-1' },
          { concept: 'outcome_state', canonicalEntityId: 'oc-2' },
        ],
        outcomes: [
          { cluster: { id: 'oc-1', occurredAt: '2026-10-10T00:00:00.000Z' } },
          { cluster: { id: 'oc-2', occurredAt: '2026-10-11T00:00:00.000Z' } },
        ],
      },
    },
    comparison: {
      period: COMPARISON,
      metrics: comparisonMetrics,
      sources: [],
      unmatchedPaymentCount: 2,
      resolution: {
        conflicts: [{ concept: 'outcome_state', canonicalEntityId: 'oc-prev' }],
        outcomes: [{ cluster: { id: 'oc-prev', occurredAt: '2026-09-10T00:00:00.000Z' } }],
      },
    },
    dataQuality: {
      issues: [
        {
          id: 'dq-1',
          workspaceId: 'ws-1',
          section: 'mapping',
          code: 'MAPPING_REQUIRED',
          severity: 'high',
          connectionId: 'c-stale',
          affectedMetrics: ['verified_paid_revenue'],
          messageKey: 'dq.mapping',
          messageParams: { field: 'status' },
          recommendedActionKey: 'dq.fixMapping',
          firstSeenAt: '2026-10-12T00:00:00.000Z',
          lastSeenAt: GENERATED_AT,
          occurrences: 2,
        },
      ],
      bySeverity: { critical: 0, high: 1, medium: 0, low: 0, info: 0 },
      attributionCoverage: { value: 0.4, level: 'insufficient' },
    },
    insights,
  } as unknown as WorkspaceAnalysis
}

describe('content-addressed Signal evidence', () => {
  it('canonicalizes object-key order while preserving array order', () => {
    const a = { b: [{ z: 2 }, { a: 1 }], a: { y: 2, x: 1 } }
    const same = { a: { x: 1, y: 2 }, b: [{ z: 2 }, { a: 1 }] }
    const reordered = { a: { x: 1, y: 2 }, b: [{ a: 1 }, { z: 2 }] }

    expect(canonicalEvidenceJson(a)).toBe(canonicalEvidenceJson(same))
    expect(contentAddressedEvidenceId('ws-1', a)).toBe(
      contentAddressedEvidenceId('ws-1', same),
    )
    expect(contentAddressedEvidenceId('ws-1', a)).not.toBe(
      contentAddressedEvidenceId('ws-1', reordered),
    )
    expect(contentAddressedEvidenceId('ws-1', a)).not.toBe(
      contentAddressedEvidenceId('ws-1', { ...a, a: { x: 1, y: 3 } }),
    )
    expect(contentAddressedEvidenceId('ws-1', a)).not.toBe(
      contentAddressedEvidenceId('ws-2', a),
    )
  })

  it('classifies current Insight sources into typed evidence instead of fake metrics', () => {
    const bundle = buildSignalEvidenceBundle('ws-1', fixture(), GENERATED_AT)

    expect(new Set(bundle.evidence.map((item) => item.kind))).toEqual(
      new Set(['metric', 'aggregate', 'connection_health', 'data_quality', 'conflict']),
    )
    expect(bundle.signals.every((signal) => signal.evidenceState === 'available')).toBe(true)
    expect(bundle.signals.every((signal) => signal.ruleVersion === 1)).toBe(true)
    expect(bundle.evidence.every((item) => item.ref.id.startsWith('ev_'))).toBe(true)
  })

  it('changes the citation id when the exact evidence value changes', () => {
    const before = buildSignalEvidenceBundle('ws-1', fixture(10_000), GENERATED_AT)
    const after = buildSignalEvidenceBundle('ws-1', fixture(10_001), GENERATED_AT)
    const metricId = (bundle: ReturnType<typeof buildSignalEvidenceBundle>) =>
      bundle.evidence.find(
        (item) => item.kind === 'metric' && item.metricKey === 'verified_paid_revenue',
      )?.ref.id

    expect(metricId(before)).toBeTruthy()
    expect(metricId(after)).toBeTruthy()
    expect(metricId(before)).not.toBe(metricId(after))
  })

  it('fails closed for an unknown future Signal type', () => {
    const analysis = fixture()
    analysis.insights = [
      {
        ...insight('REVENUE_DROP'),
        id: `FUTURE_RULE:${PERIOD.from}`,
        type: 'FUTURE_RULE',
        evidence: [{ metricKey: 'verified_paid_revenue', current: 1, comparison: 2, unit: 'money' }],
      } as unknown as Insight,
    ]

    const bundle = buildSignalEvidenceBundle('ws-1', analysis, GENERATED_AT)

    expect(bundle.signals).toHaveLength(1)
    expect(bundle.signals[0]).toMatchObject({
      type: 'FUTURE_RULE',
      evidenceState: 'unavailable',
      evidenceRefs: [],
    })
    expect(bundle.evidence).toEqual([])
  })

  it('never leaks workspace scope through the opaque evidence id payload', () => {
    const bundle = buildSignalEvidenceBundle('workspace-secret-scope', fixture(), GENERATED_AT)
    const serialized = JSON.stringify(bundle)

    expect(bundle.evidence.length).toBeGreaterThan(0)
    expect(serialized).not.toContain('workspace-secret-scope')
    expect(serialized).not.toContain('credentials')
    expect(serialized).not.toContain('rawPayload')
  })
})
