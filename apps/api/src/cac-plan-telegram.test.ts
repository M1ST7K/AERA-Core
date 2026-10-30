import type { WorkspaceAnalysis } from '@aera/semantic-layer'
import { describe, expect, it } from 'vitest'
import {
  BUSINESS_SIGNALS,
  composeSignalAlert,
  describeInsight,
  signalAlertKey,
} from './telegram-text'

type Insight = WorkspaceAnalysis['insights'][number]

const insight: Insight = {
  id: 'CAC_PLAN_EXCEEDED:2026-09-01T00:00:00.000Z',
  type: 'CAC_PLAN_EXCEEDED',
  severity: 'critical',
  trust: 'DERIVED',
  titleKey: 'insight.cacPlanExceeded',
  params: {
    channel: '<google:paid>',
    actualMinor: 15_000,
    targetMinor: 10_000,
    percent: 50,
    threshold: 20,
    currency: 'RUB',
    periodFrom: '2026-09-01',
    periodTo: '2026-09-30',
    exceededCount: 2,
  },
  magnitude: 0.5,
  evidence: [
    {
      metricKey: 'cac',
      current: 15_000,
      comparison: 10_000,
      unit: 'money',
      note: '<google:paid>',
    },
  ],
  period: { from: '2026-09-01T00:00:00.000Z', to: '2026-10-01T00:00:00.000Z' },
  comparisonPeriod: {
    from: '2026-09-01T00:00:00.000Z',
    to: '2026-10-01T00:00:00.000Z',
  },
  affected: [{ kind: 'channel', id: '<google:paid>' }],
  nextView: 'sources',
  calculationVersion: 1,
}

describe('CAC plan Telegram signal', () => {
  it('uses the shared business-signal path with a period-scoped dedupe key', () => {
    expect(BUSINESS_SIGNALS.has('CAC_PLAN_EXCEEDED')).toBe(true)
    expect(signalAlertKey(insight, '2026-10-09')).toBe(`signal:${insight.id}`)
    expect(signalAlertKey(insight, '2026-10-10')).toBe(`signal:${insight.id}`)
  })

  it('renders plan-vs-actual details in Russian and English and escapes the channel', () => {
    const ru = describeInsight(insight, 'ru')
    const en = describeInsight(insight, 'en')

    expect(ru).toContain('&lt;google:paid&gt;')
    expect(ru).toContain('выше плана')
    expect(ru).toContain('50%')
    expect(ru).toContain('Каналов выше плана: 2')

    expect(en).toContain('&lt;google:paid&gt;')
    expect(en).toContain('above plan')
    expect(en).toContain('50%')
    expect(en).toContain('Channels over plan: 2')

    const alert = composeSignalAlert('A & B', [insight], 'ru')
    expect(alert).toContain('A &amp; B')
    expect(alert).toContain('&lt;google:paid&gt;')
  })
})
