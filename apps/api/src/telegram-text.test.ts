import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { analyzeWorkspace, defaultPeriods, selectHomeKpis } from '@aera/semantic-layer'
import { beforeAll, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import {
  adKpis,
  adSpendLine,
  answerChanges,
  answerMetric,
  composeDigest,
  composeSignalAlert,
  composeSources,
  describeInsight,
  composeDataProblemAlert,
  dataProblemSources,
  composeInsightList,
  composeSummary,
  formatChange,
  formatValue,
  interpretQuestion,
  metricLabel,
  comparisonLabel,
  dataProblems,
  dataState,
  periodLabel,
  presentInsight,
  presentMetric,
  QUESTION_HELP,
  questionHelp,
  languageFromCode,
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
    expect(interpretQuestion('почему упали продажи')).toMatchObject({ kind: 'investigation' })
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
    expect(reply).toContain('Не могу ответить: ждём первую загрузку данных.')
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

  it('does not present a generated Tilda/generic webhook endpoint as a working integration', () => {
    const source = {
      ...analysis.connections[0]!,
      providerKey: 'generic-webhook',
      displayName: 'Tilda',
      health: { status: 'syncing' as const, errorCount: 0 },
    }
    const pending = composeSources([source])
    expect(pending).toContain('вебхук создан; поступление событий не подтверждено')
    expect(pending).not.toContain('загружает данные')
    expect(composeSources([source], 'en')).toContain('no verified event delivery')

    const delivered = {
      ...source,
      health: {
        ...source.health,
        status: 'healthy' as const,
        lastWebhookAt: '2026-11-11T06:50:00.000Z',
      },
    }
    expect(composeSources([delivered])).toContain('система-отправитель не подтверждена')
    expect(composeSources([delivered])).not.toContain('в порядке')
    expect(
      composeSources([
        { ...source, health: { ...source.health, status: 'disconnected' as const } },
      ]),
    ).not.toContain('Tilda')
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
    expect(state.items).toEqual(['Серьёзных ошибок в данных: 2'])
  })

  it('writes a complete comparison sentence', () => {
    expect(comparisonLabel(7)).toBe('За 7 дней в сравнении с предыдущими 7 днями')
    expect(comparisonLabel(1)).toBe('За последние сутки в сравнении с предыдущими сутками')
    expect(comparisonLabel(30)).toBe('За 30 дней в сравнении с предыдущими 30 днями')
  })
})

// ---------------------------------------------------------------------------------------------
// English
// ---------------------------------------------------------------------------------------------

const CYRILLIC = /[а-яё]/i
const RAW_KEYS = /insight\.[a-zA-Z]|\b(healthy|degraded|action_required|rate_limited|syncing)\b/

/** Workspace, connection and channel names come from the user or provider and are not translated. */
function withoutNames(text: string, a: Analysis = analysis): string {
  const names = [
    a.workspace.name,
    ...a.connections.map((c) => c.displayName),
    ...a.insights.flatMap((i) => Object.values(i.params).map(String)),
  ]
    .filter((x) => x.length > 0)
    .sort((x, y) => y.length - x.length)
  let out = text
  for (const name of names) {
    out = out.replaceAll(name, '')
    out = out.replaceAll(
      name.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
      '',
    )
  }
  return out
}

describe('telegram: language choice', () => {
  it.each([
    ['ru', 'ru'],
    ['uk', 'ru'],
    ['be', 'ru'],
    ['kk', 'ru'],
    ['ru-RU', 'ru'],
    ['en', 'en'],
    ['en-US', 'en'],
    ['de', 'en'],
    ['', 'en'],
    [undefined, 'en'],
  ])('language_code %s → %s', (code, lang) => {
    expect(languageFromCode(code)).toBe(lang)
  })
})

