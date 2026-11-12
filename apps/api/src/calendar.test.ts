import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import type { BookingLetter } from './booking-mail'
import { bookingIcs } from './booking-mail'
import { availableSlots, zonedTime } from './calendar'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

const W = `/v1/workspaces/${DEMO_WORKSPACE_ID}`
// Wednesday 11 Nov 2026, 12:00 UTC = 15:00 Moscow.
const NOW = new Date('2026-11-11T12:00:00.000Z')
let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let owner: string
let letters: BookingLetter[] = []

async function call(method: string, path: string, body?: unknown, auth = true) {
  const response = await ctx.app.request(path.startsWith('/v1') ? path : `${W}${path}`, {
    method,
    headers: {
      ...(auth ? { authorization: `Bearer ${owner}` } : {}),
      'content-type': 'application/json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, body: (text ? JSON.parse(text) : null) as Json }
}

beforeEach(async () => {
  letters = []
  ctx = await bootstrapDemoApi({
    now: () => NOW,
    bookingNotify: async (letter) => {
      letters.push(letter)
    },
  })
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  owner = ((await session.json()) as AuthSessionDto).accessToken
})

describe('slot maths', () => {
  it('turns wall-clock hours into UTC, DST included', () => {
    expect(new Date(zonedTime('2026-11-12', 9 * 60, 'Europe/Moscow')).toISOString()).toBe(
      '2026-11-12T06:00:00.000Z',
    )
    expect(new Date(zonedTime('2026-03-29', 3 * 60, 'Europe/Berlin')).toISOString()).toBe(
      '2026-03-29T01:00:00.000Z',
    )
    expect(new Date(zonedTime('2026-07-01', 9 * 60, 'America/New_York')).toISOString()).toBe(
      '2026-07-01T13:00:00.000Z',
    )
  })

  it('respects notice, buffer, busy time and weekdays', () => {
    const page = {
      durationMinutes: 30,
      bufferMinutes: 15,
      minNoticeMinutes: 60,
      horizonDays: 3,
      timezone: 'Europe/Moscow',
      hours: { '3': [['15:00', '17:00']], '4': [['10:00', '11:30']] } as Record<
        string,
        Array<[string, string]>
      >,
    }
    const days = availableSlots(
      page,
      [{ startsAt: '2026-11-12T07:00:00.000Z', endsAt: '2026-11-12T07:30:00.000Z' }],
      NOW,
    )
    expect(days.map((day) => day.date)).toEqual(['2026-11-11', '2026-11-12', '2026-11-13'])
    // Wed: notice until 16:00 MSK → 16:00, 16:30.
    expect(days[0]!.slots).toEqual(['2026-11-11T13:00:00.000Z', '2026-11-11T13:30:00.000Z'])
    // Thu: 10:00 busy, 15-min buffer blocks 10:30 and 09:30 doesn't exist → 11:00 only.
    expect(days[1]!.slots).toEqual(['2026-11-12T08:00:00.000Z'])
    expect(days[2]!.slots).toEqual([])
  })
})

describe('calendar routes', () => {
  it('creates, lists and cancels an event', async () => {
    const created = await call('POST', '/calendar/events', {
      title: 'Демо для клиента',
      kind: 'demo',
      startsAt: '2026-11-12T08:00:00.000Z',
      endsAt: '2026-11-12T09:00:00.000Z',
    })
    expect(created.status).toBe(201)
    const id = created.body['event'].id
    const week = await call(
      'GET',
      '/calendar?from=2026-11-09T00:00:00.000Z&to=2026-11-16T00:00:00.000Z',
    )
    expect(week.status).toBe(200)
    expect(week.body['events'].map((event: Json) => event.id)).toContain(id)
    const cancelled = await call('PATCH', `/calendar/events/${id}`, { status: 'cancelled' })
    expect(cancelled.body['event'].status).toBe('cancelled')
    expect(
      (
        await call('POST', '/calendar/events', {
          title: 'x',
          startsAt: '2026-11-12T09:00:00.000Z',
          endsAt: '2026-11-12T08:00:00.000Z',
        })
      ).status,
    ).toBe(400)
    expect(
      (await call('GET', '/calendar?from=2026-01-01T00:00:00.000Z&to=2026-12-01T00:00:00.000Z'))
        .status,
    ).toBe(400)
  })

  it('publishes a booking link, books a slot into CRM and refuses a taken slot', async () => {
    const draft = await call('GET', '/calendar/booking')
    expect(draft.body['saved']).toBe(false)
    const saved = await call('PUT', '/calendar/booking', {
      ...draft.body['page'],
      slug: 'maria-demo',
      enabled: true,
      title: 'Знакомство',
      hours: { '4': [['10:00', '12:00']] },
    })
    expect(saved.status).toBe(200)
    expect(
      (await call('PUT', '/calendar/booking', { ...saved.body['page'], slug: 'admin' })).status,
    ).toBe(400)

    const page = await call('GET', '/v1/public/booking/maria-demo', undefined, false)
    expect(page.status).toBe(200)
    expect(page.body).toMatchObject({ title: 'Знакомство', durationMinutes: 30 })
    const slot = page.body['days'].find((day: Json) => day.slots.length).slots[0]

    const missing = await call(
      'POST',
      '/v1/public/booking/maria-demo',
      { startsAt: slot, name: 'Ольга', email: 'bad' },
      false,
    )
    expect(missing.status).toBe(400)
    const booked = await call(
      'POST',
      '/v1/public/booking/maria-demo',
      {
        startsAt: slot,
        name: 'Ольга Смирнова',
        email: 'olga@client.ru',
        phone: '+79165551234',
        comment: 'Про кресла',
        consent: true,
      },
      false,
    )
    expect(booked.status).toBe(201)
    const again = await call(
      'POST',
      '/v1/public/booking/maria-demo',
      { startsAt: slot, name: 'Иван', email: 'ivan@client.ru', consent: true },
      false,
    )
    expect(again.status).toBe(409)

    const week = await call(
      'GET',
      '/calendar?from=2026-11-09T00:00:00.000Z&to=2026-11-30T00:00:00.000Z',
    )
    const event = week.body['events'].find((item: Json) => item.source === 'booking')
    expect(event).toMatchObject({
      guestEmail: 'olga@client.ru',
      title: 'Знакомство: Ольга Смирнова',
    })
    expect(event.contactId).toBeTruthy()
    expect(event.dealId).toBeTruthy()
    const bookedDeal = await call('GET', `/crm/deals/${event.dealId}`)
    expect(bookedDeal.body.record.ownerUserId).toBe(event.ownerUserId)

    // Guest gets a confirmation with the invite; the manager gets the guest's details.
    expect(letters.map((letter) => letter.to)).toEqual(['olga@client.ru', expect.any(String)])
    const [guest, host] = letters
    expect(guest!.subject).toContain(
      'Встреча подтверждена: Знакомство, четверг, 12 ноября, 10:00–10:30',
    )
    expect(guest!.replyTo).toBe(host!.to)
    expect(guest!.calendar?.method).toBe('REQUEST')
    expect(guest!.calendar?.ics).toContain('DTSTART:20261112T070000Z')
    expect(guest!.calendar?.ics).toContain('mailto:olga@client.ru')
    expect(host!.text).toContain('Телефон: +79165551234')
    expect(host!.text).toContain('Комментарий: Про кресла')

    // Cancelling the booking tells the guest, with a calendar cancel.
    letters = []
    expect(
      (await call('PATCH', `/calendar/events/${event.id}`, { status: 'cancelled' })).status,
    ).toBe(200)
    expect(letters).toHaveLength(1)
    expect(letters[0]).toMatchObject({ to: 'olga@client.ru', calendar: { method: 'CANCEL' } })
    expect(letters[0]!.calendar?.ics).toContain('STATUS:CANCELLED')

    await call('PUT', '/calendar/booking', { ...saved.body['page'], enabled: false })
    expect((await call('GET', '/v1/public/booking/maria-demo', undefined, false)).status).toBe(404)
  })
})

describe('calendar invite', () => {
  it('folds long lines and escapes text', () => {
    const ics = bookingIcs({
      event: {
        id: 'cev_1',
        ownerUserId: 'u',
        title: 't',
        kind: 'meeting',
        startsAt: '2026-11-12T07:00:00.000Z',
        endsAt: '2026-11-12T07:30:00.000Z',
        status: 'scheduled',
        source: 'booking',
        location: null,
        notes: null,
        contactId: null,
        dealId: null,
        guestName: null,
        guestEmail: null,
        guestPhone: null,
        createdAt: '',
        updatedAt: '',
      },
      method: 'REQUEST',
      organizer: { name: 'Мария', email: 'm@a.ru' },
      attendee: { name: 'Ольга', email: 'o@b.ru' },
      summary: 'Знакомство, кресла; '.repeat(8),
      description: 'Строка 1\nСтрока 2',
      now: '2026-11-11T12:00:00.000Z',
    })
    for (const line of ics.split('\r\n'))
      expect(Buffer.byteLength(line, 'utf8')).toBeLessThanOrEqual(75)
    expect(ics).toContain('DESCRIPTION:Строка 1\\nСтрока 2')
    expect(ics).toContain('SUMMARY:Знакомство\\, кресла\\;')
    expect(ics.endsWith('END:VCALENDAR\r\n')).toBe(true)
  })
})
