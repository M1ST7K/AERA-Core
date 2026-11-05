import type { MetricFact } from '@aera/metrics'
import type * as SemanticLayer from '@aera/semantic-layer'
import type { WorkspaceAnalysis } from '@aera/semantic-layer'
import { describe, expect, it, vi } from 'vitest'
import { interpretQuestion } from './telegram-text'

/** Facts are supplied per period; everything else in the analysis is the real shape it reads. */
const facts = new WeakMap<object, MetricFact[]>()
vi.mock('@aera/semantic-layer', async (original) => ({
  ...(await original<typeof SemanticLayer>()),
  explainMetric: (_key: string, analysis: object) => ({ facts: facts.get(analysis) ?? [] }),
}))

const { investigateRevenue, investigationText, MAX_GROUPS_PER_DIMENSION } =
  await import('./revenue-investigation')

const CURRENT = { from: '2026-10-06T00:00:00.000Z', to: '2026-11-05T00:00:00.000Z' }
const PREVIOUS = { from: '2026-09-06T00:00:00.000Z', to: '2026-10-06T00:00:00.000Z' }

let seq = 0
function pay(
  amountMinor: number | null,
  channel: string,
  at = '2026-10-20T10:00:00.000Z',
  connectionId = 'conn_crm',
): MetricFact {
  seq += 1
  return {
    id: `pay_${seq}`,
    kind: 'payment',
    canonicalType: 'payment',
    provider: 'crm',
    occurredAt: at,
    connectionId,
    providerEntityType: 'payment',
    providerEntityId: String(seq),
    label: null,
    state: null,
    amountMinor,
    sign: 1,
    channel,
  }
}
const many = (n: number, amount: number, channel: string) =>
  Array.from({ length: n }, () => pay(amount, channel))

type Metric = { value: number | null; trust?: string }
function analysis(input: {
  current: MetricFact[]
  previous: MetricFact[]
  revenue: [number | null, number | null]
  completed: [number | null, number | null]
  check: [number | null, number | null]
  staff?: Record<string, string>
}): WorkspaceAnalysis {
  const metric = (m: Metric) => ({ value: m.value, unit: 'money', trust: m.trust ?? 'VERIFIED' })
  const side = (i: 0 | 1, period: typeof CURRENT) => {
    const value = {
      period,
      metrics: {
        verified_paid_revenue: metric({ value: input.revenue[i] }),
        completed_outcomes: { value: input.completed[i], unit: 'count', trust: 'VERIFIED' },
        avg_verified_revenue_per_completed: metric({ value: input.check[i] }),
      },
    }
    facts.set(value, i === 0 ? input.current : input.previous)
    return value
  }
  const records = Object.entries(input.staff ?? {}).map(([id, staff]) => ({
    id,
    relations: { staff: { providerEntityId: staff } },
  }))
  return {
    workspace: { id: 'ws_a', baseCurrency: 'RUB', timezone: 'Europe/Moscow' },
    connections: [{ id: 'conn_crm', displayName: 'amoCRM' }],
    current: side(0, CURRENT),
    comparison: side(1, PREVIOUS),
    input: { records },
  } as unknown as WorkspaceAnalysis
}

