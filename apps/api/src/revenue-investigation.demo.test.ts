import { MVP_ENTITLEMENTS, type AiRequestMeter } from '@aera/domain'
import { MemoryTenantStore } from '@aera/ingestion'
import { IntegrationRuntime } from '@aera/integration-runtime'
import { DEMO_WORKSPACE_ID, provisionDemoWorkspace } from '@aera/integration-runtime/demo'
import { aggregateFacts, metricFacts } from '@aera/metrics'
import { analyzeWorkspace } from '@aera/semantic-layer'
import { describe, expect, it } from 'vitest'
import { answerWorkspaceQuestion } from './ask-aera'

const NOW = new Date('2026-09-24T09:00:00.000Z')

const meter: AiRequestMeter = {
  getUsage: async () => ({
    limit: 10,
    used: 1,
    remaining: 9,
    periodStart: '2026-09-01T00:00:00.000Z',
    periodEnd: '2026-10-01T00:00:00.000Z',
  }),
  consume: async () => ({
    allowed: true,
    usage: {
      limit: 10,
      used: 1,
      remaining: 9,
      periodStart: '2026-09-01T00:00:00.000Z',
      periodEnd: '2026-10-01T00:00:00.000Z',
    },
  }),
}

describe('revenue investigation on real canonical data', () => {
  it('slices reconcile to the canonical metric over the same period, and the answer says so', async () => {
    const runtime = new IntegrationRuntime({ store: new MemoryTenantStore(), now: () => NOW })
    await provisionDemoWorkspace(runtime, { now: NOW })
    const repo = await runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    const result = await answerWorkspaceQuestion({
      repo,
      message: 'Почему упала выручка за 30 дней?',
      locale: 'ru',
      at: NOW,
      aiRequests: meter,
    })
    if (result.state !== 'answered') throw new Error(result.state)
    expect(result.response.kind).toBe('changes')
    const dto = result.response.investigation!
    expect(dto.causality).toBe('not_established')

    const analysis = await analyzeWorkspace(repo, {
      period: dto.period,
      comparison: dto.comparisonPeriod,
      now: NOW,
    })
    expect(dto.total.currentMinor).toBe(analysis.current.metrics.verified_paid_revenue.value)
    expect(dto.total.comparisonMinor).toBe(analysis.comparison.metrics.verified_paid_revenue.value)
    const current = metricFacts(analysis.input, analysis.current, 'verified_paid_revenue')!
    for (const driver of dto.drivers.filter((d) => d.dimension === 'channel'))
      expect(driver.currentMinor).toBe(
        aggregateFacts(
          current.filter((f) => f.channel === driver.key && f.amountMinor !== null),
          'sum',
        ),
      )
    for (const driver of dto.drivers)
      expect(driver.drilldownPath).toContain(`/workspaces/${DEMO_WORKSPACE_ID}/`)
    expect(result.response.answer).toContain('не доказанная причина')
  })

  it('another workspace sees only its own (empty) revenue: unavailable, not zero', async () => {
    const store = new MemoryTenantStore()
    const runtime = new IntegrationRuntime({ store, now: () => NOW })
    await provisionDemoWorkspace(runtime, { now: NOW })
    await store.createWorkspace({
      id: 'ws_other',
      name: 'Other',
      status: 'active',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: MVP_ENTITLEMENTS,
      expectedBusinessSources: 1,
    })
    const result = await answerWorkspaceQuestion({
      repo: await store.forWorkspace('ws_other'),
      message: 'why did revenue drop',
      locale: 'en',
      at: NOW,
      aiRequests: meter,
    })
    if (result.state !== 'answered') throw new Error(result.state)
    const dto = result.response.investigation!
    expect(dto.total.currentMinor).toBeNull()
    expect(dto.drivers).toEqual([])
    expect(dto.limitations).toContain('REVENUE_UNAVAILABLE')
  })
})