describe('telegram: English formatting', () => {
  it('formats money from minor units with en-US numbers and keeps ₽', () => {
    expect(formatValue({ value: 138_370_000, unit: 'money', currency: 'RUB' }, 'en')).toBe('1.4M ₽')
    expect(formatValue({ value: 4_850_000, unit: 'money', currency: 'RUB' }, 'en')).toBe('48,500 ₽')
    expect(formatValue({ value: 120_000, unit: 'money', currency: 'USD' }, 'en')).toBe('1,200 USD')
    expect(formatValue({ value: null, unit: 'money', currency: 'RUB' }, 'en')).toBe('—')
    expect(formatValue({ value: 0.511, unit: 'ratio' }, 'en')).toBe('51.1%')
  })

  it('shows ratio changes in pp and counts relatively', () => {
    expect(formatChange({ value: 0.31, unit: 'ratio' }, { value: 0.4 }, 'en')).toBe('−9 pp')
    expect(formatChange({ value: 0.2502, unit: 'ratio' }, { value: 0.25 }, 'en')).toBe('no change')
    expect(formatChange({ value: 88, unit: 'count' }, { value: 100 }, 'en')).toBe('−12%')
  })

  it('labels periods in plain English', () => {
    expect(periodLabel(1, 'en')).toBe('in the last 24 hours')
    expect(periodLabel(30, 'en')).toBe('in the last 30 days')
    expect(comparisonLabel(7, 'en')).toBe('Last 7 days compared with the previous 7 days')
  })
})

describe('telegram: English questions', () => {
  it.each([
    ['How many deals this month?', 'completed_outcomes', 30],
    ['how are sales this week', 'completed_outcomes', 7],
    ["what's our conversion", 'lead_to_completed_rate', 7],
    ['Revenue for 14 days', 'revenue', 14],
    ['sales revenue this quarter', 'revenue', 90],
    ['how many leads yesterday', 'new_intents', 1],
    ['new requests today', 'new_intents', 1],
    ['average check for the quarter', 'avg_verified_revenue_per_completed', 90],
    ['how many lost deals', 'lost_outcomes', 7],
    ['cancellations for 2 weeks', 'cancellation_rate', 14],
    ['deals for 3 months', 'completed_outcomes', 90],
    ['revenue for half a year', 'revenue', 182],
    ['how many customers this year', 'customers', 365],
    ['deals in the pipeline', 'expected_revenue', 7],
    ['conversion for two weeks', 'lead_to_completed_rate', 14],
  ])('%s → %s for %i days', (text, metric, days) => {
    expect(interpretQuestion(text)).toMatchObject({ kind: 'metric', metric, days })
  })

  it('routes "what changed" and data-source questions', () => {
    expect(interpretQuestion('What changed this week?')).toMatchObject({ kind: 'changes', days: 7 })
    expect(interpretQuestion('what happened in the last 30 days')).toMatchObject({
      kind: 'changes',
      days: 30,
    })
    expect(interpretQuestion('why did sales drop')).toMatchObject({ kind: 'investigation' })
    expect(interpretQuestion('is the integration working?')).toEqual({ kind: 'sources' })
    expect(interpretQuestion('are my sources syncing')).toEqual({ kind: 'sources' })
    expect(interpretQuestion('tell me a joke')).toBeNull()
  })

  it('keeps Russian help as it was and has a plain English one', () => {
    expect(questionHelp('ru')).toBe(QUESTION_HELP)
    expect(questionHelp()).toBe(QUESTION_HELP)
    expect(questionHelp('en')).not.toMatch(CYRILLIC)
    expect(questionHelp('en')).toContain('what changed')
  })
})

