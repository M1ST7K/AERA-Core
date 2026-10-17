import { sql } from 'drizzle-orm'
import { boolean, check, index, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { users, workspaces } from './schema'

const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' })

export const NOTIFICATION_KINDS = ['digest', 'signal', 'data_problem', 'trial'] as const
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number]

/** The cabinet notification feed; one row per user and event (dedup_key). */
export const userNotifications = pgTable(
  'user_notifications',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: NOTIFICATION_KINDS }).notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    link: text('link'),
    dedupKey: text('dedup_key').notNull(),
    createdAt: tstz('created_at').notNull(),
    readAt: tstz('read_at'),
  },
  (table) => [
    uniqueIndex('user_notifications_dedup_uq').on(table.userId, table.dedupKey),
    index('user_notifications_feed_idx').on(table.userId, table.createdAt),
    check(
      'user_notifications_kind_check',
      sql`${table.kind} in ('digest', 'signal', 'data_problem', 'trial')`,
    ),
  ],
)

/** Which kinds of notifications a user wants; a missing row means all of them. */
export const userNotificationSettings = pgTable('user_notification_settings', {
  userId: text('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  digest: boolean('digest').notNull().default(true),
  signals: boolean('signals').notNull().default(true),
  dataProblems: boolean('data_problems').notNull().default(true),
  trial: boolean('trial').notNull().default(true),
  updatedAt: tstz('updated_at').notNull(),
})

/** Browser Web Push subscriptions (one per device/browser). */
export const webPushSubscriptions = pgTable(
  'web_push_subscriptions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    endpoint: text('endpoint').notNull(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    userAgent: text('user_agent'),
    createdAt: tstz('created_at').notNull(),
    lastSuccessAt: tstz('last_success_at'),
  },
  (table) => [
    uniqueIndex('web_push_subscriptions_endpoint_uq').on(table.endpoint),
    index('web_push_subscriptions_user_idx').on(table.userId),
  ],
)

/** The server's VAPID key pair; the private key is AES-256-GCM ciphertext. */
export const webPushKeys = pgTable('web_push_keys', {
  id: text('id').primaryKey(),
  publicKey: text('public_key').notNull(),
  privateIv: text('private_iv').notNull(),
  privateTag: text('private_tag').notNull(),
  privateCiphertext: text('private_ciphertext').notNull(),
  createdAt: tstz('created_at').notNull(),
})
