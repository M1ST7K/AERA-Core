import { defineCapabilities, type CanonicalRecord, type Connection } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { DEAL_FORECAST_LIMITS, forecastDeals } from './deal-forecast'

const NOW = new Date('2026-10-30T12:00:00.000Z')
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString()

const connection = {
  id: 'crm',
  workspaceId: 'ws',
  kind: 'business',
  displayName: 'Sales CRM',
  category: 'crm',
  capabilities: defineCapabilities({ opportunities: true }),
  health: { status: 'healthy' },
} as unknown as Connection

const STAGES = { new: 0, offer: 1, contract: 2 } as const
type Stage = keyof typeof STAGES

let seq = 0
function deal(options: {
  stage: Stage
  state: NonNullable<CanonicalRecord['state']>
  path?: Stage[]
  createdDaysAgo?: number
  closedDaysAgo?: number
  amount?: number | null
  currency?: string
  channel?: string
}): CanonicalRecord {
  seq += 1
  const path = options.path ?? [options.stage]
  const history = path.map((stage, index) => ({
    pipelineId: 'p',
    stageId: stage,
    stageName: stage,
    order: STAGES[stage],
    observedAt: daysAgo(40 - index),
    evidence: 'observed' as const,
  }))
  const current = history.at(-1)!
  return {
    id: `rec_${seq}`,
    workspaceId: 'ws',
    connectionId: 'crm',
    canonicalType: 'opportunity',
    source: { providerEntityType: 'deal', providerEntityId: String(seq) },
    state: options.state,
    mappingVersion: 1,
    attributes: {
      displayLabel: `Сделка ${seq}`,
      ...(options.amount === null
        ? {}
        : {
            expectedValue: {
              amountMinor: options.amount ?? 100_000,
              currency: options.currency ?? 'RUB',
            },
          }),
      funnelStage: current,
      stageHistory: history,
      ...(options.channel ? { utm: { source: options.channel } } : {}),
    },
    relations: {},
    identifiers: [],
    crossReferences: [],
    presentFields: [],
    occurredAt: daysAgo(options.createdDaysAgo ?? 20),
    updatedAt: daysAgo(options.closedDaysAgo ?? 1),
    deleted: false,
    provenance: { provider: 'crm', connectorVersion: '1' },
  }
}

/** Closed deals that passed through `offer`: `won` of them won (each took 10 days). */
function history(won: number, lost: number, channel?: string) {
  return [
    ...Array.from({ length: won }, () =>
      deal({
        stage: 'contract',
        state: 'completed',
        path: ['new', 'offer', 'contract'],
        createdDaysAgo: 30,
        closedDaysAgo: 20,
        ...(channel ? { channel } : {}),
      }),
    ),
    ...Array.from({ length: lost }, () =>
      deal({
        stage: 'offer',
        state: 'lost',
        path: ['new', 'offer'],
        ...(channel ? { channel } : {}),
      }),
    ),
  ]
}

const run = (records: CanonicalRecord[]) =>
  forecastDeals({ records, connections: [connection], baseCurrency: 'RUB', now: NOW })