describe('telegram: English answers, digests and alerts', () => {
  it('answers with the number, its change, how it is calculated and trust', () => {
    const reply = answerMetric(
      analysis,
      { kind: 'metric', metric: 'completed_outcomes', days: 30 },
      30,
      'en',
    )
    expect(reply).toContain('Completed deals in the last 30 days')
    expect(reply).toContain('How it is calculated:')
    expect(reply).toContain('Reliability:')
    expect(withoutNames(reply)).not.toMatch(CYRILLIC)
  })

  it('labels a shorter history in English', () => {
    const reply = answerMetric(
      analysis,
      { kind: 'metric', metric: 'completed_outcomes', days: 365 },
      30,
      'en',
    )
    expect(reply).toContain('Available history: 30 days.')
    expect(reply).not.toContain('365')
  })

  it('says why a number is unavailable, with —', () => {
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
    expect(
      answerMetric(unavailable, { kind: 'metric', metric: 'cancellation_rate', days: 7 }, 7, 'en'),
    ).toContain("Can't answer: waiting for the first data load.")
    const kpi = presentMetric('cancellation_rate', unavailable, 'en')
    expect(kpi.formatted).toBe('—')
    expect(kpi.note).toBe('waiting for the first data load')
  })

  it('never calls CRM deal value revenue', () => {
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
    const reply = answerMetric(crmOnly, { kind: 'metric', metric: 'revenue', days: 30 }, 30, 'en')
    expect(reply).toContain('<b>Paid revenue in the last 30 days</b>')
    expect(reply).toContain('Won deals, not paid (value)')
    expect(reply).toContain('1.3M ₽')
    expect(reply).toContain('not confirmed payments')
    expect(reply).not.toMatch(CYRILLIC)
  })

  it('writes the digest in English: changes, numbers, data state, hint', () => {
    const text = composeDigest(
      analysis,
      { kpis: selectHomeKpis(analysis.connections), periodLabel: comparisonLabel(30, 'en') },
      'en',
    )
    expect(text).toContain('<b>Summary ·')
    expect(text.indexOf('<b>Key changes</b>')).toBeLessThan(text.indexOf('<b>Numbers</b>'))
    expect(text).toContain('You can ask in a plain message')
    expect(text).not.toMatch(RAW_KEYS)
    expect(withoutNames(text)).not.toMatch(CYRILLIC)
  })

  it('summary shows the linked user pinned KPIs in order, otherwise the automatic ones', () => {
    const pinned = ['customers', 'repeat_customer_rate', 'completed_outcomes'] as const
    const lines = composeSummary(analysis, 7, 'en', pinned).split('\n').slice(2, 5)
    pinned.forEach((key, index) => expect(lines[index]).toContain(metricLabel(key, 'en')))
    expect(composeSummary(analysis, 7, 'en')).toBe(
      composeSummary(analysis, 7, 'en', selectHomeKpis(analysis.connections)),
    )
  })

  it('has no Cyrillic in English summaries, lists and Mini App texts', () => {
    const texts = [
      composeSummary(analysis, 7, 'en'),
      composeInsightList(analysis, 'en'),
      answerChanges(analysis, 30, 'en'),
      composeSources(analysis.connections, 'en'),
      dataState(analysis.connections, analysis.insights, 2, 'en').text,
      ...analysis.insights.map((i) => JSON.stringify(presentInsight(i, 'RUB', 'en'))),
      ...selectHomeKpis(analysis.connections).map((k) =>
        JSON.stringify(presentMetric(k, analysis, 'en')),
      ),
    ]
    for (const text of texts) {
      expect(text).not.toMatch(RAW_KEYS)
      expect(withoutNames(text)).not.toMatch(CYRILLIC)
    }
  })

  it('adds the contribution-is-not-cause caveat and escapes names in English alerts', () => {
    const insight = {
      ...analysis.insights[0]!,
      type: 'SOURCE_QUALITY_GAP' as const,
      severity: 'critical' as const,
      params: { channel: '<script>', rate: 10, overall: 40 },
    }
    const alert = composeSignalAlert('A & B', [insight], 'en')
    expect(alert).toContain('A &amp; B')
    expect(alert).toContain('&lt;script&gt;')
    expect(alert).toContain('not a proven cause')
    expect(alert).not.toMatch(CYRILLIC)
    const data = composeDataProblemAlert('A & B', 2, 1, 'en')
    expect(data).toContain('A &amp; B')
    expect(data).not.toMatch(CYRILLIC)
    expect(composeDataProblemAlert('Тест', 2, 1)).toContain('Проблема с данными')
  })

  it('names each affected source with its state and last update, unknown as «—»', () => {
    const health = (status: string, lastIncrementalSyncAt?: string) =>
      ({
        status,
        errorCount: 1,
        ...(lastIncrementalSyncAt ? { lastIncrementalSyncAt } : {}),
      }) as never
    const connections = [
      {
        id: 'c1',
        displayName: 'МойСклад <1>',
        health: health('action_required', '2026-11-30T06:15:00.000Z'),
      },
      { id: 'c2', displayName: 'Т-Банк', health: health('healthy', '2026-11-28T09:00:00.000Z') },
      { id: 'c3', displayName: 'amoCRM', health: health('degraded') },
    ] as never[]
    const sources = dataProblemSources(
      connections,
      [
        { connectionId: 'c2', section: 'freshness' },
        { connectionId: 'c1', section: 'connection_health' },
        { connectionId: 'c3', section: 'connection_health' },
      ],
      [connections[0]] as never[],
    )
    expect(sources.map((s) => [s.name, s.status])).toEqual([
      ['МойСклад <1>', 'action_required'],
      ['Т-Банк', 'stale'],
      ['amoCRM', 'degraded'],
    ])
    const text = composeDataProblemAlert('Ws', 1, 1, 'ru', sources, 'Europe/Moscow')
    expect(text).toContain(
      'МойСклад &lt;1&gt; — нужно действие, последнее обновление 30 нояб., 09:15',
    )
    expect(text).toContain('Т-Банк — данные не обновляются, последнее обновление 28 нояб., 12:00')
    expect(text).toContain('amoCRM — работает с ошибками, последнее обновление —')
    const en = composeDataProblemAlert('Ws', 1, 1, 'en', sources, 'Europe/Moscow')
    expect(en).toContain('Т-Банк — data is not updating, last update')
  })

  it('shows evidence money ÷ 100 in English', () => {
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
    expect(presentInsight(insight, 'RUB', 'en')).toMatchObject({
      detail: 'Now 1,200 ₽, was 1,500 ₽',
      severityLabel: expect.not.stringMatching(CYRILLIC),
    })
  })
})

