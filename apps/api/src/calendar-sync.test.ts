import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import { parseIcsBusy } from './ics-busy'
import { IcsFetchError, createIcsFetcher, normalizeIcsUrl } from './ics-fetch'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

const W = `/v1/workspaces/${DEMO_WORKSPACE_ID}`
// Wednesday 11 Nov 2026, 12:00 UTC = 15:00 Moscow.
const NOW = new Date('2026-11-11T12:00:00.000Z')
const WINDOW = {
  from: new Date('2026-11-10T00:00:00Z'),
  to: new Date('2026-12-31T00:00:00Z'),
  timeZone: 'Europe/Moscow',
}

const ics = (...events: string[]) =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', ...events, 'END:VCALENDAR'].join('\r\n')
const vevent = (...props: string[]) => ['BEGIN:VEVENT', ...props, 'END:VEVENT'].join('\r\n')

describe('iCal busy parser', () => {
  it('reads UTC, TZID (IANA and Windows) and all-day events, skips free and cancelled', () => {
    const busy = parseIcsBusy(
      ics(
        vevent('UID:a', 'DTSTART:20261112T070000Z', 'DTEND:20261112T080000Z', 'SUMMARY:Secret'),
        vevent(
          'UID:b',
          'DTSTART;TZID=Europe/Moscow:20261113T100000',
          'DTEND;TZID=Europe/Moscow:20261113T103000',
        ),
        vevent('UID:c', 'DTSTART;TZID=Russian Standard Time:20261116T120000', 'DURATION:PT45M'),
        vevent('UID:d', 'DTSTART;VALUE=DATE:20261120', 'DTEND;VALUE=DATE:20261121'),
        vevent('UID:e', 'DTSTART:20261117T070000Z', 'DTEND:20261117T080000Z', 'TRANSP:TRANSPARENT'),
        vevent('UID:f', 'DTSTART:20261118T070000Z', 'DTEND:20261118T080000Z', 'STATUS:CANCELLED'),
        'BEGIN:VEVENT\r\nUID:g\r\nDTSTART:20261119T07\r\n 0000Z\r\nDTEND:20261119T080000Z\r\nBEGIN:VALARM\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\nEND:VEVENT',
      ),
      WINDOW,
    )
    expect(busy).toEqual([
      { startsAt: '2026-11-12T07:00:00.000Z', endsAt: '2026-11-12T08:00:00.000Z' },
      { startsAt: '2026-11-13T07:00:00.000Z', endsAt: '2026-11-13T07:30:00.000Z' },
      { startsAt: '2026-11-16T09:00:00.000Z', endsAt: '2026-11-16T09:45:00.000Z' },
      { startsAt: '2026-11-19T07:00:00.000Z', endsAt: '2026-11-19T08:00:00.000Z' },
      { startsAt: '2026-11-19T21:00:00.000Z', endsAt: '2026-11-20T21:00:00.000Z' },
    ])
    expect(JSON.stringify(busy)).not.toContain('Secret')
  })

  it('expands weekly series with BYDAY, COUNT, EXDATE and moved instances', () => {
    const busy = parseIcsBusy(
      ics(
        vevent(
          'UID:s',
          'DTSTART;TZID=Europe/Moscow:20261102T100000',
          'DTEND;TZID=Europe/Moscow:20261102T110000',
          'RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=6',
          'EXDATE;TZID=Europe/Moscow:20261111T100000',
        ),
        vevent(
          'UID:s',
          'RECURRENCE-ID;TZID=Europe/Moscow:20261116T100000',
          'DTSTART;TZID=Europe/Moscow:20261116T150000',
          'DTEND;TZID=Europe/Moscow:20261116T160000',
        ),
      ),
      WINDOW,
    )
    // Series: 2, 4, 9, 11, 16, 18 Nov. Window from 10 Nov; 11th excluded; 16th moved to 15:00.
    expect(busy.map((item) => item.startsAt)).toEqual([
      '2026-11-16T12:00:00.000Z',
      '2026-11-18T07:00:00.000Z',
    ])
  })

  it('expands daily series until UNTIL', () => {
    const busy = parseIcsBusy(
      ics(
        vevent(
          'UID:d',
          'DTSTART:20261110T060000Z',
          'DTEND:20261110T061500Z',
          'RRULE:FREQ=DAILY;INTERVAL=2;UNTIL=20261116T000000Z',
        ),
      ),
      WINDOW,
    )
    expect(busy.map((item) => item.startsAt.slice(0, 10))).toEqual([
      '2026-11-10',
      '2026-11-12',
      '2026-11-14',
    ])
  })
})

describe('iCal fetcher', () => {
  it('accepts webcal and https only, never private networks', async () => {
    expect(normalizeIcsUrl('webcal://p01-caldav.icloud.com/published/2/abc')).toBe(
      'https://p01-caldav.icloud.com/published/2/abc',
    )
    expect(normalizeIcsUrl('http://calendar.google.com/x.ics')).toBeNull()
    expect(normalizeIcsUrl('https://user:pass@example.com/x.ics')).toBeNull()
    const fetcher = createIcsFetcher({ resolve: async () => [{ address: '10.0.0.5', family: 4 }] })
    await expect(fetcher('https://intranet.example.com/cal.ics')).rejects.toBeInstanceOf(
      IcsFetchError,
    )
    await expect(fetcher('https://127.0.0.1/cal.ics')).rejects.toMatchObject({ code: 'BLOCKED' })
  })
})

