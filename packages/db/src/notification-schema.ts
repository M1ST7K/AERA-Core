import { sql } from 'drizzle-orm'
import {
  boolean,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core'
import { users, workspaces } from './schema'

const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' })

export const NOTIFICATION_KINDS = [
  'digest',
  'signal',
  'data_problem',
  'trial',
  'task_reminder',
  'mention',
] as const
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
      sql`${table.kind} in ('digest', 'signal', 'data_problem', 'trial', 'task_reminder', 'mention')`,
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
  /** Reminders before a task is due, for the task's owner. */
  taskReminders: boolean('task_reminders').notNull().default(true),
  /** A colleague @mentioned you in a note or comment on a deal, client or company. */
  mentions: boolean('mentions').notNull().default(true),
  /** Copy notices to the linked MAX chat. Linking MAX is itself the opt-in. */
  channelMax: boolean('channel_max').notNull().default(true),
  /** Copy notices to the account email. Off until the user turns it on. */
  channelEmail: boolean('channel_email').notNull().default(false),
  updatedAt: tstz('updated_at').notNull(),
})

/**
 * One copy of a cabinet notice to another channel (MAX, email, trial-only Telegram) and what its send proved. Only
 * the status lives here; the text stays in the notice itself.
 */
export const notificationDeliveries = pgTable(
  'notification_deliveries',
  {
    notificationId: text('notification_id')
      .notNull()
      .references(() => userNotifications.id, { onDelete: 'cascade' }),
    /** The notice's workspace: delivery records are workspace data like the notice itself. */
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    channel: text('channel').notNull(),
    status: text('status').notNull(),
    attempts: integer('attempts').notNull().default(0),
    code: text('code'),
    providerMessageId: text('provider_message_id'),
    /** Retry due time while retrying; lease expiry while sending. */
    nextAttemptAt: tstz('next_attempt_at'),
    updatedAt: tstz('updated_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.notificationId, table.channel] }),
    index('notification_deliveries_workspace_idx').on(table.workspaceId),
    index('notification_deliveries_due_idx')
      .on(table.nextAttemptAt)
      .where(sql`${table.status} in ('retrying', 'sending')`),
    check(
      'notification_deliveries_channel_check',
      sql`${table.channel} in ('max', 'email', 'telegram')`,
    ),
    check(
      'notification_deliveries_status_check',
      sql`${table.status} in ('sent', 'retrying', 'sending', 'failed', 'unknown')`,
    ),
  ],
)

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
