import { describe, expect, it } from 'vitest'
import {
  DrizzleCalendarStore,
  MemoryCalendarStore,
  type BookingPage,
  type CalendarEvent,
  type CalendarStore,
} from './calendar-store'
import { createPgliteDb } from './index'
import * as s from './schema'

const at = '2026-11-11T10:00:00.000Z'
const event = (over: Partial<CalendarEvent>): CalendarEvent => ({
  id: 'ev_1',
  ownerUserId: 'usr_a',
  title: 'Встреча',
  kind: 'meeting',
  startsAt: '2026-11-12T09:00:00.000Z',
  endsAt: '2026-11-12T09:30:00.000Z',
  status: 'scheduled',
  source: 'manual',
  location: null,
  notes: null,
  contactId: null,
  dealId: null,
  guestName: null,
  guestEmail: null,
  guestPhone: null,
  createdAt: at,
  updatedAt: at,
  ...over,
})
const page = (over: Partial<BookingPage>): BookingPage => ({
  workspaceId: 'ws_cal',
  ownerUserId: 'usr_a',
  slug: 'maria',
  enabled: true,
  title: 'Встреча',
  durationMinutes: 30,
  bufferMinutes: 0,
  minNoticeMinutes: 120,
  horizonDays: 14,
  timezone: 'Europe/Moscow',
  hours: { '1': [['09:00', '18:00']] },
  createDeal: true,
  updatedAt: at,
  ...over,
})

async function contract(store: CalendarStore) {
  await store.saveEvent('ws_cal', event({}))
  await store.saveEvent(
    'ws_cal',
    event({
      id: 'ev_2',
      ownerUserId: 'usr_b',
      startsAt: '2026-11-13T09:00:00.000Z',
      endsAt: '2026-11-13T10:00:00.000Z',
    }),
  )
  await store.saveEvent(
    'ws_cal',
    event({ id: 'ev_3', startsAt: '2026-11-20T09:00:00.000Z', endsAt: '2026-11-20T10:00:00.000Z' }),
  )
  const week = await store.listEvents('ws_cal', {
    from: '2026-11-12T00:00:00.000Z',
    to: '2026-11-19T00:00:00.000Z',
  })
  expect(week.map((row) => row.id)).toEqual(['ev_1', 'ev_2'])
  expect(
    await store.listEvents('ws_cal', {
      from: '2026-11-12T00:00:00.000Z',
      to: '2026-11-19T00:00:00.000Z',
      ownerUserIds: ['usr_b'],
    }),
  ).toHaveLength(1)
  expect(
    await store.listEvents('ws_cal', {
      from: '2026-11-12T00:00:00.000Z',
      to: '2026-11-19T00:00:00.000Z',
      ownerUserIds: [],
    }),
  ).toHaveLength(0)
  await store.saveEvent('ws_cal', event({ status: 'cancelled', title: 'Перенесли' }))
  expect(await store.getEvent('ws_cal', 'ev_1')).toMatchObject({
    status: 'cancelled',
    title: 'Перенесли',
  })
  expect(await store.getEvent('ws_other', 'ev_1')).toBeNull()

  expect(await store.saveBookingPage(page({}))).toBe(true)
  expect(
    await store.saveBookingPage(page({ title: 'Демо', hours: { '2': [['10:00', '12:00']] } })),
  ).toBe(true)
  expect(await store.bookingPageBySlug('maria')).toMatchObject({
    title: 'Демо',
    hours: { '2': [['10:00', '12:00']] },
  })
  expect(await store.saveBookingPage(page({ ownerUserId: 'usr_b' }))).toBe(false)
  expect(await store.getBookingPage('ws_cal', 'usr_b')).toBeNull()
}

describe('calendar store', () => {
  it('memory', async () => {
    await contract(new MemoryCalendarStore())
  })
  it('postgres', async () => {
    const pg = await createPgliteDb()
    try {
      await pg.db
        .insert(s.workspaces)
        .values({
          id: 'ws_cal',
          name: 'Cal',
          baseCurrency: 'RUB',
          timezone: 'Europe/Moscow',
          locale: 'ru',
        })
      await contract(new DrizzleCalendarStore(pg.db as never))
    } finally {
      await pg.close()
    }
  })
})
