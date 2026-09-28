import { defaultInAppAlertRule, type AlertRule } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { alertForInsight, alertsForInsights, type Insight } from './index'

const period = {
  from: '2026-09-01T00:00:00.000Z',
  to: '2026-10-01T00:00:00.000Z',
}

function insight(id = 'runtime-1'): Insight {
  return {
    id,
    type: 'REVENUE_DROP',
    severity: 'warning',
    trust: 'VERIFIED',
    titleKey: 'insight.revenueDrop',
    params: { percent: 20 },
    magnitude: -0.2,
    evidence: [
      {
        metricKey: 'verified_paid_revenue',
        current: 8000,
        comparison: 10000,
        unit: 'money',
      },
    ],
    period,
    comparisonPeriod: {
      from: '2026-08-01T00:00:00.000Z',
      to: '2026-09-01T00:00:00.000Z',
    },
    affected: [{ kind: 'metric', id: 'verified_paid_revenue' }],
    nextView: 'revenue',
    calculationVersion: 1,
  }
}

describe('alert materialization', () => {
  it('uses a stable fingerprint instead of a volatile insight id', () => {
    const rule = defaultInAppAlertRule('ws_1', period.to)
    const first = alertForInsight('ws_1', rule, insight('runtime-1'), period.to)
    const second = alertForInsight('ws_1', rule, insight('runtime-2'), period.to)

    expect(first).not.toBeNull()
    expect(second).not.toBeNull()
    expect(first?.id).toBe(second?.id)
    expect(first?.fingerprint).toBe(second?.fingerprint)
    expect(first?.sourceId).not.toBe(second?.sourceId)
  })

  it('filters disabled, severity and alert-kind mismatches', () => {
    const base = defaultInAppAlertRule('ws_1', period.to)
    expect(alertForInsight('ws_1', { ...base, enabled: false }, insight(), period.to)).toBeNull()
    expect(
      alertForInsight('ws_1', { ...base, minimumSeverity: 'critical' }, insight(), period.to),
    ).toBeNull()
    expect(
      alertForInsight('ws_1', { ...base, kinds: ['anomaly'] }, insight(), period.to),
    ).toBeNull()
    expect(alertsForInsights('ws_2', [base], [insight()], period.to)).toEqual([])
  })

  it('delivers in-app locally and leaves external channels pending', () => {
    const rule: AlertRule = {
      ...defaultInAppAlertRule('ws_1', period.to),
      destinations: [
        {
          id: 'in_app',
          channel: 'in_app',
          label: 'AERA',
          enabled: true,
          configRef: null,
        },
        {
          id: 'ops_email',
          channel: 'email',
          label: 'Ops',
          enabled: true,
          configRef: 'notifications/ops-email',
        },
      ],
    }
    const alert = alertForInsight('ws_1', rule, insight(), period.to)

    expect(alert?.deliveries).toEqual([
      expect.objectContaining({ channel: 'in_app', status: 'delivered', detail: null }),
      expect.objectContaining({
        channel: 'email',
        status: 'pending',
        detail: 'CHANNEL_ADAPTER_REQUIRED',
      }),
    ])
  })
})