describe('«почему упала выручка» drilldown', () => {
  it('a channel losing deals: volume effect, the channel carries the drop', () => {
    const before = [...many(10, 1_000_000, 'yandex_direct'), ...many(5, 1_000_000, 'seo')]
    const after = [...many(4, 1_000_000, 'yandex_direct'), ...many(5, 1_000_000, 'seo')]
    const dto = investigateRevenue(
      analysis({
        current: after,
        previous: before,
        revenue: [9_000_000, 15_000_000],
        completed: [9, 15],
        check: [1_000_000, 1_000_000],
      }),
      { sources: [] },
    )
    expect(dto.causality).toBe('not_established')
    expect(dto.direction).toBe('down')
    expect(dto.total.deltaMinor).toBe(-6_000_000)
    expect(dto.decomposition).toMatchObject({
      volumeEffectMinor: -6_000_000,
      checkEffectMinor: 0,
      residualMinor: 0,
    })
    const channel = dto.drivers.filter((d) => d.dimension === 'channel')
    expect(channel).toEqual([
      expect.objectContaining({ key: 'yandex_direct', deltaMinor: -6_000_000, shareOfChange: 1 }),
    ])
    expect(dto.hypotheses[0]).toMatchObject({ claim: 'contribution', deltaMinor: -6_000_000 })
    expect(dto.hypotheses.map((h) => h.code)).toEqual(
      expect.arrayContaining(['VOLUME_DECLINE', 'CHANNEL_DECLINE', 'SOURCE_DECLINE']),
    )
    expect(dto.hypotheses.map((h) => h.code)).not.toContain('AVERAGE_CHECK_DECLINE')
    expect(dto.nextActions.map((a) => a.code)).toEqual(
      expect.arrayContaining(['REVIEW_FUNNEL', 'REVIEW_CHANNEL']),
    )
    const path = new URL(channel[0]!.drilldownPath, 'https://api.test')
    expect(path.pathname).toBe(
      '/v1/workspaces/ws_a/analytics/metrics/verified_paid_revenue/records',
    )
    expect(Object.fromEntries(path.searchParams)).toEqual({
      from: CURRENT.from,
      to: CURRENT.to,
      channel: 'yandex_direct',
      groupBy: 'channel',
    })
  })

  it('the same deals at a lower average check: check effect, not a channel story', () => {
    const dto = investigateRevenue(
      analysis({
        current: many(10, 600_000, 'yandex_direct'),
        previous: many(10, 1_000_000, 'yandex_direct'),
        revenue: [6_000_000, 10_000_000],
        completed: [10, 10],
        check: [600_000, 1_000_000],
      }),
      { sources: [] },
    )
    expect(dto.decomposition).toMatchObject({ volumeEffectMinor: 0, checkEffectMinor: -4_000_000 })
    expect(dto.hypotheses[0]?.code).toBe('AVERAGE_CHECK_DECLINE')
    expect(dto.hypotheses.map((h) => h.code)).not.toContain('VOLUME_DECLINE')
    expect(dto.nextActions[0]?.code).toBe('REVIEW_AVERAGE_CHECK')
  })

  it('missing data is unavailable, never zero, and asks to connect payments', () => {
    const none = investigateRevenue(
      analysis({
        current: [],
        previous: [],
        revenue: [null, null],
        completed: [null, null],
        check: [null, null],
      }),
      { sources: [] },
    )
    expect(none.direction).toBe('unknown')
    expect(none.total).toMatchObject({
      currentMinor: null,
      comparisonMinor: null,
      deltaMinor: null,
    })
    expect(none.decomposition.volumeEffectMinor).toBeNull()
    expect(none.drivers).toEqual([])
    expect(none.limitations).toEqual(
      expect.arrayContaining(['REVENUE_UNAVAILABLE', 'COMPARISON_UNAVAILABLE']),
    )
    expect(none.nextActions.map((a) => a.code)).toContain('CONNECT_PAYMENTS')
    expect(investigationText(none, 30, 'ru')).toContain('—')

    const noHistory = investigateRevenue(
      analysis({
        current: many(3, 100_000, 'seo'),
        previous: [],
        revenue: [300_000, null],
        completed: [3, null],
        check: [100_000, null],
      }),
      { sources: [] },
    )
    expect(noHistory.total.deltaMinor).toBeNull()
    expect(noHistory.drivers).toEqual([])
    expect(noHistory.limitations).toContain('COMPARISON_UNAVAILABLE')
  })

  it('contradictory slices: a growing channel is an offset, unknown amounts and thin attribution are flagged', () => {
    const before = [...many(10, 100_000, 'unattributed'), ...many(1, 100_000, 'vk_ads')]
    const after = [
      ...many(4, 100_000, 'unattributed'),
      ...many(3, 100_000, 'vk_ads'),
      pay(null, 'unattributed'),
    ]
    const dto = investigateRevenue(
      analysis({
        current: after,
        previous: before,
        revenue: [700_000, 1_100_000],
        completed: [8, 11],
        check: [87_500, 100_000],
        staff: { [after[0]!.id]: 'staff_1' },
      }),
      { sources: [] },
    )
    expect(dto.direction).toBe('down')
    expect(dto.drivers.some((d) => d.key === 'vk_ads')).toBe(false)
    expect(dto.coverage.unknownAmountRows).toBe(1)
    expect(dto.coverage.channel).toBeCloseTo(300_000 / 700_000)
    expect(dto.limitations).toEqual(
      expect.arrayContaining(['UNKNOWN_AMOUNTS', 'LOW_CHANNEL_COVERAGE', 'LOW_OWNER_COVERAGE']),
    )
    expect(dto.nextActions.map((a) => a.code)).toContain('CHECK_ATTRIBUTION')
    expect(dto.decomposition.residualMinor).toBe(
      dto.total.deltaMinor! -
        dto.decomposition.volumeEffectMinor! -
        dto.decomposition.checkEffectMinor!,
    )
    const text = investigationText(dto, 30, 'ru')
    expect(text).toContain('не доказанная причина')
    expect(text).not.toMatch(/<script/i)
  })

  it('bounds cardinality and escapes slice names in the Telegram text', () => {
    const before = Array.from({ length: MAX_GROUPS_PER_DIMENSION + 10 }, (_, i) =>
      pay(200_000, `c${i}`),
    )
    const after = before.map((f) => ({ ...f, id: `${f.id}_n`, amountMinor: 100_000 }))
    after[0] = { ...after[0]!, channel: '<b>x</b>' }
    const dto = investigateRevenue(
      analysis({
        current: after,
        previous: before,
        revenue: [6_000_000, 12_000_000],
        completed: [60, 60],
        check: [100_000, 200_000],
      }),
      { sources: [] },
    )
    expect(dto.limitations).toContain('GROUPS_TRUNCATED')
    for (const dimension of ['channel', 'source', 'owner'])
      expect(dto.drivers.filter((d) => d.dimension === dimension).length).toBeLessThanOrEqual(3)
    expect(investigationText(dto, 30, 'en')).not.toContain('<b>x</b>')
  })
})

describe('question routing', () => {
  it('a why-question about revenue is an investigation; other why-questions stay a digest', () => {
    expect(interpretQuestion('Почему упала выручка за месяц?')).toEqual({
      kind: 'investigation',
      days: 30,
    })
    expect(interpretQuestion('why did revenue drop this week')).toMatchObject({
      kind: 'investigation',
    })
    expect(interpretQuestion('почему меньше сделок')).toMatchObject({ kind: 'changes' })
    expect(interpretQuestion('сколько выручки за неделю')).toMatchObject({ kind: 'metric' })
  })
})
