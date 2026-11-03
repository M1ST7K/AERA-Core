import { describe, expect, it } from 'vitest'
import {
  aiQuotaWarning,
  aiSpendCostMinor,
  NO_AI_UNIT_PRICES,
  parseAiUnitPrice,
  summarizeAiSpend,
  type AiSpendTotals,
  type AiUnitPrices,
} from './ai-spend'
import { aiRequestUsage, OPERATOR_UNLIMITED } from './billing'

const prices: AiUnitPrices = {
  currency: 'RUB',
  llmInputPer1kTokensMinor: 50,
  llmOutputPer1kTokensMinor: 150,
  sttPerMinuteMinor: 120,
}
const totals = (patch: Partial<AiSpendTotals> & Pick<AiSpendTotals, 'kind'>): AiSpendTotals => ({
  count: 1,
  subjects: 1,
  promptTokens: 0,
  completionTokens: 0,
  audioMs: 0,
  unmeasured: 0,
  ...patch,
})
const usage = (used: number, limit: number) =>
  aiRequestUsage({
    used,
    limit,
    periodStart: '2026-10-01T00:00:00.000Z',
    periodEnd: '2026-11-01T00:00:00.000Z',
  })

describe('AI spend cost', () => {
  it('prices tokens and audio minutes in kopecks', () => {
    expect(
      aiSpendCostMinor(totals({ kind: 'ask', promptTokens: 2000, completionTokens: 1000 }), prices),
    ).toBe(250)
    expect(aiSpendCostMinor(totals({ kind: 'call_transcription', audioMs: 90_000 }), prices)).toBe(
      180,
    )
  })

  it('is unknown, never zero, without a price or a reported volume', () => {
    expect(aiSpendCostMinor(totals({ kind: 'ask', promptTokens: 10 }), NO_AI_UNIT_PRICES)).toBe(
      null,
    )
    expect(
      aiSpendCostMinor(totals({ kind: 'call_transcription', audioMs: 1, unmeasured: 1 }), prices),
    ).toBeNull()
    expect(aiSpendCostMinor(totals({ kind: 'ask', count: 0 }), NO_AI_UNIT_PRICES)).toBe(0)
  })

  it('sums kinds and averages a call over distinct calls, including retried attempts', () => {
    const calls = [
      totals({ kind: 'call_transcription', count: 3, subjects: 2, audioMs: 120_000 }),
      totals({ kind: 'call_analysis', count: 3, promptTokens: 3000, completionTokens: 1000 }),
    ]
    const summary = summarizeAiSpend(
      [totals({ kind: 'ask', count: 3, promptTokens: 1000, completionTokens: 1000 }), ...calls],
      prices,
      calls,
    )
    expect(summary.pricesConfigured).toBe(true)
    expect(summary.kinds.map((item) => item.costMinor)).toEqual([200, 240, 300, 0])
    expect(summary.totalCostMinor).toBe(740)
    expect(summary.callAnalysis).toEqual({ calls: 2, averageCostMinor: 270 })
  })

  it('reports no total when one kind is unknown and lists every kind', () => {
    const recognised = [totals({ kind: 'call_transcription', audioMs: 60_000 })]
    const summary = summarizeAiSpend(recognised, { ...prices, sttPerMinuteMinor: null }, recognised)
    expect(summary.kinds.map((item) => item.kind)).toEqual([
      'ask',
      'call_transcription',
      'call_analysis',
      'ticket_classify',
    ])
    expect(summary.totalCostMinor).toBeNull()
    expect(summary.pricesConfigured).toBe(false)
    expect(summary.callAnalysis).toEqual({ calls: 1, averageCostMinor: null })
  })

  it('parses operator prices strictly', () => {
    expect(parseAiUnitPrice('X', undefined)).toBeNull()
    expect(parseAiUnitPrice('X', ' ')).toBeNull()
    expect(parseAiUnitPrice('X', '12.5')).toBe(12.5)
    expect(() => parseAiUnitPrice('X', '-1')).toThrow('X')
    expect(() => parseAiUnitPrice('X', '1,5')).toThrow('X')
  })
})

describe('AI quota warning', () => {
  it('warns at 80% and when nothing is left, never for operators', () => {
    expect(aiQuotaWarning(usage(399, 500))).toBeNull()
    expect(aiQuotaWarning(usage(400, 500))).toBe('near')
    expect(aiQuotaWarning(usage(500, 500))).toBe('reached')
    expect(aiQuotaWarning(usage(12, 15))).toBe('near')
    expect(aiQuotaWarning(usage(10, OPERATOR_UNLIMITED))).toBeNull()
  })
})