describe('forecastDeals', () => {
  it('scores an open deal by the smoothed win rate of its stage and weights the revenue', () => {
    const open = deal({
      stage: 'offer',
      state: 'qualified',
      path: ['new', 'offer'],
      createdDaysAgo: 5,
    })
    const result = run([...history(8, 2), open])
    // (8 + 1) / (10 + 2) = 0.75
    expect(result.items).toEqual([
      expect.objectContaining({
        recordId: open.id,
        category: 'commit',
        probability: 0.75,
        amountMinor: 100_000,
        expectedMinor: 75_000,
        factors: [{ code: 'stage_win_rate', multiplier: null, rate: 0.75, closed: 10, won: 8 }],
      }),
    ])
    expect(result.totals).toMatchObject({
      openDeals: 1,
      weightedMinor: 75_000,
      byCategory: { commit: { deals: 1, amountMinor: 100_000 } },
      withoutProbability: 0,
    })
    expect(result.revenueType).toBe('EXPECTED_REVENUE')
    expect(result.sources).toEqual([{ connectionId: 'crm', name: 'Sales CRM', closedDeals: 10 }])
  })

  it('falls back to the pipeline rate, then says the history is too short', () => {
    // No closed deal ever reached «contract», but the pipeline has 10 closed.
    const open = deal({ stage: 'contract', state: 'committed', path: ['contract'] })
    const lost = Array.from({ length: 10 }, () => deal({ stage: 'new', state: 'lost' }))
    const fallback = run([...lost, open])
    expect(fallback.items[0]).toMatchObject({ probability: 0.08, category: 'pipeline' })
    expect(fallback.items[0]!.factors[0]!.code).toBe('pipeline_win_rate')

    const short = run([...history(2, 1), open])
    expect(short.items[0]).toMatchObject({ probability: null, expectedMinor: null })
    expect(short.limitations).toContain('NOT_ENOUGH_HISTORY')
    expect(short.totals.weightedMinor).toBeNull()
  })

  it('lowers stale deals, adjusts by channel and penalises moving back', () => {
    const stale = deal({
      stage: 'offer',
      state: 'qualified',
      path: ['new', 'offer'],
      createdDaysAgo: 60,
    })
    const back = deal({
      stage: 'offer',
      state: 'qualified',
      path: ['new', 'contract', 'offer'],
      createdDaysAgo: 5,
    })
    const result = run([...history(8, 2), stale, back])
    const byId = new Map(result.items.map((item) => [item.recordId, item]))
    expect(byId.get(stale.id)).toMatchObject({ probability: 0.38, ageDays: 60 })
    expect(byId.get(stale.id)!.factors[1]).toEqual({
      code: 'age',
      multiplier: 0.5,
      ageDays: 60,
      medianWonDays: 10,
      p90WonDays: 10,
    })
    expect(byId.get(back.id)!.factors.at(-1)).toEqual({ code: 'moved_back', multiplier: 0.8 })
    expect(byId.get(back.id)!.probability).toBe(0.6)

    const channels = [...history(5, 5, 'ads'), ...history(9, 1, 'referral')]
    const fromAds = deal({
      stage: 'offer',
      state: 'qualified',
      path: ['new', 'offer'],
      createdDaysAgo: 5,
      channel: 'ads',
    })
    const scored = run([...channels, fromAds]).items[0]!
    expect(scored.factors.find((factor) => factor.code === 'channel')).toMatchObject({
      channel: 'ads',
      closed: 10,
    })
    expect(scored.probability).toBeLessThan(0.7)
  })

  it('keeps unknown and foreign-currency amounts out of the money totals', () => {
    const noAmount = deal({
      stage: 'offer',
      state: 'qualified',
      path: ['new', 'offer'],
      amount: null,
      createdDaysAgo: 5,
    })
    const dollars = deal({
      stage: 'offer',
      state: 'qualified',
      path: ['new', 'offer'],
      currency: 'USD',
      createdDaysAgo: 5,
    })
    const result = run([...history(8, 2), noAmount, dollars])
    expect(
      result.items.every((item) => item.amountMinor === null && item.expectedMinor === null),
    ).toBe(true)
    expect(result.totals).toMatchObject({ weightedMinor: null, withoutAmount: 2 })
    expect(result.limitations).toEqual(['AMOUNT_UNKNOWN', 'CURRENCY_MISMATCH'])
  })

  it('ignores old closed deals, deleted records and unknown connections', () => {
    const old = Array.from({ length: 10 }, () =>
      deal({
        stage: 'offer',
        state: 'lost',
        path: ['new', 'offer'],
        closedDaysAgo: DEAL_FORECAST_LIMITS.historyDays + 1,
      }),
    )
    const removed = { ...deal({ stage: 'offer', state: 'qualified' }), deleted: true }
    const foreign = { ...deal({ stage: 'offer', state: 'qualified' }), connectionId: 'other' }
    const open = deal({ stage: 'offer', state: 'qualified' })
    const result = run([...old, removed, foreign, open])
    expect(result.items.map((item) => item.recordId)).toEqual([open.id])
    expect(result.items[0]!.probability).toBeNull()
  })
})
