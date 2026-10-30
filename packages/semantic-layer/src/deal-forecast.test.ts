import { defineCapabilities, type CanonicalRecord, type Connection } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import type { IdentityGraph } from '@aera/identity'
import { readFileSync } from 'node:fs'
import {
  DEAL_FORECAST_LIMITS,
  DEAL_FORECAST_METRICS,
  dealForecastWorkspace,
  forecastDeals,
  linkedDuplicates,
} from './deal-forecast'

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
        createdDaysAgo: DEAL_FORECAST_LIMITS.historyDays + 30,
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

  it('dates closure by evidence, not by a creation time reported as the update time', () => {
    // Created long ago, closed yesterday by the provider's own stage history: still history.
    const lateWins = Array.from({ length: 10 }, () => {
      const record = deal({
        stage: 'contract',
        state: 'completed',
        path: ['new', 'offer', 'contract'],
        createdDaysAgo: 400,
        closedDaysAgo: 400,
      })
      const history = record.attributes.stageHistory!.map((item, index, all) =>
        index === all.length - 1
          ? { ...item, evidence: 'provider' as const, observedAt: daysAgo(1) }
          : item,
      )
      return {
        ...record,
        attributes: { ...record.attributes, stageHistory: history, funnelStage: history.at(-1)! },
      }
    })
    // Imported wins whose update time equals creation: no cycle length, so no age penalty.
    const imported = Array.from({ length: 5 }, () =>
      deal({
        stage: 'contract',
        state: 'completed',
        path: ['new', 'offer', 'contract'],
        createdDaysAgo: 3,
        closedDaysAgo: 3,
      }),
    )
    const open = deal({
      stage: 'offer',
      state: 'qualified',
      path: ['new', 'offer'],
      createdDaysAgo: 30,
    })
    const result = run([...lateWins, ...imported, open])
    const item = result.items[0]!
    expect(item.factors.map((factor) => factor.code)).toEqual(['stage_win_rate'])
    expect(item.factors[0]).toMatchObject({ closed: 15, won: 15 })
  })

  it('credits a closed deal only to the stages of the pipeline it closed in', () => {
    const moved = Array.from({ length: 10 }, () => {
      const record = deal({
        stage: 'contract',
        state: 'completed',
        path: ['new', 'offer', 'contract'],
      })
      const history = record.attributes.stageHistory!.map((item, index) =>
        index < 2 ? { ...item, pipelineId: 'a' } : { ...item, pipelineId: 'b' },
      )
      return {
        ...record,
        attributes: { ...record.attributes, stageHistory: history, funnelStage: history.at(-1)! },
      }
    })
    const open = deal({ stage: 'offer', state: 'qualified', path: ['new', 'offer'] })
    const inA = {
      ...open,
      attributes: {
        ...open.attributes,
        funnelStage: { ...open.attributes.funnelStage!, pipelineId: 'a' },
        stageHistory: open.attributes.stageHistory!.map((item) => ({ ...item, pipelineId: 'a' })),
      },
    }
    const result = run([...moved, inA])
    expect(result.items[0]).toMatchObject({ probability: null, category: 'pipeline' })
  })

  it('classifies the forecast: estimated, degraded by its source, unavailable without history', () => {
    const open = deal({
      stage: 'offer',
      state: 'qualified',
      path: ['new', 'offer'],
      createdDaysAgo: 5,
    })
    const healthy = run([...history(8, 2), open])
    expect(healthy.items[0]!.trust).toBe('ESTIMATED')
    expect(healthy.totals.weightedTrust).toBe('ESTIMATED')

    const degraded = forecastDeals({
      records: [...history(8, 2), open],
      connections: [{ ...connection, health: { status: 'degraded', errorCount: 1 } }],
      baseCurrency: 'RUB',
      now: NOW,
    })
    expect(degraded.items[0]!.trust).toBe('DEGRADED')
    expect(degraded.totals.weightedTrust).toBe('DEGRADED')

    const partial = run([
      ...history(8, 2),
      open,
      deal({ stage: 'offer', state: 'qualified', amount: null }),
    ])
    expect(partial.totals.weightedTrust).toBe('DEGRADED')

    const none = run([open])
    expect(none.items[0]!.trust).toBe('UNAVAILABLE')
    expect(none.totals).toMatchObject({ weightedMinor: null, weightedTrust: 'UNAVAILABLE' })
  })
})

