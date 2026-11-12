import { randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import {
  CALENDAR_EVENT_KINDS,
  type BookingHours,
  type BookingPage,
  type CalendarEvent,
  type CalendarEventKind,
  type CalendarStore,
} from '@aera/db'
import {
  crmDisplayName,
  isCrmPhone,
  workspaceRoleHasPermission,
  type CrmActor,
  type CrmRecord,
} from '@aera/domain'
import type { Context, Hono } from 'hono'
import { bookingLetters, type BookingNotifier } from './booking-mail'
import type { CrmService } from './crm-service'
import { bearer, HttpError, jsonObject, type Env } from './http'
import { RateLimiter } from './rate-limit'
import type { ProfileDirectory, TeamTenantStore } from './team'

/**
 * «Календарь» and the public booking link (HubSpot Meetings / Calendly style). A client picks a
 * free slot of a manager; AERA finds or creates the contact, opens a deal when asked to and puts
 * the meeting into the manager's calendar. Busy time is the manager's own scheduled events.
 */

export type CalendarDeps = {
  auth: AuthService
  store: TeamTenantStore
  calendar: CalendarStore
  profiles: ProfileDirectory
  crm?: CrmService
  /** Confirmation letters with a calendar invite; booking never fails because of them. */
  notify?: BookingNotifier
  /** Link to the cabinet calendar for the manager's letter. */
  cabinetUrl?: string
  /** Busy time from the managers' outside calendars (iCal sync). */
  busy?: (
    workspaceId: string,
    ownerUserIds: readonly string[] | undefined,
    from: string,
    to: string,
  ) => Promise<Array<{ startsAt: string; endsAt: string; ownerUserId: string }>>
  now?: () => Date
}

const SLUG = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/
const EMAIL = /^[^\s@<>()",;:\\[\]]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,63}$/i
const RESERVED_SLUGS = new Set(['admin', 'api', 'aera', 'book', 'help', 'support', 'login', 'new'])
const MAX_RANGE_MS = 62 * 86_400_000
const SLOT_STEP_MINUTES = 30
const system: CrmActor = { userId: null, origin: 'integration' }

const invalid = (fields: Record<string, string>) =>
  new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', fields)

const text = (value: unknown, max: number) =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null

const isoOf = (value: unknown) => {
  if (typeof value !== 'string' || value.length > 40) return null
  const time = Date.parse(value)
  return Number.isNaN(time) ? null : new Date(time).toISOString()
}

const validZone = (zone: unknown): zone is string => {
  if (typeof zone !== 'string' || zone.length > 64) return false
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone })
    return true
  } catch {
    return false
  }
}

// --- Time zone arithmetic ----------------------------------------------------------------------

export const zoneParts = (time: number, timeZone: string) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
  }).formatToParts(new Date(time))
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? ''
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: Number(get('hour')) * 60 + Number(get('minute')),
    weekday: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(get('weekday')) + 1,
  }
}

/** UTC instant of a wall-clock time in a zone (exact for every real offset, DST included). */
export function zonedTime(date: string, minutes: number, timeZone: string): number {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number]
  const wall = Date.UTC(year, month - 1, day, 0, minutes)
  let guess = wall
  for (let i = 0; i < 3; i += 1) {
    const seen = zoneParts(guess, timeZone)
    const [y, m, d] = seen.date.split('-').map(Number) as [number, number, number]
    const seenWall = Date.UTC(y, m - 1, d, 0, seen.minutes)
    guess += wall - seenWall
  }
  return guess
}

const addDays = (date: string, days: number) => {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number]
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10)
}

const minutesOf = (value: string) => {
  const match = TIME.exec(value)
  return match ? Number(match[1]) * 60 + Number(match[2]) : -1
}

