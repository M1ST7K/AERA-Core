import { describe, expect, it } from 'vitest'
import type { MatureCacPlan } from '@aera/metrics'
import { cacPlanExceededRule, type InsightContext } from './index'

const PERIOD = { from: '2026-09-01T00:00:00.000Z', to: '2026-10-01T00:00:00.000Z' }

function evaluate(cacPlan: MatureCacPlan | null) {
  return cacPlanExceededRule.evaluate({ cacPlan } as InsightContext)
}

function snapshot(overrides: Partial<MatureCacPlan> = {}): MatureCacPlan {
  return {
    version: 1,
    period: PERIOD,
    timezone: 'UTC',
    matureAt: '2026-10-08T00:00:00.000Z',
    currency: 'RUB',
    thresholdPercent: 20,
    trustworthy: true,
    comparisons: [],
    ...overrides,
  }
}

describe('CAC_PLAN_EXCEEDED insight', () => {
  it('suppresses a breach when the latest mature CAC snapshot is not trustworthy', () => {
    const insight = evaluate(
      snapshot({
        trustworthy: false,
        comparisons: [
          {
            channelKey: 'google:paid',
            targetMinor: 10_000,
            actualMinor: 13_000,
            excessPercent: 30,
            thresholdPercent: 20,
            status: 'exceeded',
            unavailableReason: null,
          },
        ],
      }),
    )

    expect(insight).toBeNull()
  })

  it('emits one critical period-scoped signal with evidence for every breached channel', () => {
    const insight = evaluate(
      snapshot({
        comparisons: [
          {
            channelKey: 'vk:cpc',
            targetMinor: 20_000,
            actualMinor: 26_000,
            excessPercent: 30,
            thresholdPercent: 20,
            status: 'exceeded',
            unavailableReason: null,
          },
          {
            channelKey: 'google:paid',
            targetMinor: 10_000,
            actualMinor: 15_000,
            excessPercent: 50,
            thresholdPercent: 20,
            status: 'exceeded',
            unavailableReason: null,
          },
          {
            channelKey: 'direct',
            targetMinor: 9_000,
            actualMinor: 9_500,
            excessPercent: 5.6,
            thresholdPercent: 20,
            status: 'ok',
            unavailableReason: null,
          },
        ],
      }),
    )

    expect(insight).not.toBeNull()
    expect(insight).toMatchObject({
      id: `CAC_PLAN_EXCEEDED:${PERIOD.from}`,
      type: 'CAC_PLAN_EXCEEDED',
      severity: 'critical',
      trust: 'DERIVED',
      titleKey: 'insight.cacPlanExceeded',
      params: {
        channel: 'google:paid',
        actualMinor: 15_000,
        targetMinor: 10_000,
        percent: 50,
        threshold: 20,
        currency: 'RUB',
        exceededCount: 2,
      },
      period: PERIOD,
      comparisonPeriod: PERIOD,
    })
    expect(insight?.affected).toEqual([
      { kind: 'channel', id: 'google:paid' },
      { kind: 'channel', id: 'vk:cpc' },
    ])
    expect(insight?.evidence).toEqual([
      {
        metricKey: 'cac',
        current: 15_000,
        comparison: 10_000,
        unit: 'money',
        note: 'google:paid',
      },
      {
        metricKey: 'cac',
        current: 26_000,
        comparison: 20_000,
        unit: 'money',
        note: 'vk:cpc',
      },
    ])
  })

  it('stays silent when no channel is above plan', () => {
    expect(
      evaluate(
        snapshot({
          comparisons: [
            {
              channelKey: 'google:paid',
              targetMinor: 10_000,
              actualMinor: 12_000,
              excessPercent: 20,
              thresholdPercent: 20,
              status: 'ok',
              unavailableReason: null,
            },
          ],
        }),
      ),
    ).toBeNull()
  })
})
