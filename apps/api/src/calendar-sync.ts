import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import {
  CALENDAR_BUSY_PROVIDERS,
  type CalendarBusyProvider,
  type CalendarBusySource,
  type CalendarEvent,
  type CalendarStore,
  type CalendarSyncStore,
} from '@aera/db'
import { workspaceRoleHasPermission } from '@aera/domain'
import type { CredentialVault } from '@aera/integration-runtime'
import type { Context, Hono } from 'hono'
import { icsEscape, icsFold, icsStamp } from './booking-mail'
import {
  CALDAV_SERVERS,
  CalDavClient,
  CalDavError,
  createDavRequester,
  normalizeDavUrl,
  type DavRequester,
} from './caldav'
import { bearer, HttpError, jsonObject, type Env } from './http'
import { parseIcsBusy } from './ics-busy'
import { IcsFetchError, normalizeIcsUrl, type IcsFetcher } from './ics-fetch'
import { RateLimiter } from './rate-limit'
import type { TeamTenantStore } from './team'

/**
 * Calendar sync, step 1 (user decision 12.11.2026: «iCal, потом полная»).
 * Out: a secret iCal link with the manager's AERA meetings, added «by URL» in Google, Outlook or
 * Apple Calendar. In: the manager's outside calendar read by its secret iCal address; only busy
 * intervals are kept, and the booking page and the AERA calendar treat them as taken.
 */

export type CalendarSyncDeps = {
  auth: AuthService
  store: TeamTenantStore
  sync: CalendarSyncStore
  calendar: CalendarStore
  vault: CredentialVault
  fetchIcs: IcsFetcher
  /** CalDAV transport for two-way sync; the pinned HTTPS requester by default. */
  dav?: DavRequester
  now?: () => Date
}

const MAX_SOURCES_PER_OWNER = 5
const REFRESH_MS = 15 * 60_000
const CALDAV_REFRESH_MS = 5 * 60_000
const MAX_PUSH_PER_RUN = 200
const AERA_UID = '@aera-platform.ru'
const WINDOW_BACK_MS = 86_400_000
const WINDOW_AHEAD_MS = 92 * 86_400_000
const FEED_BACK_MS = 60 * 86_400_000
const FEED_AHEAD_MS = 365 * 86_400_000
const TOKEN = /^[A-Za-z0-9_-]{32,64}$/

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')
const feedRef = (workspaceId: string, ownerUserId: string) => ({
  workspaceId,
  connectionId: `calendar-feed:${ownerUserId}`,
  providerKey: 'calendar_feed',
})
const sourceRef = (workspaceId: string, id: string) => ({
  workspaceId,
  connectionId: id,
  providerKey: 'calendar_ics',
})

const sourceDto = (source: CalendarBusySource) => ({
  id: source.id,
  provider: source.provider,
  kind: source.kind,
  label: source.label,
  status: source.status,
  lastError: source.lastError,
  lastSyncAt: source.lastSyncAt,
  blockCount: source.blockCount,
  createdAt: source.createdAt,
})

const errorCode = (error: unknown) =>
  error instanceof IcsFetchError || error instanceof CalDavError ? error.code : 'NETWORK'

/** One AERA meeting as an iCalendar VEVENT; the same text goes to the feed and to CalDAV. */
function veventLines(event: CalendarEvent, stampAt: string): string[] {
  const guest = [event.guestName, event.guestEmail, event.guestPhone].filter(Boolean).join(', ')
  const description = [guest, event.notes].filter(Boolean).join('\n')
  return [
    'BEGIN:VEVENT',
    `UID:${event.id}${AERA_UID}`,
    `DTSTAMP:${icsStamp(stampAt)}`,
    `LAST-MODIFIED:${icsStamp(event.updatedAt)}`,
    `DTSTART:${icsStamp(event.startsAt)}`,
    `DTEND:${icsStamp(event.endsAt)}`,
    `SUMMARY:${icsEscape(event.title)}`,
    ...(description ? [`DESCRIPTION:${icsEscape(description)}`] : []),
    ...(event.location ? [`LOCATION:${icsEscape(event.location)}`] : []),
    'STATUS:CONFIRMED',
    'TRANSP:OPAQUE',
    'END:VEVENT',
  ]
}

const singleEventIcs = (event: CalendarEvent) =>
  `${[
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Aera Platform//Calendar//RU',
    'CALSCALE:GREGORIAN',
    ...veventLines(event, event.updatedAt),
    'END:VCALENDAR',
  ]
    .map(icsFold)
    .join('\r\n')}\r\n`

