import { describe, expect, it } from 'vitest'
import {
  businessMinutesBetween,
  computeMailSla,
  DEFAULT_MAIL_SLA_POLICY,
  parseMailSlaPolicy,
  type MailActivity,
} from './mail-sla'

const TZ = 'Europe/Moscow' // UTC+3, no DST
const HOURS = DEFAULT_MAIL_SLA_POLICY.hours
// 2026-11-02 is a Monday.
const msk = (day: number, hour: number, minute = 0) => Date.UTC(2026, 10, day, hour - 3, minute)

const mail = (
  id: string,
  direction: 'incoming' | 'outgoing',
  at: number,
  extra: Partial<MailActivity> = {},
): MailActivity => ({
  id,
  connectionId: 'b24',
  dealRef: 'D1',
  direction,
  at: new Date(at).toISOString(),
  ...extra,
})

describe('business minutes', () => {
  it('counts only working time in the workspace time zone', () => {
    expect(businessMinutesBetween(msk(2, 10), msk(2, 11, 30), HOURS, TZ)).toBe(90)
    // Friday 17:00 → Monday 10:00 = 1 h Friday + 1 h Monday.
    expect(businessMinutesBetween(msk(6, 17), msk(9, 10), HOURS, TZ)).toBe(120)
    // A night e-mail starts the clock at 09:00.
    expect(businessMinutesBetween(msk(2, 23), msk(3, 9, 45), HOURS, TZ)).toBe(45)
  })

  it('is exact for half-hour offsets', () => {
    // Asia/Kolkata is UTC+5:30: 09:00 local = 03:30 UTC.
    const at = Date.UTC(2026, 10, 2, 3, 30)
    expect(businessMinutesBetween(at - 30 * 60_000, at + 60 * 60_000, HOURS, 'Asia/Kolkata')).toBe(
      60,
    )
  })
})

describe('mail reply SLA', () => {
  const now = new Date(msk(4, 12))

  it('measures the first reply after the first unanswered client e-mail', () => {
    const report = computeMailSla({
      activities: [
        mail('out0', 'outgoing', msk(2, 9)), // outreach, not a reply
        mail('in1', 'incoming', msk(2, 10)),
        mail('in2', 'incoming', msk(2, 10, 30)), // follow-up joins the thread
        mail('out1', 'outgoing', msk(2, 11)),
      ],
      policy: DEFAULT_MAIL_SLA_POLICY,
      timeZone: TZ,
      now,
    })
    expect(report.threads).toHaveLength(1)
    expect(report.threads[0]).toMatchObject({
      incomingId: 'in1',
      incomingCount: 2,
      responseId: 'out1',
      businessMinutes: 60,
      breached: false,
      status: 'answered',
    })
    expect(report.medianMinutes).toBe(60)
  })

  it('flags a late reply and an e-mail still waiting past the target', () => {
    const report = computeMailSla({
      activities: [
        mail('in1', 'incoming', msk(2, 10)),
        mail('out1', 'outgoing', msk(2, 15)),
        mail('in2', 'incoming', msk(3, 9), { dealRef: 'D2' }),
      ],
      policy: DEFAULT_MAIL_SLA_POLICY,
      timeZone: TZ,
      now,
    })
    expect(report.breached).toBe(2)
    expect(report.waiting).toBe(1)
    const waiting = report.threads.find((t) => t.status === 'waiting')
    // Tue 09:00 → Wed 12:00 = 9 h + 3 h.
    expect(waiting?.businessMinutes).toBe(12 * 60)
  })

  it('keeps false positives out of the number', () => {
    const report = computeMailSla({
      activities: [
        mail('nodeal', 'incoming', msk(2, 10), { dealRef: null }),
        mail('closed', 'incoming', msk(2, 10), { dealRef: 'D3', closedWithoutReply: true }),
        mail('won', 'incoming', msk(2, 10), { dealRef: 'D4' }),
        // Closed in the source because it was answered: the reply still counts.
        mail('in5', 'incoming', msk(2, 10), { dealRef: 'D5', closedWithoutReply: true }),
        mail('out5', 'outgoing', msk(2, 10, 20), { dealRef: 'D5' }),
      ],
      policy: DEFAULT_MAIL_SLA_POLICY,
      timeZone: TZ,
      now,
      closedDeals: new Set(['b24|D4']),
    })
    const reason = (id: string) => report.threads.find((t) => t.incomingId === id)?.exclusion
    expect(reason('nodeal')).toBe('no_deal')
    expect(reason('closed')).toBe('closed_without_reply')
    expect(reason('won')).toBe('deal_closed')
    expect(report.threads.find((t) => t.incomingId === 'in5')?.status).toBe('answered')
    expect(report).toMatchObject({ answered: 1, breached: 0, waiting: 0, excluded: 3 })
  })

  it('has no median without any answered e-mail: null, never 0', () => {
    const report = computeMailSla({
      activities: [],
      policy: DEFAULT_MAIL_SLA_POLICY,
      timeZone: TZ,
      now,
    })
    expect(report.medianMinutes).toBeNull()
  })
})

describe('mail SLA policy', () => {
  it('validates target and hours', () => {
    expect(parseMailSlaPolicy({})).toEqual(DEFAULT_MAIL_SLA_POLICY)
    expect(
      parseMailSlaPolicy({
        targetMinutes: 60,
        hours: { days: [6, 1, 1], startHour: 10, endHour: 20 },
      }),
    ).toEqual({
      version: 1,
      targetMinutes: 60,
      hours: { days: [1, 6], startHour: 10, endHour: 20 },
    })
    expect(parseMailSlaPolicy({ targetMinutes: 1 })).toBeNull()
    expect(parseMailSlaPolicy({ hours: { days: [8], startHour: 9, endHour: 18 } })).toBeNull()
    expect(parseMailSlaPolicy({ hours: { days: [1], startHour: 18, endHour: 9 } })).toBeNull()
  })
})
