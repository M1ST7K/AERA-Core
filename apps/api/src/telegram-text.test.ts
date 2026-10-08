import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { analyzeWorkspace, defaultPeriods, selectHomeKpis } from '@aera/semantic-layer'
import { beforeAll, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import {
  answerChanges,
  answerMetric,
  composeDigest,
  composeSignalAlert,
  composeSources,
  describeInsight,
  formatChange,
  formatValue,
  interpretQuestion,
  comparisonLabel,
  dataProblems,
  dataState,
  periodLabel,
  presentInsight,
  presentMetric,
  windowFor,
} from './telegram-text'

type Analysis = Awaited<ReturnType<typeof analyzeWorkspace>>
let analysis: Analysis

beforeAll(async () => {
  const now = new Date()
  const api = await bootstrapDemoApi({ now: () => now })
  const repo = await api.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
  analysis = await analyzeWorkspace(repo, { ...defaultPeriods(now, 30), now })
})

describe('telegram: formatting', () => {
  it('formats money from minor units', () => {
    expect(formatValue({ value: 138_370_000, unit: 'money', currency: 'RUB' })).toBe('1,4 млн ₽')
    expect(formatValue({ value: 4_850_000, unit: 'money', currency: 'RUB' })).toMatch(/^48\s500 ₽$/)
    expect(formatValue({ value: null, unit: 'money', currency: 'RUB' })).toBe('—')
    expect(formatValue({ value: 0.511, unit: 'ratio' })).toBe('51,1%')
  })

  it('shows ratio changes in percentage points and counts relatively', () => {
    expect(formatChange({ value: 0.31, unit: 'ratio' }, { value: 0.4 })).toBe('−9 п.п.')
    expect(formatChange({ value: 88, unit: 'count' }, { value: 100 })).toBe('−12%')
    expect(formatChange({ value: 5, unit: 'count' }, { value: 0 })).toBeNull()
    expect(formatChange({ value: 5, unit: 'count' }, { value: null })).toBeNull()
  })
})

describe('telegram: questions', () => {
  it.each([
    ['Сколько сделок за месяц?', 'completed_outcomes', 30],
    ['что с конверсией', 'lead_to_completed_rate', 7],
    ['Выручка за 14 дней', 'revenue', 14],
    ['сколько заявок вчера', 'new_intents', 1],
    ['какой средний чек за квартал', 'avg_verified_revenue_per_completed', 90],
    ['сколько проигранных сделок', 'lost_outcomes', 7],
    ['сколько человек оставили заявки', 'new_intents', 7],
    ['сколько сделок в amoCRM', 'completed_outcomes', 7],
    ['конверсия за 2 недели', 'lead_to_completed_rate', 14],
    ['сделки за 3 месяца', 'completed_outcomes', 90],
    ['выручка за полгода', 'revenue', 182],
    ['у нас 130 клиентов?', 'customers', 7],
  ])('%s → %s for %i days', (text, metric, days) => {
    expect(interpretQuestion(text)).toMatchObject({ kind: 'metric', metric, days })
  })

  it('routes "what changed" and data-source questions', () => {
    expect(interpretQuestion('Что изменилось за неделю?')).toMatchObject({
      kind: 'changes',
      days: 7,
    })
    expect(interpretQuestion('почему упали продажи')).toMatchObject({ kind: 'changes' })
    expect(interpretQuestion('amoCRM синхронизируется?')).toEqual({ kind: 'sources' })
  })

  it('admits what it does not understand instead of guessing', () => {
    expect(interpretQuestion('расскажи анекдот')).toBeNull()
  })

  it('answers with the number, its change, how it is calculated and trust', () => {
    const intent = interpretQuestion('сколько сделок за месяц')!
    if (intent.kind !== 'metric') throw new Error('expected metric intent')
    const reply = answerMetric(analysis, intent, 30)
    expect(reply).toContain('Завершённые сделки за 30 дней')
    expect(reply).toContain('Как посчитано:')
    expect(reply).toContain('Надёжность:')
  })

  it('says why a number is unavailable', () => {
    const unavailable = {
      ...analysis,
      current: {
        ...analysis.current,
        metrics: {
          ...analysis.current.metrics,
          cancellation_rate: {
            ...analysis.current.metrics.cancellation_rate,
            value: null,
            availability: 'unavailable' as const,
            unavailableReason: 'AWAITING_FIRST_SYNC' as const,
          },
        },
      },
    }
    const reply = answerMetric(
      unavailable,
      { kind: 'metric', metric: 'cancellation_rate', days: 7 },
      7,
    )
    expect(reply).toContain('Не могу ответить: ждём первую синхронизацию.')
  })

  it('never substitutes CRM deal value for paid revenue', () => {
    const crmOnly = {
      ...analysis,
      current: {
        ...analysis.current,
        metrics: {
          ...analysis.current.metrics,
          verified_paid_revenue: {
            ...analysis.current.metrics.verified_paid_revenue,
            value: null,
            availability: 'unavailable' as const,
            unavailableReason: 'SOURCE_NOT_CONNECTED' as const,
          },
          committed_revenue: { ...analysis.current.metrics.committed_revenue, value: 1_250_000_00 },
        },
      },
    }
    const reply = answerMetric(crmOnly, { kind: 'metric', metric: 'revenue', days: 30 }, 30)
    expect(reply).toContain('<b>Оплаченная выручка за 30 дней</b>')
    expect(reply).toContain('Не могу ответить: нет подключённого источника')
    expect(reply).toContain('а не подтверждённые оплаты')
  })

  it('labels the window actually analysed when history is shorter than asked', () => {
    const reply = answerMetric(
      analysis,
      { kind: 'metric', metric: 'completed_outcomes', days: 365 },
      30,
    )
    expect(reply).toContain('за 30 дней')
    expect(reply).not.toContain('365')
    expect(windowFor(new Date('2026-10-08T00:00:00Z'), 365, 30).days).toBe(30)
    expect(periodLabel(1)).toBe('за последние сутки')
    expect(periodLabel(21)).toBe('за 21 день')
    expect(periodLabel(14)).toBe('за 14 дней')
  })
})

describe('telegram: digest and alerts', () => {
  it('leads with what changed, then numbers, then data state', () => {
    const text = composeDigest(analysis, {
      kpis: selectHomeKpis(analysis.connections),
      periodLabel: 'Последние 30 дней',
    })
    const order = ['<b>Главное</b>', '<b>Показатели</b>']
    expect(text.indexOf(order[0]!)).toBeLessThan(text.indexOf(order[1]!))
    expect(text).not.toMatch(/insight\.[a-zA-Z]/)
    expect(text).not.toMatch(/\b(healthy|action_required|rate_limited)\b/)
  })

  it('never prints raw message keys or statuses', () => {
    expect(answerChanges(analysis, 30)).not.toMatch(/insight\.[a-zA-Z]/)
    expect(composeSources(analysis.connections)).not.toMatch(/\b(healthy|degraded|syncing)\b/)
  })

  it('escapes provider-controlled text', () => {
    const insight = {
      ...analysis.insights[0]!,
      type: 'SOURCE_QUALITY_GAP' as const,
      params: { channel: '<script>', rate: 10, overall: 40 },
    }
    expect(describeInsight(insight)).toContain('&lt;script&gt;')
    expect(composeSignalAlert('A & B', [insight])).toContain('A &amp; B')
  })
})

describe('telegram: data problems vs business changes', () => {
  it('never lists stale data under "Главное" while claiming sources are fine', () => {
    const stale = {
      ...analysis.insights[0]!,
      type: 'CONNECTION_STALE' as const,
      severity: 'warning' as const,
      params: { connections: 'Онлайн-записи', count: 1 },
    }
    const healthy = analysis.connections.map((c) => ({
      ...c,
      health: { ...c.health, status: 'healthy' as const },
    }))
    const text = composeDigest(
      { ...analysis, connections: healthy, insights: [stale] },
      { kpis: [], periodLabel: 'За 7 дней' },
    )
    const main = text.slice(text.indexOf('<b>Главное</b>'), text.indexOf('<b>Показатели</b>'))
    expect(main).not.toContain('Данные устарели')
    expect(text).toContain('Онлайн-записи')
    expect(text).not.toContain('все источники в порядке')
  })
})

describe('telegram: review fixes', () => {
  it('shows evidence money in the workspace currency', () => {
    const insight = {
      ...analysis.insights[0]!,
      type: 'REVENUE_DROP' as const,
      evidence: [
        {
          metricKey: 'verified_paid_revenue',
          current: 120_000,
          comparison: 150_000,
          unit: 'money' as const,
        },
      ],
    }
    expect(presentInsight(insight, 'USD').detail).toMatch(/^Сейчас 1\s200 USD, было 1\s500 USD$/)
  })

  it('keeps a negligible change neutral', () => {
    const tiny = {
      ...analysis,
      current: {
        ...analysis.current,
        metrics: {
          ...analysis.current.metrics,
          lead_to_completed_rate: {
            ...analysis.current.metrics.lead_to_completed_rate,
            value: 0.2502,
          },
        },
      },
      comparison: {
        ...analysis.comparison,
        metrics: {
          ...analysis.comparison.metrics,
          lead_to_completed_rate: {
            ...analysis.comparison.metrics.lead_to_completed_rate,
            value: 0.25,
          },
        },
      },
    }
    expect(presentMetric('lead_to_completed_rate', tiny)).toMatchObject({
      changeText: 'без изменений',
      tone: 'neutral',
    })
  })

  it('reports one problem once and counts open data-quality issues', () => {
    const connection = {
      ...analysis.connections[0]!,
      displayName: 'amoCRM',
      health: { ...analysis.connections[0]!.health, status: 'degraded' as const },
    }
    const stale = {
      ...analysis.insights[0]!,
      type: 'CONNECTION_STALE' as const,
      params: { connections: 'amoCRM', count: 1 },
    }
    expect(dataProblems([connection], [stale])).toEqual(['amoCRM — работает с ошибками'])
    const healthy = { ...connection, health: { ...connection.health, status: 'healthy' as const } }
    const state = dataState([healthy], [], 2)
    expect(state.ok).toBe(false)
    expect(state.items).toEqual(['Критичных и высоких проблем качества данных: 2'])
  })

  it('writes a complete comparison sentence', () => {
    expect(comparisonLabel(7)).toBe('За 7 дней в сравнении с предыдущими 7 днями')
    expect(comparisonLabel(1)).toBe('За последние сутки в сравнении с предыдущими сутками')
    expect(comparisonLabel(30)).toBe('За 30 дней в сравнении с предыдущими 30 днями')
  })
})
