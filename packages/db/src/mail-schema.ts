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
    /** Letters from people who are not clients yet go to «Неразобранное». Off: personal mail. */
    collectUnsorted: boolean('collect_unsorted').notNull().default(false),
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
    /** Random token in the open-tracking pixel of a sent letter; null when not tracked. */
    trackToken: text('track_token'),
    openedAt: tstz('opened_at'),
    openCount: integer('open_count').notNull().default(0),
  },
  (t) => [
    uniqueIndex('mail_messages_message_uq').on(t.accountId, t.messageId),
    uniqueIndex('mail_messages_track_uq').on(t.trackToken),
    index('mail_messages_contact_idx').on(t.workspaceId, t.contactId, t.sentAt),
    index('mail_messages_deal_idx').on(t.workspaceId, t.dealId, t.sentAt),
  ],
)

/**
 * «Неразобранное»: a caller or sender a person chose to ignore (`phone:<digits>` or
 * `email:<address>`). Their calls and letters no longer show up as new clients.
 */
export const unsortedDismissals = pgTable(
  'unsorted_dismissals',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    dismissedBy: text('dismissed_by').notNull(),
    dismissedAt: tstz('dismissed_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.key] })],
)

/** Letter templates of a workspace, with `{{first_name}}`-style merge fields. */
export const mailTemplates = pgTable(
  'mail_templates',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    subject: text('subject').notNull().default(''),
    body: text('body').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [index('mail_templates_ws_idx').on(t.workspaceId, t.name)],
)
