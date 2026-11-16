import { boolean, index, integer, pgTable, primaryKey, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { users, workspaces } from './schema'

const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' })

/** Verified AERA user ↔ MAX dialog binding. MAX identity remains separate from Telegram authority. */
export const maxAccounts = pgTable(
  'max_accounts',
  {
    maxUserId: text('max_user_id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    chatId: text('chat_id').notNull(),
    username: text('username'),
    firstName: text('first_name'),
    lastName: text('last_name'),
    language: text('language', { enum: ['ru', 'en'] })
      .notNull()
      .default('ru'),
    notificationsEnabled: boolean('notifications_enabled').notNull().default(true),
    digestEnabled: boolean('digest_enabled').notNull().default(true),
    criticalAlertsEnabled: boolean('critical_alerts_enabled').notNull().default(true),
    dataAlertIntervalMinutes: integer('data_alert_interval_minutes').notNull().default(10),
    lastDataAlertAt: tstz('last_data_alert_at'),
    lastAlertFingerprint: text('last_alert_fingerprint'),
    lastDigestDate: text('last_digest_date'),
    linkedAt: tstz('linked_at').notNull(),
    lastSeenAt: tstz('last_seen_at').notNull(),
    stoppedAt: tstz('stopped_at'),
  },
  (t) => [
    uniqueIndex('max_accounts_user_uq').on(t.userId),
    index('max_accounts_workspace_idx').on(t.workspaceId),
  ],
)

/** One-time opaque link grants. Only the SHA-256 digest is persisted. */
export const maxLinkGrants = pgTable(
  'max_link_grants',
  {
    tokenDigest: text('token_digest').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: tstz('created_at').notNull(),
    expiresAt: tstz('expires_at').notNull(),
    consumedAt: tstz('consumed_at'),
  },
  (t) => [
    index('max_link_grants_user_idx').on(t.workspaceId, t.userId, t.expiresAt),
    index('max_link_grants_expiry_idx').on(t.expiresAt),
  ],
)

/** Durable MAX inbound webhook receipt for deduplication across API restarts/replicas. */
export const maxInboundReceipts = pgTable(
  'max_inbound_receipts',
  {
    chatId: text('chat_id').notNull(),
    messageId: text('message_id').notNull(),
    state: text('state', { enum: ['processing', 'done'] }).notNull().default('processing'),
    leaseUntil: tstz('lease_until').notNull(),
    createdAt: tstz('created_at').notNull(),
  },
  (t) => [
    primaryKey({ name: 'max_inbound_receipts_pk', columns: [t.chatId, t.messageId] }),
    index('max_inbound_receipts_created_idx').on(t.createdAt),
  ],
)
