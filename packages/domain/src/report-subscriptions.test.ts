import { describe, expect, it } from 'vitest'
import {
  latestDueSlot,
  nextReportSlot,
  parseReportSubscriptionInput,
  previousReportSlot,
  reportAnalysisWindow,
  reportRetryDelayMs,
  type ReportSchedule,
} from './report-subscriptions'

const daily = (localTime: string, timezone: string): ReportSchedule => ({
  frequency: 'daily',
  localTime,
  timezone,
  weekday: null,
  dayOfMonth: null,
})

function slots(schedule: ReportSchedule, from: string, count: number): string[] {
  const out: string[] = []
  let at = new Date(from)
  for (let i = 0; i < count; i += 1) {
    at = nextReportSlot(schedule, at)
    out.push(at.toISOString())
  }
  return out
}

describe('report schedule', () => {
  it('daily in a zone without DST', () => {
    expect(slots(daily('09:00', 'Europe/Moscow'), '2026-10-27T05:00:00.000Z', 2)).toEqual([
      '2026-10-27T06:00:00.000Z',
      '2026-10-28T06:00:00.000Z',
    ])
    expect(
      nextReportSlot(daily('09:00', 'Europe/Moscow'), new Date('2026-10-27T06:00:00.000Z')),
    ).toEqual(new Date('2026-10-28T06:00:00.000Z'))
  })

  it('spring forward: a skipped local time is sent once, right after the gap', () => {
    expect(slots(daily('02:30', 'Europe/Berlin'), '2026-03-27T12:00:00.000Z', 3)).toEqual([
      '2026-03-28T01:30:00.000Z',
      '2026-03-29T01:30:00.000Z',
      '2026-03-30T00:30:00.000Z',
    ])
    expect(slots(daily('09:00', 'Europe/Berlin'), '2026-03-28T12:00:00.000Z', 2)).toEqual([
      '2026-03-29T07:00:00.000Z',
      '2026-03-30T07:00:00.000Z',
    ])
  })

  it('fall back: a repeated local time is sent once, at its first occurrence', () => {
    expect(slots(daily('02:30', 'Europe/Berlin'), '2026-10-24T12:00:00.000Z', 3)).toEqual([
      '2026-10-25T00:30:00.000Z',
      '2026-10-26T01:30:00.000Z',
      '2026-10-27T01:30:00.000Z',
    ])
    expect(slots(daily('01:30', 'America/New_York'), '2026-10-31T12:00:00.000Z', 2)).toEqual([
      '2026-11-01T05:30:00.000Z',
      '2026-11-02T06:30:00.000Z',
    ])
  })

  it('weekly on the ISO weekday in the subscription zone', () => {
    const monday: ReportSchedule = {
      ...daily('08:00', 'Asia/Vladivostok'),
      frequency: 'weekly',
      weekday: 1,
    }
    // 2026-11-02 is a Monday; 08:00 in Vladivostok (UTC+10) is Sunday 22:00 UTC.
    expect(slots(monday, '2026-10-28T00:00:00.000Z', 2)).toEqual([
      '2026-11-01T22:00:00.000Z',
      '2026-11-08T22:00:00.000Z',
    ])
  })

  it('monthly 31 uses the last day of shorter months', () => {
    const monthly: ReportSchedule = {
      ...daily('10:00', 'UTC'),
      frequency: 'monthly',
      dayOfMonth: 31,
    }
    expect(slots(monthly, '2027-01-15T00:00:00.000Z', 4)).toEqual([
      '2027-01-31T10:00:00.000Z',
      '2027-02-28T10:00:00.000Z',
      '2027-03-31T10:00:00.000Z',
      '2027-04-30T10:00:00.000Z',
    ])
    const leap: ReportSchedule = { ...monthly, dayOfMonth: 29 }
    expect(slots(leap, '2028-02-01T00:00:00.000Z', 1)).toEqual(['2028-02-29T10:00:00.000Z'])
  })

  it('finds the prior scheduled slot across short months', () => {
    const monthly: ReportSchedule = {
      ...daily('10:00', 'UTC'),
      frequency: 'monthly',
      dayOfMonth: 31,
    }
    expect(previousReportSlot(monthly, new Date('2027-03-31T10:00:00.000Z')).toISOString()).toBe(
      '2027-02-28T10:00:00.000Z',
    )
    expect(previousReportSlot(monthly, new Date('2027-02-28T10:00:00.000Z')).toISOString()).toBe(
      '2027-01-31T10:00:00.000Z',
    )
  })

  it('builds daily analysis windows by local calendar day across spring DST', () => {
    const schedule = daily('09:00', 'Europe/Berlin')
    const window = reportAnalysisWindow(
      schedule,
      new Date('2026-03-30T07:00:00.000Z'),
      null,
      90,
    )
    expect(window).toEqual({
      period: {
        from: '2026-03-29T07:00:00.000Z',
        to: '2026-03-30T07:00:00.000Z',
      },
      comparison: {
        from: '2026-03-28T08:00:00.000Z',
        to: '2026-03-29T07:00:00.000Z',
      },
    })
    expect(Date.parse(window.comparison.to) - Date.parse(window.comparison.from)).toBe(23 * 60 * 60_000)
  })

  it('uses adjacent monthly schedule slots instead of a hard-coded 30 days', () => {
    const schedule: ReportSchedule = {
      ...daily('10:00', 'UTC'),
      frequency: 'monthly',
      dayOfMonth: 31,
    }
    expect(
      reportAnalysisWindow(schedule, new Date('2027-03-31T10:00:00.000Z'), null, 90),
    ).toEqual({
      period: {
        from: '2027-02-28T10:00:00.000Z',
        to: '2027-03-31T10:00:00.000Z',
      },
      comparison: {
        from: '2027-01-31T10:00:00.000Z',
        to: '2027-02-28T10:00:00.000Z',
      },
    })
  })

  it('treats explicit periodDays as local calendar days and respects history entitlement', () => {
    const schedule = daily('09:00', 'Europe/Berlin')
    const slot = new Date('2026-03-30T07:00:00.000Z')
    expect(reportAnalysisWindow(schedule, slot, 2, 90)).toEqual({
      period: {
        from: '2026-03-28T08:00:00.000Z',
        to: '2026-03-30T07:00:00.000Z',
      },
      comparison: {
        from: '2026-03-26T08:00:00.000Z',
        to: '2026-03-28T08:00:00.000Z',
      },
    })
    const weekly: ReportSchedule = {
      ...daily('09:00', 'UTC'),
      frequency: 'weekly',
      weekday: 1,
    }
    expect(
      reportAnalysisWindow(weekly, new Date('2026-11-02T09:00:00.000Z'), null, 3),
    ).toEqual({
      period: {
        from: '2026-10-30T09:00:00.000Z',
        to: '2026-11-02T09:00:00.000Z',
      },
      comparison: {
        from: '2026-10-27T09:00:00.000Z',
        to: '2026-10-30T09:00:00.000Z',
      },
    })
  })

  it('a timezone change moves the next slot to the new zone', () => {
    const at = new Date('2026-10-27T05:00:00.000Z')
    expect(nextReportSlot(daily('09:00', 'Europe/Moscow'), at).toISOString()).toBe(
      '2026-10-27T06:00:00.000Z',
    )
    expect(nextReportSlot(daily('09:00', 'Asia/Yekaterinburg'), at).toISOString()).toBe(
      '2026-10-28T04:00:00.000Z',
    )
  })

  it('after downtime only the latest due slot is sent', () => {
    const schedule = daily('09:00', 'UTC')
    expect(
      latestDueSlot(
        schedule,
        new Date('2026-10-20T09:00:00.000Z'),
        new Date('2026-10-27T12:00:00.000Z'),
      ).toISOString(),
    ).toBe('2026-10-27T09:00:00.000Z')
  })

  it('validates the input and drops fields that do not belong to the frequency', () => {
    const body = {
      name: ' Продажи ',
      sliceType: 'analytics_view',
      sliceId: 'view_1',
      frequency: 'daily',
      localTime: '09:00',
      timezone: 'Europe/Moscow',
      weekday: 3,
      deliveryChannel: 'telegram',
      recipientUserId: 'user_1',
    }
    const parsed = parseReportSubscriptionInput(body, null)
    expect(parsed).toEqual({
      input: {
        ...body,
        name: 'Продажи',
        weekday: null,
        dayOfMonth: null,
        enabled: true,
      },
    })
    expect(
      parseReportSubscriptionInput(
        {
          ...body,
          frequency: 'weekly',
          weekday: 8,
          timezone: 'Mars/Base',
          deliveryChannel: 'sms',
          extra: 1,
        },
        null,
      ),
    ).toEqual({
      fields: {
        weekday: 'INVALID',
        timezone: 'INVALID',
        deliveryChannel: 'UNSUPPORTED',
        extra: 'UNSUPPORTED',
      },
    })
    expect(
      parseReportSubscriptionInput({ ...body, frequency: 'monthly', dayOfMonth: 0 }, null),
    ).toEqual({
      fields: { dayOfMonth: 'INVALID' },
    })
  })

  it('backs off 1, 5, 15, 60 minutes', () => {
    expect([1, 2, 3, 4, 9].map(reportRetryDelayMs)).toEqual([
      60_000, 300_000, 900_000, 3_600_000, 3_600_000,
    ])
  })
})