describe('history without transitions and linked copies', () => {
  it('uses a stage rate only when transitions are known, else the pipeline rate', () => {
    // An initial import: wins sit at their final stage, losses at an ordinary one.
    const wins = Array.from({ length: 90 }, () => deal({ stage: 'contract', state: 'completed' }))
    const losses = Array.from({ length: 10 }, () => deal({ stage: 'offer', state: 'lost' }))
    const open = deal({ stage: 'offer', state: 'qualified', createdDaysAgo: 5 })
    const result = run([...wins, ...losses, open])
    expect(result.limitations).toContain('STAGE_HISTORY_UNAVAILABLE')
    // (90 + 1) / (100 + 2) ≈ 0.89, not the 8 % of the ten losses at «offer».
    expect(result.items[0]).toMatchObject({ probability: 0.89 })
    expect(result.items[0]!.factors[0]!.code).toBe('pipeline_win_rate')
  })

  it('keeps linked copies as history but forecasts each deal once', () => {
    const past = history(8, 2)
    const mirroredOpen = deal({ stage: 'offer', state: 'qualified', path: ['new', 'offer'] })
    const own = deal({
      stage: 'offer',
      state: 'qualified',
      path: ['new', 'offer'],
      createdDaysAgo: 5,
    })
    // Every closed deal and one open deal are mirrored in an authoritative system.
    const duplicates = new Set([...past, mirroredOpen].map((record) => record.id))
    const result = forecastDeals({
      records: [...past, mirroredOpen, own],
      connections: [connection],
      baseCurrency: 'RUB',
      now: NOW,
      duplicates,
    })
    expect(result.items.map((item) => item.recordId)).toEqual([own.id])
    expect(result.items[0]).toMatchObject({ probability: 0.75 })
  })

  it('lets neither a disconnected source forecast nor decide the linked copy', async () => {
    const erp = {
      ...connection,
      id: 'erp',
      displayName: 'ERP',
      health: { status: 'disconnected' },
    } as unknown as Connection
    const crmCopy = {
      ...deal({ stage: 'offer', state: 'qualified', path: ['new', 'offer'] }),
      crossReferences: [{ field: 'erp_ref', value: 'E-1' }],
    }
    const erpCopy = {
      ...deal({ stage: 'contract', state: 'completed' }),
      connectionId: 'erp',
      source: { providerEntityType: 'deal', providerEntityId: 'E-1' },
    }
    const repo = {
      workspaceId: 'ws',
      getWorkspace: async () => ({ baseCurrency: 'RUB' }),
      listConnections: async () => [connection, erp],
      listRecords: async () => [...history(8, 2), crmCopy, erpCopy],
      listLinkRules: async () => [
        {
          id: 'link',
          workspaceId: 'ws',
          fromConnectionId: 'crm',
          field: 'erp_ref',
          toConnectionId: 'erp',
          toProviderEntityType: 'deal',
          method: 'exact_external_id',
        },
      ],
      listPaymentDecisions: async () => [],
      getAuthority: async () => ({
        workspaceId: 'ws',
        version: 1,
        order: { outcome_state: ['erp', 'crm'] },
        confirmed: true,
      }),
    }
    const result = await dealForecastWorkspace(repo as never, { now: NOW })
    expect(result.items.map((item) => item.recordId)).toEqual([crmCopy.id])
  })

  it('registers every forecast metric in the documented catalog', () => {
    const catalog = readFileSync(
      new URL('../../../docs/metrics/catalog.md', import.meta.url),
      'utf8',
    )
    for (const metric of DEAL_FORECAST_METRICS) expect(catalog).toContain(`\`${metric.key}\``)
  })
})

describe('linkedDuplicates', () => {
  const policy = {
    workspaceId: 'ws',
    version: 1,
    order: { outcome_state: ['erp', 'crm'] },
    confirmed: true,
  } as never
  const graphOf = (...clusters: CanonicalRecord[][]) =>
    ({
      clusters: clusters.map((members, i) => ({ id: `oc_${i}`, members })),
    }) as unknown as IdentityGraph

  it('keeps the authoritative copy, so a stale open copy of a closed deal drops out', () => {
    const open = deal({ stage: 'offer', state: 'qualified' })
    const closed = { ...deal({ stage: 'contract', state: 'completed' }), connectionId: 'erp' }
    const single = deal({ stage: 'offer', state: 'qualified' })
    const dropped = linkedDuplicates(graphOf([open, closed], [single]), policy)
    expect([...dropped]).toEqual([open.id])
  })

  it('counts a deal mirrored twice once', () => {
    const crm = deal({ stage: 'offer', state: 'qualified' })
    const erp = { ...deal({ stage: 'offer', state: 'qualified' }), connectionId: 'erp' }
    expect([...linkedDuplicates(graphOf([crm, erp]), policy)]).toEqual([crm.id])
  })
})