export function availableSlots(
  page: Pick<
    BookingPage,
    'durationMinutes' | 'bufferMinutes' | 'minNoticeMinutes' | 'horizonDays' | 'timezone' | 'hours'
  >,
  busy: ReadonlyArray<{ startsAt: string; endsAt: string }>,
  now: Date,
): Array<{ date: string; slots: string[] }> {
  const earliest = now.getTime() + page.minNoticeMinutes * 60_000
  const today = zoneParts(now.getTime(), page.timezone).date
  const blocked = busy.map((item) => [
    Date.parse(item.startsAt) - page.bufferMinutes * 60_000,
    Date.parse(item.endsAt) + page.bufferMinutes * 60_000,
  ])
  const days: Array<{ date: string; slots: string[] }> = []
  for (let offset = 0; offset < page.horizonDays; offset += 1) {
    const date = addDays(today, offset)
    const weekday = zoneParts(zonedTime(date, 12 * 60, page.timezone), page.timezone).weekday
    const slots: string[] = []
    for (const [from, to] of page.hours[String(weekday)] ?? []) {
      const start = minutesOf(from)
      const end = minutesOf(to)
      for (let at = start; at >= 0 && at + page.durationMinutes <= end; at += SLOT_STEP_MINUTES) {
        const begin = zonedTime(date, at, page.timezone)
        const finish = begin + page.durationMinutes * 60_000
        if (begin < earliest) continue
        if (blocked.some(([b, e]) => begin < e! && finish > b!)) continue
        slots.push(new Date(begin).toISOString())
      }
    }
    days.push({ date, slots })
  }
  return days
}

const DEFAULT_HOURS: BookingHours = {
  '1': [['10:00', '18:00']],
  '2': [['10:00', '18:00']],
  '3': [['10:00', '18:00']],
  '4': [['10:00', '18:00']],
  '5': [['10:00', '18:00']],
}

const eventDto = (event: CalendarEvent) => ({ ...event })
const pageDto = (page: BookingPage) => {
  const { workspaceId: _workspace, ...rest } = page
  return rest
}

function parseHours(value: unknown): BookingHours | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const hours: BookingHours = {}
  for (const [day, ranges] of Object.entries(value as Record<string, unknown>)) {
    if (!/^[1-7]$/.test(day) || !Array.isArray(ranges) || ranges.length > 4) return null
    const parsed: Array<[string, string]> = []
    for (const range of ranges) {
      if (!Array.isArray(range) || range.length !== 2) return null
      const [from, to] = range as [unknown, unknown]
      if (typeof from !== 'string' || typeof to !== 'string') return null
      if (minutesOf(from) < 0 || minutesOf(to) <= minutesOf(from)) return null
      parsed.push([from, to])
    }
    if (parsed.length) hours[day] = parsed
  }
  return hours
}

