import { describe, expect, it } from 'vitest'
import { computeDealCycle, DEFAULT_DEAL_CYCLE_POLICY, parseDealCyclePolicy } from './deal-cycle'
import type { CanonicalRecord, FunnelStageTransition } from './records'

const NOW = new Date('2026-11-06T12:00:00.000Z')
const ago = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString()
const step = (
  stageId: string,
  days: number,
  evidence: FunnelStageTransition['evidence'] = 'provider',
): FunnelStageTransition => ({ pipelineId: 'p', stageId, observedAt: ago(days), evidence })

function deal(
  id: string,
  input: {
    createdDaysAgo: number
    history: FunnelStageTransition[]
    state: CanonicalRecord['state'] & string
    owner?: string
  },
): CanonicalRecord {
  const last = input.history.at(-1)!
  return {
    id,
    workspaceId: 'ws',
    connectionId: 'crm',
    canonicalType: 'opportunity',
    source: { providerEntityType: 'deals', providerEntityId: id },
    state: input.state,
    mappingVersion: 1,
    attributes: {
      funnelStage: { pipelineId: 'p', stageId: last.stageId, observedAt: last.observedAt },
      stageHistory: input.history,
    },
    relations: input.owner
      ? { staff: { providerEntityType: 'staff', providerEntityId: input.owner } }
      : {},
    identifiers: [],
    crossReferences: [],
    presentFields: [],
    occurredAt: ago(input.createdDaysAgo),
    // A sync rewrite yesterday must not move any cycle.
    updatedAt: ago(1),
    deleted: false,
    provenance: { provider: 'test', connectorVersion: '1' },
  }
}

const records = [
  // Won in the period: created 20 d ago, won 10 d ago = 10 days.
  deal('a', {
    createdDaysAgo: 20,
    history: [step('NEW', 20), step('WON', 10)],
    state: 'completed',
    owner: 'm1',
  }),
  // Won in the period: 4 days, AERA only observed the win.
  deal('b', {
    createdDaysAgo: 9,
    history: [step('NEW', 9), step('WON', 5, 'observed')],
    state: 'completed',
    owner: 'm2',
  }),
  // Won in the previous period: 20 days.
  deal('c', {
    createdDaysAgo: 60,
    history: [step('NEW', 60), step('WON', 40)],
    state: 'completed',
    owner: 'm1',
  }),
  // Open: not counted.
  deal('d', { createdDaysAgo: 5, history: [step('NEW', 5)], state: 'qualified' }),
  // Won but the source gave no dated transition: cannot be measured.
  {
    ...deal('e', { createdDaysAgo: 3, history: [step('WON', 3)], state: 'completed' }),
    attributes: { funnelStage: { pipelineId: 'p', stageId: 'WON', observedAt: ago(3) } },
  },
]

describe('deal cycle', () => {
  it('measures creation → won from stage history, by channel and owner', () => {
    const report = computeDealCycle({
      records,
      policy: DEFAULT_DEAL_CYCLE_POLICY,
      channelOf: (id) => (id === 'a' ? 'yandex' : null),
      now: NOW,
      days: 30,
    })
    expect(report.current).toEqual({ deals: 2, medianDays: 7, averageDays: 7, approximate: true })
    expect(report.previous).toMatchObject({ deals: 1, medianDays: 20 })
    expect(report.byOwner.map((row) => [row.key, row.medianDays])).toEqual([
      ['m1', 10],
      ['m2', 4],
    ])
    expect(report.byChannel.map((row) => [row.key, row.deals])).toEqual([
      ['yandex', 1],
      [null, 1],
    ])
    // Deal "e" is won but has no stage history: it cannot be dated, so it is not counted.
    expect(report.withoutDates).toBe(1)
  })

  it('measures between two chosen stages and is null without a sample', () => {
    const between = computeDealCycle({
      records: [
        deal('x', {
          createdDaysAgo: 30,
          history: [step('NEW', 30), step('KP', 12), step('INVOICE', 9), step('WON', 2)],
          state: 'completed',
        }),
      ],
      policy: { version: 1, rules: [{ pipelineId: 'p', fromStageId: 'KP', toStageId: 'INVOICE' }] },
      now: NOW,
      days: 30,
    })
    expect(between.current.medianDays).toBe(3)
    const empty = computeDealCycle({
      records: [],
      policy: DEFAULT_DEAL_CYCLE_POLICY,
      now: NOW,
      days: 30,
    })
    expect(empty.current).toEqual({
      deals: 0,
      medianDays: null,
      averageDays: null,
      approximate: false,
    })
  })

  it('validates the policy', () => {
    expect(parseDealCyclePolicy({})).toEqual(DEFAULT_DEAL_CYCLE_POLICY)
    expect(
      parseDealCyclePolicy({ rules: [{ pipelineId: 'p', fromStageId: 'A', toStageId: 'A' }] }),
    ).toBeNull()
    expect(parseDealCyclePolicy({ rules: [{ pipelineId: 'p' }, { pipelineId: 'p' }] })).toBeNull()
  })

  it('ends on the lost or any closing stage (won/lost stages)', () => {
    const closing = [
      deal('w', {
        createdDaysAgo: 10,
        history: [step('NEW', 10), step('KP', 8), step('WON', 2)],
        state: 'completed',
        owner: 'm1',
      }),
      deal('l', {
        createdDaysAgo: 12,
        history: [step('NEW', 12), step('KP', 6), step('LOST', 1)],
        state: 'lost',
        owner: 'm2',
      }),
    ]
    const run = (toStageId: string) =>
      computeDealCycle({
        records: closing,
        policy: { version: 1, rules: [{ pipelineId: 'p', fromStageId: 'KP', toStageId }] },
        now: NOW,
        days: 30,
      })
    expect(run('@lost').current).toMatchObject({ deals: 1, medianDays: 5 })
    expect(run('@won').current).toMatchObject({ deals: 1, medianDays: 6 })
    const closed = run('@closed')
    expect(closed.current.deals).toBe(2)
    expect(closed.byOwner.map((row) => [row.key, row.medianDays])).toEqual([
      ['m1', 6],
      ['m2', 5],
    ])
    expect(
      parseDealCyclePolicy({ rules: [{ pipelineId: 'p', fromStageId: 'KP', toStageId: '@lost' }] }),
    ).not.toBeNull()
    expect(parseDealCyclePolicy({ rules: [{ pipelineId: 'p', toStageId: '@maybe' }] })).toBeNull()
  })
})
