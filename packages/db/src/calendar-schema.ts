import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core'
import { workspaces } from './schema'

/** «Календарь»: meetings and calls of a manager, manual or booked by a client through a link. */
export const calendarEvents = pgTable(
  'calendar_events',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    ownerUserId: text('owner_user_id').notNull(),
    title: text('title').notNull(),
    kind: text('kind').notNull(),
    startsAt: timestamp('starts_at', { withTimezone: true, mode: 'string' }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true, mode: 'string' }).notNull(),
    status: text('status').notNull(),
    source: text('source').notNull(),
    location: text('location'),
    notes: text('notes'),
    contactId: text('contact_id'),
    dealId: text('deal_id'),
    guestName: text('guest_name'),
    guestEmail: text('guest_email'),
    guestPhone: text('guest_phone'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  (t) => [index('calendar_events_range_idx').on(t.workspaceId, t.startsAt)],
)

/** One public booking link per manager (Calendly-style). */
export const bookingPages = pgTable(
  'booking_pages',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    ownerUserId: text('owner_user_id').notNull(),
    slug: text('slug').notNull(),
    enabled: boolean('enabled').notNull(),
    title: text('title').notNull(),
    durationMinutes: integer('duration_minutes').notNull(),
    bufferMinutes: integer('buffer_minutes').notNull(),
    minNoticeMinutes: integer('min_notice_minutes').notNull(),
    horizonDays: integer('horizon_days').notNull(),
    timezone: text('timezone').notNull(),
    /** { "1": [["09:00","18:00"]], ... } — ISO weekday 1..7. */
    hours: jsonb('hours').$type<Record<string, Array<[string, string]>>>().notNull(),
    createDeal: boolean('create_deal').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  (t) => [
    uniqueIndex('booking_pages_owner_uq').on(t.workspaceId, t.ownerUserId),
    uniqueIndex('booking_pages_slug_uq').on(t.slug),
  ],
)