export function registerCalendarRoutes(app: Hono<Env>, deps: CalendarDeps) {
  const now = deps.now ?? (() => new Date())
  const bookingBySlug = new RateLimiter(now, 10, 60_000)
  const bookingGlobal = new RateLimiter(now, 300, 60_000)
  const readBySlug = new RateLimiter(now, 120, 60_000)

  const sendLetters = async (
    kind: 'booked' | 'cancelled',
    page: BookingPage,
    event: CalendarEvent,
  ) => {
    if (!deps.notify) return
    try {
      const host = await deps.profiles.getUser(event.ownerUserId)
      if (!host?.email) return
      const workspace = await (await deps.store.forWorkspace(page.workspaceId)).getWorkspace()
      const letters = bookingLetters({
        kind,
        page,
        event,
        host: { name: host.displayName || host.email, email: host.email },
        company: workspace.name ?? '',
        cabinetUrl: deps.cabinetUrl ?? null,
        now: now().toISOString(),
      })
      for (const letter of letters)
        await deps
          .notify(letter)
          .catch((error: unknown) =>
            console.warn(
              '[api] booking letter failed',
              error instanceof Error ? error.message.slice(0, 200) : 'unknown',
            ),
          )
    } catch {
      // A letter is a courtesy; the booking itself is already saved.
    }
  }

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
    const repo = await deps.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return {
      workspaceId,
      userId,
      repo,
      workspace,
      manager: workspaceRoleHasPermission(membership.role, 'sales.manage'),
      writer: workspaceRoleHasPermission(membership.role, 'sales.write'),
    }
  }

  const activeMember = async (workspaceId: string, userId: string) =>
    (await deps.store.listMemberships(userId)).some(
      (item) => item.workspaceId === workspaceId && item.status === 'active',
    )

  // --- Calendar ---------------------------------------------------------------------------------

  app.get('/workspaces/:workspaceId/calendar', async (c) => {
    const { workspaceId, userId, repo, workspace, manager } = await access(c)
    const from = isoOf(c.req.query('from'))
    const to = isoOf(c.req.query('to'))
    if (
      !from ||
      !to ||
      Date.parse(to) <= Date.parse(from) ||
      Date.parse(to) - Date.parse(from) > MAX_RANGE_MS
    )
      throw invalid({ range: 'INVALID' })
    const owner = c.req.query('owner') ?? userId
    if (owner !== userId && !manager)
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', {
        required: 'sales.manage',
      })
    const owners = owner === 'all' ? undefined : [owner]
    const events = await deps.calendar.listEvents(workspaceId, {
      from,
      to,
      ...(owners ? { ownerUserIds: owners } : {}),
    })
    const tasks = await repo.work().read((engine) =>
      engine
        .snapshot()
        .tasks.filter(
          (task) =>
            task.status === 'open' &&
            task.dueAt !== null &&
            task.dueAt >= from &&
            task.dueAt < to &&
            (!owners || (task.ownerId !== null && owners.includes(task.ownerId))),
        )
        .slice(0, 500)
        .map((task) => ({
          id: task.id,
          title: task.title,
          type: task.type,
          dueAt: task.dueAt,
          ownerId: task.ownerId,
        })),
    )
    const busy = deps.busy ? await deps.busy(workspaceId, owners, from, to).catch(() => []) : []
    return c.json({
      timeZone: validZone(workspace.timezone) ? workspace.timezone : 'UTC',
      canSeeTeam: manager,
      events: events.map(eventDto),
      tasks,
      // Outside calendars give time only: «Занято», never a title.
      busy: busy
        .slice(0, 2000)
        .map(({ startsAt, endsAt, ownerUserId }) => ({ startsAt, endsAt, ownerUserId })),
    })
  })

  const eventInput = (body: Record<string, unknown>, partial: boolean) => {
    const fields: Record<string, string> = {}
    const title = body['title'] === undefined && partial ? undefined : text(body['title'], 200)
    if (title === null) fields['title'] = 'REQUIRED'
    const kind = body['kind'] === undefined ? (partial ? undefined : 'meeting') : body['kind']
    if (kind !== undefined && !(CALENDAR_EVENT_KINDS as readonly unknown[]).includes(kind))
      fields['kind'] = 'INVALID'
    const startsAt = body['startsAt'] === undefined && partial ? undefined : isoOf(body['startsAt'])
    const endsAt = body['endsAt'] === undefined && partial ? undefined : isoOf(body['endsAt'])
    if (startsAt === null) fields['startsAt'] = 'INVALID'
    if (endsAt === null) fields['endsAt'] = 'INVALID'
    const optional = (key: string, max: number) =>
      body[key] === undefined ? undefined : body[key] === null ? null : text(body[key], max)
    const status = body['status']
    if (status !== undefined && status !== 'scheduled' && status !== 'cancelled')
      fields['status'] = 'INVALID'
    if (Object.keys(fields).length) throw invalid(fields)
    return {
      title: title ?? undefined,
      kind: kind as CalendarEventKind | undefined,
      startsAt: startsAt ?? undefined,
      endsAt: endsAt ?? undefined,
      location: optional('location', 300),
      notes: optional('notes', 4000),
      contactId: optional('contactId', 80),
      dealId: optional('dealId', 80),
      status: status as CalendarEvent['status'] | undefined,
      ownerUserId: text(body['ownerUserId'], 80) ?? undefined,
    }
  }

  const checkSpan = (startsAt: string, endsAt: string) => {
    const span = Date.parse(endsAt) - Date.parse(startsAt)
    if (span <= 0 || span > 24 * 60 * 60_000) throw invalid({ endsAt: 'INVALID' })
  }

  app.post('/workspaces/:workspaceId/calendar/events', async (c) => {
    const { workspaceId, userId, manager, writer } = await access(c)
    if (!writer)
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', { required: 'sales.write' })
    const input = eventInput(await jsonObject(c), false)
    checkSpan(input.startsAt!, input.endsAt!)
    const owner = input.ownerUserId ?? userId
    if (owner !== userId && (!manager || !(await activeMember(workspaceId, owner))))
      throw invalid({ ownerUserId: 'INVALID' })
    const at = now().toISOString()
    const event: CalendarEvent = {
      id: `cev_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
      ownerUserId: owner,
      title: input.title!,
      kind: input.kind ?? 'meeting',
      startsAt: input.startsAt!,
      endsAt: input.endsAt!,
      status: 'scheduled',
      source: 'manual',
      location: input.location ?? null,
      notes: input.notes ?? null,
      contactId: input.contactId ?? null,
      dealId: input.dealId ?? null,
      guestName: null,
      guestEmail: null,
      guestPhone: null,
      createdAt: at,
      updatedAt: at,
    }
    await deps.calendar.saveEvent(workspaceId, event)
    return c.json({ event: eventDto(event) }, 201)
  })

  app.patch('/workspaces/:workspaceId/calendar/events/:eventId', async (c) => {
    const { workspaceId, userId, manager, writer } = await access(c)
    if (!writer)
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', { required: 'sales.write' })
    const current = await deps.calendar.getEvent(workspaceId, c.req.param('eventId'))
    if (!current || (current.ownerUserId !== userId && !manager))
      throw new HttpError(404, 'EVENT_NOT_FOUND', 'errors.notFound')
    const input = eventInput(await jsonObject(c), true)
    const owner = input.ownerUserId ?? current.ownerUserId
    if (owner !== current.ownerUserId && (!manager || !(await activeMember(workspaceId, owner))))
      throw invalid({ ownerUserId: 'INVALID' })
    const next: CalendarEvent = {
      ...current,
      ownerUserId: owner,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.kind !== undefined ? { kind: input.kind } : {}),
      ...(input.startsAt !== undefined ? { startsAt: input.startsAt } : {}),
      ...(input.endsAt !== undefined ? { endsAt: input.endsAt } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.location !== undefined ? { location: input.location } : {}),
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
      ...(input.contactId !== undefined ? { contactId: input.contactId } : {}),
      ...(input.dealId !== undefined ? { dealId: input.dealId } : {}),
      updatedAt: now().toISOString(),
    }
    checkSpan(next.startsAt, next.endsAt)
    await deps.calendar.saveEvent(workspaceId, next)
    if (
      current.source === 'booking' &&
      current.status === 'scheduled' &&
      next.status === 'cancelled'
    ) {
      const page = await deps.calendar.getBookingPage(workspaceId, current.ownerUserId)
      if (page) await sendLetters('cancelled', page, next)
    }
    return c.json({ event: eventDto(next) })
  })

  // --- Booking link settings -------------------------------------------------------------------

  app.get('/workspaces/:workspaceId/calendar/booking', async (c) => {
    const { workspaceId, userId, workspace } = await access(c)
    const page = await deps.calendar.getBookingPage(workspaceId, userId)
    if (page) return c.json({ page: pageDto(page), saved: true })
    const user = await deps.profiles.getUser(userId)
    const base = (user?.displayName ?? user?.email?.split('@')[0] ?? 'meet')
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24)
    return c.json({
      saved: false,
      page: {
        ownerUserId: userId,
        slug: `${base.length >= 3 ? base : 'meet'}-${randomUUID().slice(0, 4)}`,
        enabled: false,
        title: 'Встреча',
        durationMinutes: 30,
        bufferMinutes: 10,
        minNoticeMinutes: 120,
        horizonDays: 14,
        timezone: validZone(workspace.timezone) ? workspace.timezone : 'Europe/Moscow',
        hours: DEFAULT_HOURS,
        createDeal: true,
        updatedAt: null,
      },
    })
  })

  app.put('/workspaces/:workspaceId/calendar/booking', async (c) => {
    const { workspaceId, userId, writer } = await access(c)
    if (!writer)
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', { required: 'sales.write' })
    const body = await jsonObject(c)
    const fields: Record<string, string> = {}
    const slug = typeof body['slug'] === 'string' ? body['slug'].trim().toLowerCase() : ''
    if (!SLUG.test(slug) || RESERVED_SLUGS.has(slug)) fields['slug'] = 'INVALID'
    const title = text(body['title'], 120)
    if (!title) fields['title'] = 'REQUIRED'
    const int = (key: string, min: number, max: number) => {
      const value = body[key]
      if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
        fields[key] = 'INVALID'
        return min
      }
      return value
    }
    const durationMinutes = int('durationMinutes', 15, 240)
    const bufferMinutes = int('bufferMinutes', 0, 120)
    const minNoticeMinutes = int('minNoticeMinutes', 0, 10_080)
    const horizonDays = int('horizonDays', 1, 60)
    if (!validZone(body['timezone'])) fields['timezone'] = 'INVALID'
    const hours = parseHours(body['hours'])
    if (!hours) fields['hours'] = 'INVALID'
    if (Object.keys(fields).length) throw invalid(fields)
    const page: BookingPage = {
      workspaceId,
      ownerUserId: userId,
      slug,
      enabled: body['enabled'] === true,
      title: title!,
      durationMinutes,
      bufferMinutes,
      minNoticeMinutes,
      horizonDays,
      timezone: body['timezone'] as string,
      hours: hours!,
      createDeal: body['createDeal'] !== false,
      updatedAt: now().toISOString(),
    }
    if (!(await deps.calendar.saveBookingPage(page)))
      throw new HttpError(409, 'SLUG_TAKEN', 'errors.conflict', { slug: 'TAKEN' })
    return c.json({ page: pageDto(page), saved: true })
  })

  // --- Public booking -------------------------------------------------------------------------

  const publicPage = async (slug: string) => {
    if (!SLUG.test(slug)) throw new HttpError(404, 'BOOKING_NOT_FOUND', 'errors.notFound')
    const page = await deps.calendar.bookingPageBySlug(slug)
    if (!page || !page.enabled) throw new HttpError(404, 'BOOKING_NOT_FOUND', 'errors.notFound')
    const repo = await deps.store.forWorkspace(page.workspaceId)
    const workspace = await repo.getWorkspace()
    if (
      (workspace.status ?? 'active') !== 'active' ||
      !(await activeMember(page.workspaceId, page.ownerUserId))
    )
      throw new HttpError(404, 'BOOKING_NOT_FOUND', 'errors.notFound')
    return { page, workspace }
  }

  const freeSlots = async (page: BookingPage) => {
    const start = now()
    const end = new Date(start.getTime() + (page.horizonDays + 1) * 86_400_000)
    const from = new Date(start.getTime() - 86_400_000).toISOString()
    const busy: Array<{ startsAt: string; endsAt: string }> = (
      await deps.calendar.listEvents(page.workspaceId, {
        from,
        to: end.toISOString(),
        ownerUserIds: [page.ownerUserId],
      })
    ).filter((event) => event.status === 'scheduled')
    if (deps.busy)
      busy.push(
        ...(await deps
          .busy(page.workspaceId, [page.ownerUserId], from, end.toISOString())
          .catch(() => [])),
      )
    return availableSlots(page, busy, start)
  }

  app.get('/public/booking/:slug', async (c) => {
    const slug = c.req.param('slug')
    if (!readBySlug.allow(slug)) throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const { page, workspace } = await publicPage(slug)
    const host = await deps.profiles.getUser(page.ownerUserId)
    c.header('Cache-Control', 'no-store')
    return c.json({
      title: page.title,
      host: host?.displayName ?? null,
      company: workspace.name,
      durationMinutes: page.durationMinutes,
      timeZone: page.timezone,
      days: await freeSlots(page),
    })
  })

  const findContactByEmail = async (
    workspaceId: string,
    email: string,
  ): Promise<CrmRecord | null> => {
    if (!deps.crm) return null
    const { items } = await deps.crm.store.listRecords(workspaceId, 'contact', {
      q: email,
      sort: 'updatedAt',
      direction: 'desc',
      limit: 20,
    })
    return (
      items.find(
        (item) =>
          item.objectType === 'contact' && item.email?.toLowerCase() === email.toLowerCase(),
      ) ?? null
    )
  }

  app.post('/public/booking/:slug', async (c) => {
    const slug = c.req.param('slug')
    if (!bookingBySlug.allow(slug) || !bookingGlobal.allow('all'))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const { page } = await publicPage(slug)
    const body = await jsonObject(c)
    const fields: Record<string, string> = {}
    const startsAt = isoOf(body['startsAt'])
    const name = text(body['name'], 120)
    const email = text(body['email'], 254)
    const phoneRaw = text(body['phone'], 40)
    const comment = text(body['comment'], 1000)
    if (!startsAt) fields['startsAt'] = 'INVALID'
    if (!name) fields['name'] = 'REQUIRED'
    if (!email || !EMAIL.test(email)) fields['email'] = 'INVALID'
    if (phoneRaw && !isCrmPhone(phoneRaw)) fields['phone'] = 'INVALID'
    if (body['consent'] !== true) fields['consent'] = 'REQUIRED'
    if (Object.keys(fields).length) throw invalid(fields)
    const open = (await freeSlots(page)).some((day) => day.slots.includes(startsAt!))
    if (!open) throw new HttpError(409, 'SLOT_TAKEN', 'errors.conflict', { startsAt: 'TAKEN' })

    let contactId: string | null = null
    let dealId: string | null = null
    if (deps.crm) {
      const crm = deps.crm
      const key = `${slug}:${startsAt}:${email!.toLowerCase()}`
      let contact = await findContactByEmail(page.workspaceId, email!)
      if (!contact) {
        const [first, ...rest] = name!.split(/\s+/)
        contact = (
          await crm.create(
            page.workspaceId,
            'contact',
            {
              firstName: (first ?? name!).slice(0, 100),
              ...(rest.length ? { lastName: rest.join(' ').slice(0, 100) } : {}),
              email: email!,
              ...(phoneRaw ? { phone: phoneRaw } : {}),
              // The person who takes the meeting owns the new client (HubSpot does the same).
              ownerUserId: page.ownerUserId,
            },
            system,
            { scope: 'booking', key: `${key}:contact` },
          )
        ).record
      }
      contactId = contact.id
      if (page.createDeal) {
        const created = await crm.create(
          page.workspaceId,
          'deal',
          {
            name: `Встреча: ${crmDisplayName(contact)}`.slice(0, 200),
            ownerUserId: page.ownerUserId,
          },
          system,
          { scope: 'booking', key: `${key}:deal` },
        )
        dealId = created.record.id
        if (created.created)
          await crm.associate(
            page.workspaceId,
            { type: 'deal', id: dealId },
            { type: 'contact', id: contact.id },
            null,
            system,
          )
      }
    }
    const at = now().toISOString()
    const event: CalendarEvent = {
      id: `cev_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
      ownerUserId: page.ownerUserId,
      title: `${page.title}: ${name}`.slice(0, 200),
      kind: 'meeting',
      startsAt: startsAt!,
      endsAt: new Date(Date.parse(startsAt!) + page.durationMinutes * 60_000).toISOString(),
      status: 'scheduled',
      source: 'booking',
      location: null,
      notes: comment,
      contactId,
      dealId,
      guestName: name,
      guestEmail: email,
      guestPhone: phoneRaw,
      createdAt: at,
      updatedAt: at,
    }
    await deps.calendar.saveEvent(page.workspaceId, event)
    await sendLetters('booked', page, event)
    return c.json(
      { booked: true, startsAt: event.startsAt, endsAt: event.endsAt, timeZone: page.timezone },
      201,
    )
  })
}