describe('calendar sync routes', () => {
  let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
  let owner: string
  let feedText = ''
  const call = async (method: string, path: string, body?: unknown, auth = true) => {
    const response = await ctx.app.request(path.startsWith('/v1') ? path : `${W}${path}`, {
      method,
      headers: {
        ...(auth ? { authorization: `Bearer ${owner}` } : {}),
        'content-type': 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    const type = response.headers.get('content-type') ?? ''
    return {
      status: response.status,
      type,
      text,
      body: (text && type.includes('json') ? JSON.parse(text) : null) as Json,
    }
  }

  beforeEach(async () => {
    feedText = ics(
      vevent('UID:x', 'DTSTART:20261112T070000Z', 'DTEND:20261112T080000Z', 'SUMMARY:Dentist'),
    )
    ctx = await bootstrapDemoApi({
      now: () => NOW,
      fetchIcs: async (url) => {
        if (url.includes('broken')) throw new IcsFetchError('HTTP')
        return feedText
      },
    })
    const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
    owner = ((await session.json()) as AuthSessionDto).accessToken
  })

  it('publishes AERA meetings as a secret iCal feed and rotates the link', async () => {
    expect((await call('GET', '/calendar/sync')).body).toEqual({ feed: null, sources: [] })
    await call('POST', '/calendar/events', {
      title: 'Демо, Иван',
      startsAt: '2026-11-13T08:00:00.000Z',
      endsAt: '2026-11-13T09:00:00.000Z',
      location: 'Офис; 2 этаж',
    })
    const created = await call('POST', '/calendar/sync/feed')
    expect(created.status).toBe(201)
    const token = created.body.feed.token as string
    expect((await call('GET', '/calendar/sync')).body.feed.token).toBe(token)
    const feed = await call('GET', `/v1/public/calendar/${token}.ics`, undefined, false)
    expect(feed.status).toBe(200)
    expect(feed.type).toContain('text/calendar')
    expect(feed.text).toContain('SUMMARY:Демо\\, Иван')
    expect(feed.text).toContain('DTSTART:20261113T080000Z')
    expect(feed.text).toContain('LOCATION:Офис\\; 2 этаж')
    const rotated = await call('POST', '/calendar/sync/feed')
    expect((await call('GET', `/v1/public/calendar/${token}`, undefined, false)).status).toBe(404)
    expect(
      (await call('GET', `/v1/public/calendar/${rotated.body.feed.token}`, undefined, false))
        .status,
    ).toBe(200)
    expect((await call('DELETE', '/calendar/sync/feed')).status).toBe(200)
    expect(
      (await call('GET', `/v1/public/calendar/${rotated.body.feed.token}`, undefined, false))
        .status,
    ).toBe(404)
  })

  it('reads busy time from an outside calendar into the calendar and the booking page', async () => {
    const bad = await call('POST', '/calendar/sync/sources', {
      url: 'https://broken.example.com/c.ics',
    })
    expect(bad.status).toBe(400)
    expect(bad.body.error.fields.url).toBe('HTTP')
    expect((await call('POST', '/calendar/sync/sources', { url: 'ftp://x' })).status).toBe(400)

    const added = await call('POST', '/calendar/sync/sources', {
      url: 'webcal://calendar.google.com/calendar/ical/secret/basic.ics',
      provider: 'google',
    })
    expect(added.status).toBe(201)
    expect(added.body.source).toMatchObject({
      provider: 'google',
      label: 'Google Календарь',
      blockCount: 1,
      status: 'active',
    })
    expect(JSON.stringify(added.body)).not.toContain('secret')

    const day = await call(
      'GET',
      '/calendar?from=2026-11-12T00:00:00.000Z&to=2026-11-13T00:00:00.000Z',
    )
    expect(day.body.busy).toHaveLength(1)
    expect(day.body.busy[0]).toMatchObject({
      startsAt: '2026-11-12T07:00:00.000Z',
      endsAt: '2026-11-12T08:00:00.000Z',
    })
    expect(JSON.stringify(day.body)).not.toContain('Dentist')

    const page = await call('PUT', '/calendar/booking', {
      slug: 'sync-test',
      enabled: true,
      title: 'Встреча',
      durationMinutes: 30,
      bufferMinutes: 0,
      minNoticeMinutes: 0,
      horizonDays: 3,
      timezone: 'Europe/Moscow',
      hours: { '4': [['09:00', '12:00']] },
    })
    expect(page.status).toBe(200)
    const slots = await call('GET', '/v1/public/booking/sync-test', undefined, false)
    const thursday = (slots.body.days as Array<{ date: string; slots: string[] }>).find(
      (item) => item.date === '2026-11-12',
    )!
    // 10:00–11:00 Moscow is taken in Google.
    expect(thursday.slots).toEqual([
      '2026-11-12T06:00:00.000Z',
      '2026-11-12T06:30:00.000Z',
      '2026-11-12T08:00:00.000Z',
      '2026-11-12T08:30:00.000Z',
    ])

    feedText = ics()
    const refreshed = await call('POST', `/calendar/sync/sources/${added.body.source.id}/refresh`)
    expect(refreshed.body.source.blockCount).toBe(0)
    expect((await call('DELETE', `/calendar/sync/sources/${added.body.source.id}`)).status).toBe(
      200,
    )
    expect((await call('GET', '/calendar/sync')).body.sources).toEqual([])
  })
})
