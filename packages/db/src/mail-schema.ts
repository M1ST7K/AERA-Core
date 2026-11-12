import type { StoredConnectorCredential } from '@aera/ingestion'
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

const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' })

/**
 * A manager's own mailbox (IMAP + SMTP with an app password). The password is stored only as an
 * AES-GCM sealed payload; sync cursors are per folder UID with its UIDVALIDITY.
 */
export const mailAccounts = pgTable(
  'mail_accounts',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    address: text('address').notNull(),
    displayName: text('display_name'),
    imapHost: text('imap_host').notNull(),
    imapPort: integer('imap_port').notNull(),
    smtpHost: text('smtp_host').notNull(),
    smtpPort: integer('smtp_port').notNull(),
    credential: jsonb('credential').$type<StoredConnectorCredential>().notNull(),
    status: text('status').notNull().default('active'),
    lastError: text('last_error'),
    lastSyncAt: tstz('last_sync_at'),
    cursors: jsonb('cursors')
      .$type<Record<string, { validity: string; uid: number }>>()
      .notNull()
      .default({}),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('mail_accounts_address_uq').on(t.workspaceId, t.address),
    index('mail_accounts_user_idx').on(t.workspaceId, t.userId),
  ],
)

export type MailAddressRow = { address: string; name: string | null }

/** Only mail exchanged with a CRM contact is kept; personal mail never leaves the mailbox. */
export const mailMessages = pgTable(
  'mail_messages',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    accountId: text('account_id')
      .notNull()
      .references(() => mailAccounts.id, { onDelete: 'cascade' }),
    messageId: text('message_id').notNull(),
    inReplyTo: text('in_reply_to'),
    direction: text('direction').notNull(),
    fromAddress: text('from_address').notNull(),
    fromName: text('from_name'),
    to: jsonb('to').$type<MailAddressRow[]>().notNull().default([]),
    subject: text('subject').notNull().default(''),
    body: text('body').notNull().default(''),
    hasAttachments: boolean('has_attachments').notNull().default(false),
    contactId: text('contact_id'),
    dealId: text('deal_id'),
    authorUserId: text('author_user_id'),
    status: text('status').notNull().default('received'),
    error: text('error'),
    sentAt: tstz('sent_at').notNull(),
    createdAt: tstz('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('mail_messages_message_uq').on(t.accountId, t.messageId),
    index('mail_messages_contact_idx').on(t.workspaceId, t.contactId, t.sentAt),
    index('mail_messages_deal_idx').on(t.workspaceId, t.dealId, t.sentAt),
  ],
)
