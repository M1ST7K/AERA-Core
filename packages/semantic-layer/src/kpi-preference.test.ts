import {
  defineCapabilities,
  OVERVIEW_WIDGET_INSTANCE_IDS,
  type Connection,
  type ConnectorCapabilities,
  type DashboardLayout,
  type MetricResult,
  type MetricUnavailableReason,
} from '@aera/domain'
import { METRIC_KEYS } from '@aera/metrics'
import { describe, expect, it } from 'vitest'
import { pinnedKpiKeys, resolveKpis, resolveUserKpis } from './kpi-preference'
import { selectHomeKpis } from './index'

function conn(
  id: string,
  capabilities: ConnectorCapabilities,
  status: Connection['health']['status'] = 'healthy',
): Connection {
  return {
    id,
    workspaceId: 'ws',
    kind: 'business',
    position: 1,
    providerKey: 'p',
    providerVersion: '1',
    displayName: id,
    accountDescriptor: id,
    category: 'other',
    capabilities,
    health: { status, errorCount: 0 },
    createdAt: '2026-01-01T00:00:00.000Z',
  }
}

const crm = defineCapabilities({ leads: true, opportunities: true, expectedValue: true })
const commerce = defineCapabilities({ orders: true, payments: true, verifiedRevenue: true })

function metric(key: string, reason?: MetricUnavailableReason): MetricResult {
  return {
    key,
    unit: 'count',
    value: reason ? null : 10,
    trust: reason ? 'UNAVAILABLE' : 'VERIFIED',
    availability: reason ? 'unavailable' : 'available',
    provenance: [],
    ...(reason ? { unavailableReason: reason } : {}),
    calculatedAt: '2026-10-01T00:00:00.000Z',
    dataFreshnessSeconds: reason ? null : 0,
    calculationVersion: 1,
  }
}

function analysis(
  connections: Connection[],
  unavailable: Partial<Record<string, MetricUnavailableReason>> = {},
) {
  const metrics = Object.fromEntries(METRIC_KEYS.map((key) => [key, metric(key, unavailable[key])]))
  return { connections, current: { metrics } } as unknown as Parameters<typeof resolveKpis>[0]
}

function layout(metricKeys?: unknown): DashboardLayout {
  return {
    dashboardId: 'overview',
    schemaVersion: 1,
    updatedAt: '2026-10-01T00:00:00.000Z',
    widgets: [
      {
        id: OVERVIEW_WIDGET_INSTANCE_IDS.kpi_strip,
        type: 'kpi_strip',
        x: 0,
        y: 0,
        w: 12,
        h: 3,
        visible: true,
        config: metricKeys === undefined ? {} : { metricKeys },
        widgetVersion: 1,
      },
    ],
  }
}

const full = analysis([conn('crm', crm), conn('shop', commerce)])