const fingerprint = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 32)

/** The AERA event id inside a calendar item written by AERA, or null for the owner's own events. */
const aeraEventId = (data: string): string | null => {
  const uid = /^UID:(.+)$/m.exec(data.replace(/\r\n[ \t]/g, ''))?.[1]?.trim() ?? ''
  return uid.endsWith(AERA_UID) ? uid.slice(0, -AERA_UID.length) : null
}

const validZone = (zone: unknown): zone is string => {
  if (typeof zone !== 'string' || !zone || zone.length > 64) return false
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone })
    return true
  } catch {
    return false
  }
}

const DEFAULT_LABEL: Record<CalendarBusyProvider, string> = {
  google: 'Google Календарь',
  outlook: 'Outlook',
  apple: 'Apple Календарь',
  yandex: 'Яндекс Календарь',
  other: 'Календарь',
}

const CALDAV_PROVIDERS = ['apple', 'yandex', 'other'] as const
type CalDavProvider = (typeof CALDAV_PROVIDERS)[number]

export function registerCalendarSyncRoutes(app: Hono<Env>, deps: CalendarSyncDeps) {
  const now = deps.now ?? (() => new Date())
  const dav = deps.dav ?? createDavRequester()
  const feedReads = new RateLimiter(now, 60, 60_000)
  const addAttempts = new RateLimiter(now, 10, 60_000)

  const access = async (c: Context<Env>) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId') ?? ''
    const membership = (await deps.store.listMemberships(userId)).find(
      (item) => item.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, 'sales.read'))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', { required: 'sales.read' })
    const workspace = await (await deps.store.forWorkspace(workspaceId)).getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return {
      workspaceId,
      userId,
      timeZone: validZone(workspace.timezone) ? workspace.timezone : 'Europe/Moscow',
    }
  }

  const zoneFor = async (workspaceId: string, ownerUserId: string) => {
    const page = await deps.calendar.getBookingPage(workspaceId, ownerUserId)
    if (page && validZone(page.timezone)) return page.timezone
    const workspace = await (await deps.store.forWorkspace(workspaceId)).getWorkspace()
    return validZone(workspace.timezone) ? workspace.timezone : 'Europe/Moscow'
  }

  /**
   * Two-way CalDAV pass: the owner's own events become busy time, AERA meetings moved in the
   * outside calendar move in AERA, then AERA meetings are written in (and removed when cancelled).
   */
  const syncCalDav = async (source: CalendarBusySource, at: Date) => {
    const secret = deps.vault.unseal(source.credential)
    const calendarUrl = secret['url'] ?? ''
    const client = new CalDavClient(dav, {
      username: secret['username'] ?? '',
      password: secret['password'] ?? '',
    })
    const from = new Date(at.getTime() - WINDOW_BACK_MS)
    const to = new Date(at.getTime() + WINDOW_AHEAD_MS)
    const timeZone = await zoneFor(source.workspaceId, source.ownerUserId)
    const items = await client.events(calendarUrl, from, to)
    const own = new Map<string, (typeof items)[number]>()
    const outside: string[] = []
    for (const item of items) {
      const eventId = aeraEventId(item.data)
      if (eventId) own.set(eventId, item)
      else outside.push(item.data)
    }
    const blocks = parseIcsBusy(outside.join('\r\n'), { from, to, timeZone })
    await deps.sync.replaceBlocks(source, blocks)

    const pushed = new Map(
      (await deps.sync.listPushItems(source.id)).map((item) => [item.eventId, item]),
    )
    const events = new Map(
      (
        await deps.calendar.listEvents(source.workspaceId, {
          from: from.toISOString(),
          to: to.toISOString(),
          ownerUserIds: [source.ownerUserId],
        })
      ).map((event) => [event.id, event]),
    )
    const stampAt = at.toISOString()

    // A meeting dragged to another time in the outside calendar moves in AERA too, unless it was
    // also changed in AERA since the last write (then AERA's version wins and is written back).
    for (const [eventId, item] of own) {
      const record = pushed.get(eventId)
      const event = events.get(eventId)
      if (!record || !event || event.status !== 'scheduled') continue
      if (record.etag && item.etag && record.etag === item.etag) continue
      if (Date.parse(event.updatedAt) > Date.parse(record.updatedAt)) continue
      const [moved] = parseIcsBusy(item.data, {
        from: new Date(0),
        to: new Date(at.getTime() + 5 * 365 * 86_400_000),
        timeZone,
      })
      if (!moved || (moved.startsAt === event.startsAt && moved.endsAt === event.endsAt)) {
        if (item.etag) await deps.sync.savePushItem({ ...record, etag: item.etag })
        continue
      }
      const updated: CalendarEvent = {
        ...event,
        startsAt: moved.startsAt,
        endsAt: moved.endsAt,
        updatedAt: stampAt,
      }
      await deps.calendar.saveEvent(source.workspaceId, updated)
      events.set(eventId, updated)
      await deps.sync.savePushItem({
        ...record,
        etag: item.etag,
        fingerprint: fingerprint(singleEventIcs(updated)),
        updatedAt: stampAt,
      })
      pushed.set(eventId, {
        ...record,
        etag: item.etag,
        fingerprint: fingerprint(singleEventIcs(updated)),
        updatedAt: stampAt,
      })
    }

    let writes = 0
    for (const event of events.values()) {
      if (event.status !== 'scheduled' || writes >= MAX_PUSH_PER_RUN) continue
      const ics = singleEventIcs(event)
      const print = fingerprint(ics)
      const record = pushed.get(event.id)
      if (record && record.fingerprint === print && own.has(event.id)) continue
      const href =
        record?.href ??
        new URL(
          `${encodeURIComponent(event.id)}.ics`,
          calendarUrl.endsWith('/') ? calendarUrl : `${calendarUrl}/`,
        ).toString()
      writes += 1
      const etag = await client.put(href, ics)
      await deps.sync.savePushItem({
        sourceId: source.id,
        workspaceId: source.workspaceId,
        eventId: event.id,
        href,
        etag,
        fingerprint: print,
        updatedAt: stampAt,
      })
    }
    for (const record of pushed.values()) {
      if (writes >= MAX_PUSH_PER_RUN) break
      const event =
        events.get(record.eventId) ??
        (await deps.calendar.getEvent(source.workspaceId, record.eventId))
      if (event && event.status === 'scheduled') continue
      writes += 1
      await client.remove(record.href)
      await deps.sync.deletePushItem(source.id, record.eventId)
    }
    return blocks.length
  }

  /** Reads the outside calendar now and stores its busy time; never throws. */
  const syncSource = async (source: CalendarBusySource): Promise<CalendarBusySource> => {
    const at = now()
    let next: CalendarBusySource
    if (source.kind === 'caldav') {
      try {
        const blockCount = await syncCalDav(source, at)
        next = {
          ...source,
          status: 'active',
          lastError: null,
          lastSyncAt: at.toISOString(),
          blockCount,
        }
      } catch (error) {
        next = {
          ...source,
          status: 'error',
          lastError: errorCode(error),
          lastSyncAt: at.toISOString(),
        }
      }
      await deps.sync.saveSource(next)
      return next
    }
    try {
      const url = deps.vault.unseal(source.credential)['url'] ?? ''
      const text = await deps.fetchIcs(url)
      const blocks = parseIcsBusy(text, {
        from: new Date(at.getTime() - WINDOW_BACK_MS),
        to: new Date(at.getTime() + WINDOW_AHEAD_MS),
        timeZone: await zoneFor(source.workspaceId, source.ownerUserId),
      })
      await deps.sync.replaceBlocks(source, blocks)
      next = {
        ...source,
        status: 'active',
        lastError: null,
        lastSyncAt: at.toISOString(),
        blockCount: blocks.length,
      }
    } catch (error) {
      // Keep the last known busy time: a short outage at Google must not free the whole week.
      next = {
        ...source,
        status: 'error',
        lastError: errorCode(error),
        lastSyncAt: at.toISOString(),
      }
    }
    await deps.sync.saveSource(next)
    return next
  }

  app.get('/workspaces/:workspaceId/calendar/sync', async (c) => {
    const { workspaceId, userId } = await access(c)
    const feed = await deps.sync.getFeed(workspaceId, userId)
    const sources = await deps.sync.listSources(workspaceId, userId)
    return c.json({
      feed: feed
        ? { token: deps.vault.unseal(feed.credential)['token'] ?? null, createdAt: feed.createdAt }
        : null,
      sources: sources.map(sourceDto),
    })
  })

  app.post('/workspaces/:workspaceId/calendar/sync/feed', async (c) => {
    const { workspaceId, userId } = await access(c)
    const token = randomBytes(24).toString('base64url')
    const at = now().toISOString()
    await deps.sync.saveFeed({
      workspaceId,
      ownerUserId: userId,
      tokenHash: hashToken(token),
      credential: deps.vault.seal(feedRef(workspaceId, userId), { token }, at),
      createdAt: at,
    })
    return c.json({ feed: { token, createdAt: at } }, 201)
  })

  app.delete('/workspaces/:workspaceId/calendar/sync/feed', async (c) => {
    const { workspaceId, userId } = await access(c)
    await deps.sync.deleteFeed(workspaceId, userId)
    return c.json({ deleted: true })
  })

  app.post('/workspaces/:workspaceId/calendar/sync/sources', async (c) => {
    const { workspaceId, userId } = await access(c)
    if (!addAttempts.allow(userId)) throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const body = await jsonObject(c)
    const url = typeof body['url'] === 'string' ? normalizeIcsUrl(body['url']) : null
    const provider = (CALENDAR_BUSY_PROVIDERS as readonly unknown[]).includes(body['provider'])
      ? (body['provider'] as CalendarBusyProvider)
      : 'other'
    if (!url) throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { url: 'INVALID' })
    const existing = await deps.sync.listSources(workspaceId, userId)
    if (existing.length >= MAX_SOURCES_PER_OWNER)
      throw new HttpError(409, 'CALENDAR_SOURCES_LIMIT', 'errors.conflict', { url: 'LIMIT' })
    const label =
      typeof body['label'] === 'string' && body['label'].trim()
        ? body['label'].trim().slice(0, 80)
        : DEFAULT_LABEL[provider]
    // Read it once before saving, so a wrong link is answered right away.
    let text: string
    try {
      text = await deps.fetchIcs(url)
    } catch (error) {
      throw new HttpError(400, `CALENDAR_ICS_${errorCode(error)}`, 'errors.validation', {
        url: errorCode(error),
      })
    }
    const at = now()
    const id = `cbs_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    const blocks = parseIcsBusy(text, {
      from: new Date(at.getTime() - WINDOW_BACK_MS),
      to: new Date(at.getTime() + WINDOW_AHEAD_MS),
      timeZone: await zoneFor(workspaceId, userId),
    })
    const source: CalendarBusySource = {
      id,
      workspaceId,
      ownerUserId: userId,
      provider,
      kind: 'ics',
      label,
      credential: deps.vault.seal(sourceRef(workspaceId, id), { url }, at.toISOString()),
      status: 'active',
      lastError: null,
      lastSyncAt: at.toISOString(),
      blockCount: blocks.length,
      createdAt: at.toISOString(),
    }
    await deps.sync.saveSource(source)
    await deps.sync.replaceBlocks(source, blocks)
    return c.json({ source: sourceDto(source) }, 201)
  })

  // Two-way: the manager signs in to Apple iCloud, Яндекс or another CalDAV server with an
  // app-specific password. With several calendars and none chosen, the list comes back to pick.
  app.post('/workspaces/:workspaceId/calendar/sync/caldav', async (c) => {
    const { workspaceId, userId } = await access(c)
    if (!addAttempts.allow(userId)) throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const body = await jsonObject(c)
    const provider: CalDavProvider = (CALDAV_PROVIDERS as readonly unknown[]).includes(
      body['provider'],
    )
      ? (body['provider'] as CalDavProvider)
      : 'other'
    const field = (name: string, max: number) => {
      const value = typeof body[name] === 'string' ? body[name].trim() : ''
      // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
      if (!value || value.length > max || /[\u0000-\u001f\u007f]/.test(value))
        throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { [name]: 'REQUIRED' })
      return value
    }
    const username = field('username', 200)
    const password = field('password', 200)
    const server =
      provider === 'other'
        ? normalizeDavUrl(typeof body['url'] === 'string' ? body['url'] : '')
        : CALDAV_SERVERS[provider]
    if (!server)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { url: 'INVALID' })
    const existing = await deps.sync.listSources(workspaceId, userId)
    if (existing.length >= MAX_SOURCES_PER_OWNER)
      throw new HttpError(409, 'CALENDAR_SOURCES_LIMIT', 'errors.conflict', { url: 'LIMIT' })
    const client = new CalDavClient(dav, { username, password })
    let calendars
    try {
      calendars = await client.discover(server)
    } catch (error) {
      const code = errorCode(error)
      throw new HttpError(
        code === 'AUTH' ? 422 : 400,
        `CALENDAR_CALDAV_${code}`,
        'errors.validation',
        {
          username: code,
        },
      )
    }
    const wanted = typeof body['calendarUrl'] === 'string' ? body['calendarUrl'] : ''
    const chosen = wanted
      ? calendars.find((item) => item.url === wanted)
      : calendars.length === 1
        ? calendars[0]
        : undefined
    if (!chosen) return c.json({ calendars }, 200)
    const at = now()
    const id = `cbs_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    const label =
      typeof body['label'] === 'string' && body['label'].trim()
        ? body['label'].trim().slice(0, 80)
        : `${DEFAULT_LABEL[provider]} · ${chosen.name}`.slice(0, 80)
    const source: CalendarBusySource = {
      id,
      workspaceId,
      ownerUserId: userId,
      provider,
      kind: 'caldav',
      label,
      credential: deps.vault.seal(
        sourceRef(workspaceId, id),
        { url: chosen.url, username, password },
        at.toISOString(),
      ),
      status: 'active',
      lastError: null,
      lastSyncAt: null,
      blockCount: 0,
      createdAt: at.toISOString(),
    }
    await deps.sync.saveSource(source)
    return c.json({ source: sourceDto(await syncSource(source)) }, 201)
  })

  const ownSource = async (c: Context<Env>) => {
    const { workspaceId, userId } = await access(c)
    const source = await deps.sync.getSource(workspaceId, c.req.param('sourceId') ?? '')
    if (!source || source.ownerUserId !== userId)
      throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    return source
  }

  app.post('/workspaces/:workspaceId/calendar/sync/sources/:sourceId/refresh', async (c) => {
    const source = await ownSource(c)
    return c.json({ source: sourceDto(await syncSource(source)) })
  })

  app.delete('/workspaces/:workspaceId/calendar/sync/sources/:sourceId', async (c) => {
    const source = await ownSource(c)
    await deps.sync.deleteSource(source.workspaceId, source.id)
    return c.json({ deleted: true })
  })

  // The subscription link itself. Calendar apps fetch it without cookies, so the token is the key.
  app.get('/public/calendar/:token', async (c) => {
    const token = (c.req.param('token') ?? '').replace(/\.ics$/i, '')
    if (!TOKEN.test(token)) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    if (!feedReads.allow(token)) throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const feed = await deps.sync.feedByTokenHash(hashToken(token))
    if (!feed) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    const at = now()
    const events = (
      await deps.calendar.listEvents(feed.workspaceId, {
        from: new Date(at.getTime() - FEED_BACK_MS).toISOString(),
        to: new Date(at.getTime() + FEED_AHEAD_MS).toISOString(),
        ownerUserIds: [feed.ownerUserId],
      })
    ).filter((event) => event.status === 'scheduled')
    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Aera Platform//Calendar//RU',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
      'X-WR-CALNAME:AERA',
      'REFRESH-INTERVAL;VALUE=DURATION:PT15M',
      'X-PUBLISHED-TTL:PT15M',
    ]
    for (const event of events) lines.push(...veventLines(event, event.updatedAt))
    lines.push('END:VCALENDAR')
    c.header('Content-Type', 'text/calendar; charset=utf-8')
    c.header('Content-Disposition', 'inline; filename="aera.ics"')
    c.header('Cache-Control', 'private, max-age=300')
    return c.body(`${lines.map(icsFold).join('\r\n')}\r\n`)
  })

  /** Refreshes sources older than 15 minutes; the scheduler calls it every few minutes. */
  const runDue = async () => {
    const at = now().getTime()
    const due = (await deps.sync.allSources(500)).filter(
      (source) =>
        !source.lastSyncAt ||
        at - Date.parse(source.lastSyncAt) >=
          (source.kind === 'caldav' ? CALDAV_REFRESH_MS : REFRESH_MS),
    )
    for (const source of due.slice(0, 100)) await syncSource(source)
    return due.length
  }

  /** Busy blocks for the booking page and the AERA calendar. */
  const busy = (
    workspaceId: string,
    owners: readonly string[] | undefined,
    from: string,
    to: string,
  ) => deps.sync.listBlocks(workspaceId, owners, from, to)

  return { runDue, busy }
}

export function startCalendarSyncScheduler(runDue: () => Promise<number>, everyMs = 5 * 60_000) {
  let running = false
  const timer = setInterval(() => {
    if (running) return
    running = true
    void runDue()
      .catch((error: unknown) =>
        console.warn(
          '[api] calendar sync failed',
          error instanceof Error ? error.message.slice(0, 200) : 'unknown',
        ),
      )
      .finally(() => {
        running = false
      })
  }, everyMs)
  timer.unref?.()
  return () => clearInterval(timer)
}
