import { and, asc, eq, gt, lt, ne } from 'drizzle-orm'
import type { AeraDatabase } from './index'
import { bookingPages, calendarEvents } from './calendar-schema'

export const CALENDAR_EVENT_KINDS = ['meeting', 'call', 'demo', 'other'] as const
export type CalendarEventKind = (typeof CALENDAR_EVENT_KINDS)[number]

export type CalendarEvent = {
  id: string
  ownerUserId: string
  title: string
  kind: CalendarEventKind
  startsAt: string
  endsAt: string
  status: 'scheduled' | 'cancelled'
  source: 'manual' | 'booking'
  location: string | null
  notes: string | null
  contactId: string | null
  dealId: string | null
  guestName: string | null
  guestEmail: string | null
  guestPhone: string | null
  createdAt: string
  updatedAt: string
}

export type BookingHours = Record<string, Array<[string, string]>>

export type BookingPage = {
  workspaceId: string
  ownerUserId: string
  slug: string
  enabled: boolean
  title: string
  durationMinutes: number
  bufferMinutes: number
  minNoticeMinutes: number
  horizonDays: number
  timezone: string
  hours: BookingHours
  createDeal: boolean
  updatedAt: string
}

export type CalendarRange = { from: string; to: string; ownerUserIds?: readonly string[] }

export interface CalendarStore {
  /** Scheduled and cancelled events overlapping [from, to), oldest first. */
  listEvents(workspaceId: string, range: CalendarRange): Promise<CalendarEvent[]>
  getEvent(workspaceId: string, id: string): Promise<CalendarEvent | null>
  saveEvent(workspaceId: string, event: CalendarEvent): Promise<void>
  getBookingPage(workspaceId: string, ownerUserId: string): Promise<BookingPage | null>
  bookingPageBySlug(slug: string): Promise<BookingPage | null>
  /** false when the slug belongs to someone else. */
  saveBookingPage(page: BookingPage): Promise<boolean>
}

const overlaps = (event: CalendarEvent, range: CalendarRange) =>
  Date.parse(event.startsAt) < Date.parse(range.to) &&
  Date.parse(event.endsAt) > Date.parse(range.from)

export class MemoryCalendarStore implements CalendarStore {
  private readonly events = new Map<string, CalendarEvent & { workspaceId: string }>()
  private readonly pages = new Map<string, BookingPage>()

  async listEvents(workspaceId: string, range: CalendarRange) {
    return [...this.events.values()]
      .filter(
        (row) =>
          row.workspaceId === workspaceId &&
          overlaps(row, range) &&
          (!range.ownerUserIds || range.ownerUserIds.includes(row.ownerUserId)),
      )
      .sort((a, b) => a.startsAt.localeCompare(b.startsAt))
      .map(({ workspaceId: _id, ...event }) => ({ ...event }))
  }
  async getEvent(workspaceId: string, id: string) {
    const row = this.events.get(id)
    if (!row || row.workspaceId !== workspaceId) return null
    const { workspaceId: _id, ...event } = row
    return { ...event }
  }
  async saveEvent(workspaceId: string, event: CalendarEvent) {
    this.events.set(event.id, { ...event, workspaceId })
  }
  async getBookingPage(workspaceId: string, ownerUserId: string) {
    const page = this.pages.get(`${workspaceId}\u0000${ownerUserId}`)
    return page ? { ...page } : null
  }
  async bookingPageBySlug(slug: string) {
    const page = [...this.pages.values()].find((item) => item.slug === slug)
    return page ? { ...page } : null
  }
  async saveBookingPage(page: BookingPage) {
    const taken = [...this.pages.values()].find(
      (item) =>
        item.slug === page.slug &&
        (item.workspaceId !== page.workspaceId || item.ownerUserId !== page.ownerUserId),
    )
    if (taken) return false
    this.pages.set(`${page.workspaceId}\u0000${page.ownerUserId}`, { ...page })
    return true
  }
}

const iso = (value: string) => new Date(value).toISOString()

