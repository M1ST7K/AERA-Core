import { boolean, index, integer, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { users, workspaces } from './schema'

const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' })

export const telegramAccounts = pgTable(
  'telegram_accounts',
  {
    telegramUserId: text('telegram_user_id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    username: text('username'),
    firstName: text('first_name'),
    lastName: text('last_name'),
    notificationsEnabled: boolean('notifications_enabled').notNull().default(true),
    digestEnabled: boolean('digest_enabled').notNull().default(true),
    criticalAlertsEnabled: boolean('critical_alerts_enabled').notNull().default(true),
    dataAlertIntervalMinutes: integer('data_alert_interval_minutes').notNull().default(10),
    lastDataAlertAt: tstz('last_data_alert_at'),
    /** Language of the bot and Mini App for this account: `ru` or `en`. */
    language: text('language', { enum: ['ru', 'en'] })
      .notNull()
      .default('ru'),
    isPlatformAdmin: boolean('is_platform_admin').notNull().default(false),
    lastAlertFingerprint: text('last_alert_fingerprint'),
    lastDigestDate: text('last_digest_date'),
    linkedAt: tstz('linked_at').notNull().defaultNow(),
    lastSeenAt: tstz('last_seen_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('telegram_accounts_user_uq').on(t.userId),
    index('telegram_accounts_workspace_idx').on(t.workspaceId),
  ],
)

export const telegramSupportTickets = pgTable(
  'telegram_support_tickets',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    telegramUserId: text('telegram_user_id')
      .notNull()
      .references(() => telegramAccounts.telegramUserId, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    status: text('status').notNull().default('open'),
    subject: text('subject').notNull(),
    message: text('message').notNull(),
    adminReply: text('admin_reply'),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
    resolvedAt: tstz('resolved_at'),
  },
  (t) => [
    index('telegram_support_workspace_status_idx').on(t.workspaceId, t.status, t.createdAt),
    index('telegram_support_user_idx').on(t.telegramUserId, t.createdAt),
  ],
)