describe('pinned KPI preference', () => {
  it('none: without a layout or a choice the automatic selection decides', () => {
    expect(pinnedKpiKeys(undefined)).toBeNull()
    expect(pinnedKpiKeys(layout())).toBeNull()
    expect(pinnedKpiKeys(layout([]))).toBeNull()
    const resolved = resolveKpis(full, null)
    expect(resolved).toEqual({
      mode: 'auto',
      pinned: [],
      keys: selectHomeKpis(full.connections),
      filled: [],
      dropped: [],
    })
  })

  it('3 and 4 pinned keys are shown exactly, in the chosen order', () => {
    const three = ['customers', 'completed_outcomes', 'verified_paid_revenue']
    expect(resolveKpis(full, three)).toMatchObject({ mode: 'pinned', keys: three, filled: [] })
    const four = [...three, 'repeat_customer_rate']
    expect(resolveKpis(full, four)).toMatchObject({ keys: four, filled: [], dropped: [] })
  })

  it('legacy 2 keys are filled from the automatic selection up to 3', () => {
    const resolved = resolveKpis(full, ['customers', 'repeat_customer_rate'])
    const auto = selectHomeKpis(full.connections)
    expect(resolved.keys).toEqual(['customers', 'repeat_customer_rate', auto[0]])
    expect(resolved.filled).toEqual([auto[0]])
  })

  it('legacy 6 keys keep the first 4', () => {
    const six = [
      'verified_paid_revenue',
      'completed_outcomes',
      'lead_to_completed_rate',
      'customers',
      'avg_verified_revenue_per_completed',
      'repeat_customer_rate',
    ]
    const resolved = resolveKpis(full, six)
    expect(resolved.keys).toEqual(six.slice(0, 4))
    expect(resolved.dropped).toEqual([
      { key: 'avg_verified_revenue_per_completed', reason: 'OVER_LIMIT' },
      { key: 'repeat_customer_rate', reason: 'OVER_LIMIT' },
    ])
  })

  it('a structurally unavailable key is dropped, a temporarily unknown one stays as unknown', () => {
    const noTracking = analysis([conn('crm', crm), conn('shop', commerce)], {
      revenue_attribution_coverage: 'CAPABILITY_MISSING',
      customers: 'AWAITING_FIRST_SYNC',
    })
    const resolved = resolveKpis(noTracking, [
      'revenue_attribution_coverage',
      'customers',
      'completed_outcomes',
    ])
    expect(resolved.dropped).toEqual([
      { key: 'revenue_attribution_coverage', reason: 'UNAVAILABLE' },
    ])
    expect(resolved.keys.slice(0, 2)).toEqual(['customers', 'completed_outcomes'])
    expect(resolved.keys).toHaveLength(3)
    expect(noTracking.current.metrics.customers.value).toBeNull()
  })

  it('a disconnected source drops the keys only it could provide and falls back', () => {
    const connections = [conn('crm', crm), conn('shop', commerce, 'disconnected')]
    const withoutShop = analysis(connections, {
      verified_paid_revenue: 'CAPABILITY_MISSING',
      avg_verified_revenue_per_completed: 'CAPABILITY_MISSING',
    })
    const resolved = resolveKpis(withoutShop, [
      'verified_paid_revenue',
      'avg_verified_revenue_per_completed',
      'completed_outcomes',
    ])
    expect(resolved.keys).not.toContain('verified_paid_revenue')
    expect(resolved.keys).toEqual([
      'completed_outcomes',
      ...selectHomeKpis(connections)
        .filter((k) => k !== 'completed_outcomes')
        .slice(0, 2),
    ])
    expect(resolved.keys).toHaveLength(3)
  })

  it('unknown and duplicate keys are dropped without failing', () => {
    const resolved = resolveKpis(full, ['customers', 'customers', 'cac', 'completed_outcomes'])
    expect(resolved.dropped).toEqual([
      { key: 'customers', reason: 'DUPLICATE' },
      { key: 'cac', reason: 'NOT_PINNABLE' },
    ])
    expect(resolved.keys).toHaveLength(3)
  })

  it('the fallback is deterministic and never repeats a key', () => {
    const pinned = ['completed_outcomes']
    const first = resolveKpis(full, pinned)
    for (let i = 0; i < 5; i += 1) expect(resolveKpis(full, pinned)).toEqual(first)
    expect(new Set(first.keys).size).toBe(first.keys.length)
  })

  it('no sources: nothing to fill, never zeros', () => {
    const empty = analysis([], { customers: 'SOURCE_NOT_CONNECTED' })
    expect(resolveKpis(empty, ['customers'])).toMatchObject({ mode: 'pinned', keys: [] })
  })

  it('reads the preference of the given user only; a deleted layout falls back to auto', async () => {
    const layouts = new Map<string, DashboardLayout>([
      ['user_a', layout(['customers', 'repeat_customer_rate', 'completed_outcomes'])],
    ])
    const repo = { getDashboardLayout: async (userId: string) => layouts.get(userId) }
    expect((await resolveUserKpis(repo, 'user_a', full)).mode).toBe('pinned')
    expect((await resolveUserKpis(repo, 'user_b', full)).keys).toEqual(
      selectHomeKpis(full.connections),
    )
    expect((await resolveUserKpis(repo, null, full)).mode).toBe('auto')
    layouts.delete('user_a')
    expect((await resolveUserKpis(repo, 'user_a', full)).mode).toBe('auto')
  })
})
