import type { StoredConnectorCredential } from '@aera/ingestion'
import {
  boolean,
  index,
  integer,
  primaryKey,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core'
import { workspaces } from './schema'

const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' })

/**
 * A messenger account connected to the shared inbox: a workspace's own Telegram or MAX bot, or a
 * Wazzup account that carries WhatsApp, Instagram, Telegram, VK and Avito chats. The provider
 * token is stored only as an AES-GCM sealed payload; the webhook secret only as a SHA-256 digest.
 */
export const inboxChannels = pgTable(
  'inbox_channels',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    name: text('name').notNull(),
    status: text('status').notNull().default('active'),
    externalId: text('external_id'),
    credential: jsonb('credential').$type<StoredConnectorCredential>().notNull(),
    webhookSecretDigest: text('webhook_secret_digest').notNull(),
    autoCreateDeal: boolean('auto_create_deal').notNull().default(true),
    lastError: text('last_error'),
    lastInboundAt: tstz('last_inbound_at'),
    createdBy: text('created_by'),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [index('inbox_channels_workspace_idx').on(t.workspaceId)],
)

/** One customer chat in one channel (for Wazzup: per connected phone/account and chat). */
export const inboxConversations = pgTable(
  'inbox_conversations',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    channelId: text('channel_id')
      .notNull()
      .references(() => inboxChannels.id, { onDelete: 'cascade' }),
    transport: text('transport').notNull(),
    externalChannelId: text('external_channel_id').notNull().default(''),
    externalChatId: text('external_chat_id').notNull(),
    title: text('title').notNull(),
    phone: text('phone'),
    username: text('username'),
    contactId: text('contact_id'),
    dealId: text('deal_id'),
    assigneeUserId: text('assignee_user_id'),
    status: text('status').notNull().default('open'),
    unreadCount: integer('unread_count').notNull().default(0),
    deliveryFailed: boolean('delivery_failed').notNull().default(false),
    needsHumanReply: boolean('needs_human_reply').notNull().default(false),
    lastMessageAt: tstz('last_message_at').notNull(),
    lastInboundAt: tstz('last_inbound_at'),
    lastMessagePreview: text('last_message_preview').notNull().default(''),
    lastDirection: text('last_direction').notNull().default('in'),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('inbox_conversations_chat_uq').on(
      t.channelId,
      t.externalChannelId,
      t.externalChatId,
    ),
    index('inbox_conversations_workspace_idx').on(t.workspaceId, t.lastMessageAt),
    index('inbox_conversations_contact_idx').on(t.workspaceId, t.contactId),
    index('inbox_conversations_deal_idx').on(t.workspaceId, t.dealId),
  ],
)

export type InboxAttachmentRow = { kind: string; name: string | null; url: string | null }

export const inboxMessages = pgTable(
  'inbox_messages',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => inboxConversations.id, { onDelete: 'cascade' }),
    direction: text('direction').notNull(),
    externalMessageId: text('external_message_id'),
    body: text('body').notNull().default(''),
    attachments: jsonb('attachments').$type<InboxAttachmentRow[]>().notNull().default([]),
    authorUserId: text('author_user_id'),
    authorName: text('author_name'),
    status: text('status').notNull(),
    error: text('error'),
    sentAt: tstz('sent_at').notNull(),
    createdAt: tstz('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('inbox_messages_external_uq').on(t.conversationId, t.externalMessageId),
    index('inbox_messages_conversation_idx').on(t.conversationId, t.sentAt),
  ],
)

/** The workspace's chat bot settings; the API validates the document. */
export const inboxBotSettings = pgTable('inbox_bot_settings', {
  workspaceId: text('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  settings: jsonb('settings').$type<Record<string, unknown>>().notNull(),
  updatedAt: tstz('updated_at').notNull(),
})

/** Workspace-owned display aliases and reversible inbox hiding; never edits provider events. */
export const inboxConversationViews = pgTable(
  'inbox_conversation_views',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    conversationId: text('conversation_id').notNull(),
    displayName: text('display_name'),
    hiddenAt: tstz('hidden_at'),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.conversationId] }),
    index('inbox_conversation_views_workspace_idx').on(t.workspaceId),
  ],
)
