import { MemoryTenantStore } from '@aera/ingestion'
import { analyzeWorkspace, defaultPeriods } from '@aera/semantic-layer'
import { describe, expect, it } from 'vitest'
import { DEMO_WORKSPACE_ID, provisionDemoWorkspace } from './demo'
import { IntegrationRuntime } from './index'

describe('demo workspace (blueprint §82)', () => {
  it('demonstrates 3 sources, trust badges, conflicts, attribution warning and a data quality issue', async () => {
    const now = new Date('2026-09-24T09:00:00.000Z')
    const runtime = new IntegrationRuntime({ store: new MemoryTenantStore(), now: () => now })
    await provisionDemoWorkspace(runtime, { now })
    const repo = await runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    const { period, comparison } = defaultPeriods(now)
    const result = await analyzeWorkspace(repo, { period, comparison, now })

    expect(result.workspace.isDemo).toBe(true)
    expect(result.connections.filter((c) => c.kind === 'business')).toHaveLength(3)
    const m = result.current.metrics
    expect(m.verified_paid_revenue.value).toBeGreaterThan(0)
    expect(m.verified_paid_revenue.trust).toBe('VERIFIED')
    expect(m.attributed_verified_revenue.trust).toBe('ATTRIBUTED')
    expect(m.net_verified_revenue.trust).toBe('DERIVED')
    // The stale booking source degrades outcome metrics it contributes to — never zeroes them.
    expect(m.completed_outcomes).toMatchObject({ trust: 'DEGRADED', availability: 'degraded' })
    expect(m.completed_outcomes.value).toBeGreaterThan(0)
    expect(m.expected_revenue.value).toBeGreaterThan(0)
    expect(m.sessions.value).toBeGreaterThan(500)
    expect(m.revenue_attribution_coverage.value).toBeGreaterThan(0.3)
    expect(m.revenue_attribution_coverage.value).toBeLessThan(0.8)
    expect(result.current.resolution.conflicts.some((c) => c.concept === 'expected_vs_paid')).toBe(
      true,
    )
    expect(result.dataQuality.issues.some((i) => i.code === 'MAPPING_REQUIRED')).toBe(true)
    expect(result.dataQuality.issues.some((i) => i.code === 'DATA_STALE')).toBe(true)
    expect(result.insights.map((i) => i.type)).toEqual(
      expect.arrayContaining(['ATTRIBUTION_COVERAGE_LOW', 'CONNECTION_STALE']),
    )
  })
})