const eventRow = (row: typeof calendarEvents.$inferSelect): CalendarEvent => ({
  id: row.id,
  ownerUserId: row.ownerUserId,
  title: row.title,
  kind: row.kind as CalendarEventKind,
  startsAt: iso(row.startsAt),
  endsAt: iso(row.endsAt),
  status: row.status === 'cancelled' ? 'cancelled' : 'scheduled',
  source: row.source === 'booking' ? 'booking' : 'manual',
  location: row.location,
  notes: row.notes,
  contactId: row.contactId,
  dealId: row.dealId,
  guestName: row.guestName,
  guestEmail: row.guestEmail,
  guestPhone: row.guestPhone,
  createdAt: iso(row.createdAt),
  updatedAt: iso(row.updatedAt),
})

const pageRow = (row: typeof bookingPages.$inferSelect): BookingPage => ({
  ...row,
  updatedAt: iso(row.updatedAt),
})

export class DrizzleCalendarStore implements CalendarStore {
  constructor(private readonly db: AeraDatabase) {}

  async listEvents(workspaceId: string, range: CalendarRange) {
    if (range.ownerUserIds && range.ownerUserIds.length === 0) return []
    const rows = await this.db
      .select()
      .from(calendarEvents)
      .where(
        and(
          eq(calendarEvents.workspaceId, workspaceId),
          lt(calendarEvents.startsAt, range.to),
          gt(calendarEvents.endsAt, range.from),
        ),
      )
      .orderBy(asc(calendarEvents.startsAt))
      .limit(2000)
    return rows
      .map(eventRow)
      .filter((row) => !range.ownerUserIds || range.ownerUserIds.includes(row.ownerUserId))
  }

  async getEvent(workspaceId: string, id: string) {
    const [row] = await this.db
      .select()
      .from(calendarEvents)
      .where(and(eq(calendarEvents.workspaceId, workspaceId), eq(calendarEvents.id, id)))
      .limit(1)
    return row ? eventRow(row) : null
  }

  async saveEvent(workspaceId: string, event: CalendarEvent) {
    const { id, ...rest } = event
    await this.db
      .insert(calendarEvents)
      .values({ id, workspaceId, ...rest })
      .onConflictDoUpdate({ target: calendarEvents.id, set: rest })
  }

  async getBookingPage(workspaceId: string, ownerUserId: string) {
    const [row] = await this.db
      .select()
      .from(bookingPages)
      .where(
        and(eq(bookingPages.workspaceId, workspaceId), eq(bookingPages.ownerUserId, ownerUserId)),
      )
      .limit(1)
    return row ? pageRow(row) : null
  }

  async bookingPageBySlug(slug: string) {
    const [row] = await this.db
      .select()
      .from(bookingPages)
      .where(eq(bookingPages.slug, slug))
      .limit(1)
    return row ? pageRow(row) : null
  }

  async saveBookingPage(page: BookingPage) {
    const [taken] = await this.db
      .select({ workspaceId: bookingPages.workspaceId, ownerUserId: bookingPages.ownerUserId })
      .from(bookingPages)
      .where(and(eq(bookingPages.slug, page.slug), ne(bookingPages.ownerUserId, page.ownerUserId)))
      .limit(1)
    if (taken) return false
    const [other] = await this.db
      .select({ workspaceId: bookingPages.workspaceId })
      .from(bookingPages)
      .where(and(eq(bookingPages.slug, page.slug), ne(bookingPages.workspaceId, page.workspaceId)))
      .limit(1)
    if (other) return false
    const { workspaceId: _workspace, ownerUserId: _owner, ...rest } = page
    try {
      await this.db
        .insert(bookingPages)
        .values(page)
        .onConflictDoUpdate({
          target: [bookingPages.workspaceId, bookingPages.ownerUserId],
          set: rest,
        })
    } catch (error) {
      // A concurrent save took the slug between the check and the write.
      if (String((error as { code?: unknown })?.code) === '23505') return false
      throw error
    }
    return true
  }
}
