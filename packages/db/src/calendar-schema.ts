import type { StoredConnectorCredential } from '@aera/ingestion'
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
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

/**
 * iCal subscription of a manager's AERA meetings (Google, Outlook, Apple «add by URL»). Only the
 * SHA-256 of the secret token is looked up; the token itself is kept sealed to show the link again.
 */
export const calendarFeeds = pgTable(
  'calendar_feeds',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    ownerUserId: text('owner_user_id').notNull(),
    tokenHash: text('token_hash').notNull(),
    credential: jsonb('credential').$type<StoredConnectorCredential>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  (t) => [
    uniqueIndex('calendar_feeds_owner_uq').on(t.workspaceId, t.ownerUserId),
    uniqueIndex('calendar_feeds_token_uq').on(t.tokenHash),
  ],
)

/** A manager's outside calendar read by its secret iCal address: busy time only. */
export const calendarBusySources = pgTable(
  'calendar_busy_sources',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    ownerUserId: text('owner_user_id').notNull(),
    provider: text('provider').notNull(),
    /** ics: read-only secret link; caldav: two-way over CalDAV. */
    kind: text('kind').notNull().default('ics'),
    label: text('label').notNull(),
    /** Sealed { url } (ics) or { url, username, password } (caldav). */
    credential: jsonb('credential').$type<StoredConnectorCredential>().notNull(),
    status: text('status').notNull(),
    lastError: text('last_error'),
    lastSyncAt: timestamp('last_sync_at', { withTimezone: true, mode: 'string' }),
    blockCount: integer('block_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  (t) => [index('calendar_busy_sources_owner_idx').on(t.workspaceId, t.ownerUserId)],
)

/** Busy intervals from an outside calendar; no titles or guests are stored. */
export const calendarBusyBlocks = pgTable(
  'calendar_busy_blocks',
  {
    sourceId: text('source_id')
      .notNull()
      .references(() => calendarBusySources.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id').notNull(),
    ownerUserId: text('owner_user_id').notNull(),
    startsAt: timestamp('starts_at', { withTimezone: true, mode: 'string' }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  (t) => [index('calendar_busy_blocks_range_idx').on(t.workspaceId, t.ownerUserId, t.startsAt)],
)

/** AERA meetings written into an outside CalDAV calendar, so changes and removals follow them. */
export const calendarPushItems = pgTable(
  'calendar_push_items',
  {
    sourceId: text('source_id')
      .notNull()
      .references(() => calendarBusySources.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id').notNull(),
    eventId: text('event_id').notNull(),
    href: text('href').notNull(),
    etag: text('etag'),
    fingerprint: text('fingerprint').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  (t) => [primaryKey({ name: 'calendar_push_items_pk', columns: [t.sourceId, t.eventId] })],
)