describe('telegram: ad spend line (ADR-018)', () => {
  const options = { kpis: selectHomeKpis([]), periodLabel: '30 дней' }
  const withSpend = (spend: number | null, previous: number | null, cpl: number | null) => {
    const metric = (key: 'ad_spend' | 'cost_per_lead', value: number | null) => ({
      ...analysis.current.metrics[key],
      value,
      unit: 'money' as const,
      currency: 'RUB',
      trust: value === null ? ('UNAVAILABLE' as const) : ('VERIFIED' as const),
    })
    return {
      ...analysis,
      current: {
        ...analysis.current,
        metrics: {
          ...analysis.current.metrics,
          ad_spend: metric('ad_spend', spend),
          cost_per_lead: metric('cost_per_lead', cpl),
        },
      },
      comparison: {
        ...analysis.comparison,
        metrics: {
          ...analysis.comparison.metrics,
          ad_spend: metric('ad_spend', previous),
          cost_per_lead: metric('cost_per_lead', cpl === null ? null : cpl * 2),
        },
      },
    }
  }

  it('says nothing about ads when no spend source is connected', () => {
    expect(analysis.current.metrics.ad_spend.value).toBeNull()
    expect(adSpendLine(analysis)).toBeNull()
    expect(composeDigest(analysis, options)).not.toMatch(/Реклама/)
    expect(adKpis(analysis)).toEqual([])
  })

  it('shows spend and cost per request with their change, money divided by 100', () => {
    const a = withSpend(1_200_000, 1_000_000, 600_000)
    expect(adSpendLine(a)?.replace(/[\u00a0\u202f]/g, ' ')).toBe(
      'Реклама: расход <b>12 000 ₽</b> (+20%) · обращение <b>6 000 ₽</b> (−50%)',
    )
    expect(adSpendLine(a, 'en')).toBe(
      'Ads: spend <b>12,000 ₽</b> (+20%) · per request <b>6,000 ₽</b> (−50%)',
    )
    expect(composeDigest(a, options)).toContain('Реклама: расход')
    expect(adKpis(a)).toEqual(['ad_spend', 'cost_per_lead'])
  })

  it('keeps an unknown cost per request as —, never 0', () => {
    expect(adSpendLine(withSpend(50_000, null, null))?.replace(/[\u00a0\u202f]/g, ' ')).toBe(
      'Реклама: расход <b>500 ₽</b> · обращение <b>—</b>',
    )
  })
})
