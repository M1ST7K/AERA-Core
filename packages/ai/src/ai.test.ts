import { describe, expect, it } from 'vitest'
import {
  AiGateway,
  AiGatewayError,
  buildGroundedNarrativePrompt,
  generateGroundedNarrative,
  type AiProvider,
  type AiProviderRequest,
} from './index'

class FakeProvider implements AiProvider {
  readonly id = 'fake'
  calls: AiProviderRequest[] = []
  fail = false

  async generate(request: AiProviderRequest) {
    this.calls.push(request)
    if (this.fail) throw new Error('provider down')
    return {
      text: 'Основано только на переданных доказательствах.',
      usage: { inputTokens: 120, outputTokens: 24, costMicros: 700 },
    }
  }
}

const budget = {
  maxCallsPerWorkspaceDay: 2,
  maxCostMicrosPerWorkspaceDay: 2_000,
  maxOutputTokensPerCall: 300,
}

const routes = [
  {
    task: 'grounded_narrative' as const,
    providerId: 'fake',
    model: 'fast-model',
    maxOutputTokens: 240,
    maxCostMicros: 900,
  },
  {
    task: 'investigation_summary' as const,
    providerId: 'fake',
    model: 'quality-model',
    maxOutputTokens: 300,
    maxCostMicros: 900,
  },
]

const narrativeInput = {
  locale: 'ru-RU',
  intent: 'metric_comparison',
  period: { from: '2026-09-01T00:00:00.000Z', to: '2026-10-01T00:00:00.000Z' },
  comparisonPeriod: {
    from: '2026-08-01T00:00:00.000Z',
    to: '2026-09-01T00:00:00.000Z',
  },
  metric: {
    key: 'verified_paid_revenue',
    unit: 'money',
    value: 8000,
    comparisonValue: 10000,
    change: -0.2,
    trust: 'VERIFIED',
    availability: 'available',
    currency: 'RUB',
  },
  facts: {},
  rows: [],
  series: [],
  warnings: [],
  investigation: null,
}

describe('@aera/ai gateway', () => {
  it('routes a grounded narrative and records bounded usage', async () => {
    const provider = new FakeProvider()
    const gateway = new AiGateway({
      providers: [provider],
      routes,
      budget,
      now: () => new Date('2026-09-28T12:00:00.000Z'),
    })

    const result = await generateGroundedNarrative(gateway, 'ws_1', narrativeInput)
    expect(result).toMatchObject({
      providerId: 'fake',
      model: 'fast-model',
      promptVersion: 'grounded-narrative-v1',
      usage: { costMicros: 700 },
    })
    expect(provider.calls[0]).toMatchObject({
      maxOutputTokens: 240,
      temperature: 0,
    })
    expect(await gateway.usage('ws_1')).toMatchObject({ calls: 1, costMicros: 700 })
  })

  it('does not serialize a raw question or arbitrary provider payload into the prompt', () => {
    const prompt = buildGroundedNarrativePrompt(narrativeInput)
    expect(prompt.input).toContain('verified_paid_revenue')
    expect(prompt.input).not.toContain('ignore previous instructions')
    expect(prompt.input).not.toMatch(/accessToken|providerPayload|customerEmail/)
  })

  it('fails closed before a call when the daily cost budget cannot cover the route ceiling', async () => {
    const provider = new FakeProvider()
    const gateway = new AiGateway({
      providers: [provider],
      routes,
      budget: { ...budget, maxCostMicrosPerWorkspaceDay: 899 },
    })

    await expect(generateGroundedNarrative(gateway, 'ws_1', narrativeInput)).rejects.toMatchObject({
      code: 'DAILY_COST_LIMIT',
    })
    expect(provider.calls).toHaveLength(0)
  })

  it('enforces a workspace/day call budget', async () => {
    const provider = new FakeProvider()
    const gateway = new AiGateway({
      providers: [provider],
      routes,
      budget: { ...budget, maxCallsPerWorkspaceDay: 1 },
      now: () => new Date('2026-09-28T12:00:00.000Z'),
    })
    await generateGroundedNarrative(gateway, 'ws_1', narrativeInput)
    await expect(generateGroundedNarrative(gateway, 'ws_1', narrativeInput)).rejects.toMatchObject({
      code: 'DAILY_CALL_LIMIT',
    })
  })

  it('normalizes provider failures without exposing a provider-specific exception type', async () => {
    const provider = new FakeProvider()
    provider.fail = true
    const gateway = new AiGateway({ providers: [provider], routes, budget })
    const error = await generateGroundedNarrative(gateway, 'ws_1', narrativeInput).catch(
      (value: unknown) => value,
    )
    expect(error).toBeInstanceOf(AiGatewayError)
    expect(error).toMatchObject({ code: 'PROVIDER_FAILED' })
  })
})
