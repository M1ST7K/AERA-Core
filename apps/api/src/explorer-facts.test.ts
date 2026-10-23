import { MemoryTenantStore } from '@aera/ingestion'
import {
  aggregateFacts,
  factAggregation,
  METRIC_COMPONENTS,
  METRIC_KEYS,
  metricFacts,
} from '@aera/metrics'
import { analyzeWorkspace, defaultPeriods } from '@aera/semantic-layer'
import { describe, expect, it } from 'vitest'
import { IntegrationRuntime } from '@aera/integration-runtime'
import { DEMO_WORKSPACE_ID, provisionDemoWorkspace } from '@aera/integration-runtime/demo'

async function demoAnalysis() {
  const now = new Date('2026-09-24T09:00:00.000Z')
  const runtime = new IntegrationRuntime({ store: new MemoryTenantStore(), now: () => now })
  await provisionDemoWorkspace(runtime, { now })
  const repo = await runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
  const { period, comparison } = defaultPeriods(now)
  return analyzeWorkspace(repo, { period, comparison, now })
}

describe('metric drill-down (SaaS parity Major 2)', () => {
  it('every additive metric equals the sum of its rows, in both periods', async () => {
    const result = await demoAnalysis()
    let checked = 0
    for (const key of METRIC_KEYS) {
      const aggregation = factAggregation(key)
      if (!aggregation) continue
      for (const analysis of [result.current, result.comparison]) {
        const metric = analysis.metrics[key]
        const facts = metricFacts(result.input, analysis, key)
        expect(facts).not.toBeNull()
        if (metric.value === null) continue
        expect({ key, value: aggregateFacts(facts!, aggregation) }).toEqual({
          key,
          value: metric.value,
        })
        checked += 1
      }
    }
    // The demo has payments, outcomes, leads, sessions and spend: most metrics are checked.
    expect(checked).toBeGreaterThan(20)
  })

  it('ratios and estimates have no rows of their own but name additive components', async () => {
    const result = await demoAnalysis()
    for (const key of METRIC_KEYS) {
      if (factAggregation(key)) continue
      expect(metricFacts(result.input, result.current, key)).toBeNull()
      const components = METRIC_COMPONENTS[key]
      expect(components, key).toBeDefined()
      for (const c of components!) expect(factAggregation(c), `${key} -> ${c}`).not.toBeNull()
    }
  })

  it('rows carry stable ids, a source and a channel where channels apply', async () => {
    const result = await demoAnalysis()
    const paid = metricFacts(result.input, result.current, 'verified_paid_revenue')!
    expect(paid.length).toBeGreaterThan(0)
    expect(new Set(paid.map((f) => f.id)).size).toBe(paid.length)
    for (const f of paid) {
      expect(result.connections.some((c) => c.id === f.connectionId)).toBe(true)
      expect(f.channel).toEqual(expect.any(String))
      expect(f.kind).toBe('payment')
    }
    const net = metricFacts(result.input, result.current, 'net_verified_revenue')!
    expect(net.filter((f) => f.kind === 'refund').every((f) => f.sign === -1)).toBe(true)
  })
})
