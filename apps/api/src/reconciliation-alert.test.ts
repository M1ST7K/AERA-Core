import type { WorkspaceAnalysis } from '@aera/semantic-layer'
import { describe, expect, it } from 'vitest'
import { composeSignalAlert, isBusinessSignal, signalAlertKey } from './telegram-text'

type Insight = WorkspaceAnalysis['insights'][number]

const gap = (params: Partial<Insight['params']> = {}): Insight => ({
  id: 'SOURCE_RECONCILIATION_GAP:2026-08-31T21:00:00.000Z',
  type: 'SOURCE_RECONCILIATION_GAP',
  severity: 'critical',
  trust: 'DERIVED',
  titleKey: 'insight.sourceReconciliationGap',
  params: {
    measure: 'verified_revenue',
    from: 'crm',
    to: 'accounting',
    fromValue: 12_500_000,
    toValue: 9_000_000,
    unit: 'money',
    currency: 'RUB',
    percent: 28,
    threshold: 20,
    periodFrom: '2026-09-01',
    periodTo: '2026-09-30',
    sources: 'CRM <main>, Учёт',
    freshnessHours: 3,
    incomplete: 0,
    gaps: 1,
    ...params,
  },
  magnitude: 0.28,
  evidence: [],
  period: { from: '2026-08-31T21:00:00.000Z', to: '2026-09-30T21:00:00.000Z' },
  comparisonPeriod: { from: '2026-08-31T21:00:00.000Z', to: '2026-09-30T21:00:00.000Z' },
  affected: [],
  nextView: 'data-quality',
  calculationVersion: 1,
})

describe('reconciliation alert in Telegram', () => {
  it('says what differs, between which sources, the values, gap, period and data age', () => {
    expect(isBusinessSignal(gap())).toBe(true)
    const text = composeSignalAlert('Компания', [gap()])
    expect(text).toContain('Источники расходятся за 01.09.2026–30.09.2026')
    expect(text).toContain('подтверждённые оплаты — CRM')
    expect(text).toMatch(/125\s000\s₽/)
    expect(text).toMatch(/учётная система 90\s000\s₽/)
    expect(text).toContain('(28%, порог 20%)')
    expect(text).toContain('Источники: CRM &lt;main&gt;, Учёт.')
    expect(text).toContain('Данные обновлены 3 ч назад.')
    expect(text).not.toContain('неполная')
    expect(composeSignalAlert('Company', [gap({ incomplete: 1 })], 'en')).toContain(
      'Some data is incomplete.',
    )
  })

  it('is keyed by its business period, so a persisting gap is not re-sent every day', () => {
    expect(signalAlertKey(gap(), '2026-10-10')).toBe(signalAlertKey(gap(), '2026-10-11'))
    expect(
      signalAlertKey(
        { ...gap(), id: 'SOURCE_RECONCILIATION_GAP:2026-09-30T21:00:00.000Z' },
        '2026-11-10',
      ),
    ).not.toBe(signalAlertKey(gap(), '2026-10-10'))
    const daily = { ...gap(), type: 'REVENUE_DROP' as const, id: 'REVENUE_DROP:x' }
    expect(signalAlertKey(daily, '2026-10-10')).not.toBe(signalAlertKey(daily, '2026-10-11'))
  })
})
