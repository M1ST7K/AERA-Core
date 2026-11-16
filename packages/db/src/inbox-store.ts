import type { StoredConnectorCredential } from '@aera/ingestion'
import { and, desc, eq, inArray, lt, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import {
  inboxBotSettings,
  inboxChannels,
  inboxConversationViews,
  inboxConversations,
  inboxMessages,
} from './inbox-schema'
import type { AeraDatabase } from './store'

/** Opaque transport key; the API layer owns the provider adapters. */
export type InboxProvider = string
export type InboxChannelStatus = 'active' | 'error'
export type InboxDirection = 'in' | 'out'
export type InboxMessageStatus = 'received' | 'sent' | 'failed' | 'unknown'
export type InboxAttachment = { kind: string; name: string | null; url: string | null }

export type InboxChannel = {
  id: string
  workspaceId: string
  provider: InboxProvider
  name: string
  status: InboxChannelStatus
  externalId: string | null
  credential: StoredConnectorCredential
  webhookSecretDigest: string
  autoCreateDeal: boolean
  lastError: string | null
  lastInboundAt: string | null
  createdBy: string | null
  createdAt: string
  updatedAt: string
}

export type InboxConversation = {
  id: string
  workspaceId: string
  channelId: string
  transport: string
  externalChannelId: string
  externalChatId: string
  title: string
  phone: string | null
  username: string | null
  contactId: string | null
  dealId: string | null
  assigneeUserId: string | null
  status: 'open' | 'closed'
  unreadCount: number
  /** Durable unresolved outbound provider failure, cleared only on confirmed outbound success. */
  deliveryFailed?: boolean
  /** Unanswered verified customer inbound, unchanged by read receipts or bot replies. */
  needsHumanReply?: boolean
  lastMessageAt: string
  /** Last verified customer inbound; a bot reply never resets the human SLA. */
  lastInboundAt?: string | null
  lastMessagePreview: string
  lastDirection: InboxDirection
  createdAt: string
  updatedAt: string
}

export type InboxMessage = {
  id: string
  workspaceId: string
  conversationId: string
  direction: InboxDirection
  externalMessageId: string | null
  body: string
  attachments: InboxAttachment[]
  authorUserId: string | null
  authorName: string | null
  status: InboxMessageStatus
  error: string | null
  sentAt: string
  createdAt: string
}

export type InboxConversationView = {
  conversationId: string
  displayName: string | null
  hiddenAt: string | null
}
export type InboxConversationViewPatch = Partial<
  Pick<InboxConversationView, 'displayName' | 'hiddenAt'>
>

export type InboxAttentionFilter = 'new' | 'reply' | 'high' | 'problems'
export type InboxSummary = {
  total: number
  mine: number
  unassigned: number
  closed: number
  new: number
  needsReply: number
  highPriority: number
  problems: number
}

export type InboxConversationQuery = {
  attention?: InboxAttentionFilter
  overdueAt?: string
  search?: string
  visibility?: 'active' | 'hidden'
  status?: 'open' | 'closed'
  contactId?: string
  dealId?: string
  channelId?: string
  assigneeUserId?: string | null
  limit: number
}

export type InboxChannelPatch = Partial<
  Pick<
    InboxChannel,
    | 'name'
    | 'status'
    | 'externalId'
    | 'credential'
    | 'webhookSecretDigest'
    | 'autoCreateDeal'
    | 'lastError'
    | 'lastInboundAt'
    | 'updatedAt'
  >
>

export type InboxConversationPatch = Partial<
  Pick<
    InboxConversation,
    | 'title'
    | 'phone'
    | 'username'
    | 'contactId'
    | 'dealId'
    | 'assigneeUserId'
    | 'status'
    | 'unreadCount'
    | 'deliveryFailed'
    | 'needsHumanReply'
    | 'lastMessageAt'
    | 'lastInboundAt'
    | 'lastMessagePreview'
    | 'lastDirection'
    | 'updatedAt'
  >
>

export interface InboxStore {
  insertChannel(channel: InboxChannel): Promise<void>
  listChannels(workspaceId: string): Promise<InboxChannel[]>
  /** Webhooks know only the channel id; the caller must verify the secret before trusting it. */
  getChannel(channelId: string): Promise<InboxChannel | null>
  /**
   * Channels of one provider account across workspaces, for app-level webhooks that name only
   * the provider's page/account id (Facebook, Instagram). The caller verifies the signature.
   */
  findChannelsByExternalId(provider: string, externalId: string): Promise<InboxChannel[]>
  updateChannel(channelId: string, patch: InboxChannelPatch): Promise<void>
  deleteChannel(workspaceId: string, channelId: string): Promise<boolean>
  /** Finds the chat by (channel, external channel, external chat) or inserts `candidate`. */
  upsertConversation(candidate: InboxConversation): Promise<InboxConversation>
  /** The chat of one external participant (a site visitor), without creating it. */
  findConversation(
    channelId: string,
    externalChannelId: string,
    externalChatId: string,
  ): Promise<InboxConversation | null>
  getConversation(workspaceId: string, id: string): Promise<InboxConversation | null>
  listConversations(
    workspaceId: string,
    query: InboxConversationQuery,
  ): Promise<InboxConversation[]>
  updateConversation(workspaceId: string, id: string, patch: InboxConversationPatch): Promise<void>
  listConversationViews(workspaceId: string): Promise<InboxConversationView[]>
  getConversationView(workspaceId: string, id: string): Promise<InboxConversationView | null>
  setConversationView(
    workspaceId: string,
    id: string,
    patch: InboxConversationViewPatch,
    at: string,
  ): Promise<void>
  /** Workspace-wide exact counts, filtered for hidden conversations before aggregation. */
  summarizeConversations(
    workspaceId: string,
    userId: string,
    overdueAt: string,
  ): Promise<InboxSummary>
  /** A failure is actionable only until newer confirmed chat activity. */
  failedOutboundSinceLatest(workspaceId: string, ids: string[]): Promise<string[]>
  /** Adds one inbound/outbound unread to the counter atomically. */
  bumpUnread(workspaceId: string, id: string): Promise<void>
  /** False when the provider message id was already stored for this chat (webhook retry/echo). */
  insertMessage(message: InboxMessage): Promise<boolean>
  updateMessage(
    workspaceId: string,
    id: string,
    patch: Partial<Pick<InboxMessage, 'status' | 'error' | 'externalMessageId'>>,
  ): Promise<void>
  listMessages(
    workspaceId: string,
    conversationId: string,
    query: { limit: number; before?: string },
  ): Promise<InboxMessage[]>
  countUnread(workspaceId: string): Promise<number>
  /** The chat bot's settings document, or null when never saved. */
  getBotSettings(workspaceId: string): Promise<Record<string, unknown> | null>
  saveBotSettings(workspaceId: string, settings: Record<string, unknown>, at: string): Promise<void>
}

const clone = <T>(value: T): T => structuredClone(value)
const lastCustomerTime = (chat: InboxConversation): string | null =>
  chat.lastInboundAt ?? (chat.lastDirection === 'in' ? chat.lastMessageAt : null)

export class MemoryInboxStore implements InboxStore {
  private readonly channels = new Map<string, InboxChannel>()
  private readonly conversations = new Map<string, InboxConversation>()
  private readonly messages = new Map<string, InboxMessage>()
  private readonly views = new Map<string, InboxConversationView>()

  async insertChannel(channel: InboxChannel): Promise<void> {
    this.channels.set(channel.id, clone(channel))
  }

  async listChannels(workspaceId: string): Promise<InboxChannel[]> {
    return [...this.channels.values()]
      .filter((item) => item.workspaceId === workspaceId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(clone)
  }

  async getChannel(channelId: string): Promise<InboxChannel | null> {
    const value = this.channels.get(channelId)
    return value ? clone(value) : null
  }

  async findChannelsByExternalId(provider: string, externalId: string): Promise<InboxChannel[]> {
    return [...this.channels.values()]
      .filter((item) => item.provider === provider && item.externalId === externalId)
      .map(clone)
  }

  async updateChannel(channelId: string, patch: InboxChannelPatch): Promise<void> {
    const value = this.channels.get(channelId)
    if (value) this.channels.set(channelId, { ...value, ...clone(patch) })
  }

  async deleteChannel(workspaceId: string, channelId: string): Promise<boolean> {
    const value = this.channels.get(channelId)
    if (!value || value.workspaceId !== workspaceId) return false
    this.channels.delete(channelId)
    for (const conversation of [...this.conversations.values()]) {
      if (conversation.channelId !== channelId) continue
      this.conversations.delete(conversation.id)
      for (const message of [...this.messages.values()])
        if (message.conversationId === conversation.id) this.messages.delete(message.id)
    }
    return true
  }

  async upsertConversation(candidate: InboxConversation): Promise<InboxConversation> {
    const existing = [...this.conversations.values()].find(
      (item) =>
        item.channelId === candidate.channelId &&
        item.externalChannelId === candidate.externalChannelId &&
        item.externalChatId === candidate.externalChatId,
    )
    if (existing) return clone(existing)
    const persisted = {
      ...clone(candidate),
      deliveryFailed: candidate.deliveryFailed === true,
      needsHumanReply: candidate.needsHumanReply === true,
      lastInboundAt: candidate.lastInboundAt ?? null,
    }
    this.conversations.set(candidate.id, persisted)
    return clone(persisted)
  }

  async findConversation(channelId: string, externalChannelId: string, externalChatId: string) {
    const found = [...this.conversations.values()].find(
      (item) =>
        item.channelId === channelId &&
        item.externalChannelId === externalChannelId &&
        item.externalChatId === externalChatId,
    )
    return found ? clone(found) : null
  }

  async getConversation(workspaceId: string, id: string): Promise<InboxConversation | null> {
    const value = this.conversations.get(id)
    return value && value.workspaceId === workspaceId ? clone(value) : null
  }

  private isInboxProblem(workspaceId: string, chat: InboxConversation): boolean {
    return (
      chat.workspaceId === workspaceId &&
      chat.status === 'open' &&
      (this.channels.get(chat.channelId)?.status === 'error' || chat.deliveryFailed === true)
    )
  }

  async listConversations(
    workspaceId: string,
    query: InboxConversationQuery,
  ): Promise<InboxConversation[]> {
    return [...this.conversations.values()]
      .filter((item) => item.workspaceId === workspaceId)
      .filter((item) => {
        if (!query.visibility) return true
        const hiddenAt = this.views.get(workspaceId + ':' + item.id)?.hiddenAt
        const hidden = Boolean(hiddenAt && Date.parse(hiddenAt) >= Date.parse(item.lastMessageAt))
        return query.visibility === 'hidden' ? hidden : !hidden
      })
      .filter((item) => !query.status || item.status === query.status)
      .filter((item) => !query.contactId || item.contactId === query.contactId)
      .filter((item) => !query.dealId || item.dealId === query.dealId)
      .filter((item) => !query.channelId || item.channelId === query.channelId)
      .filter((item) => {
        if (!query.search) return true
        const needle = query.search.toLocaleLowerCase()
        const alias = this.views.get(workspaceId + ':' + item.id)?.displayName
        return [item.title, alias, item.phone, item.username, item.lastMessagePreview].some(
          (value) => value?.toLocaleLowerCase().includes(needle),
        )
      })
      .filter(
        (item) =>
          query.assigneeUserId === undefined || item.assigneeUserId === query.assigneeUserId,
      )
      .filter((item) => {
        if (!query.attention) return true
        if (query.attention === 'problems') return this.isInboxProblem(workspaceId, item)
        if (item.status !== 'open') return false
        if (query.attention === 'new') return item.unreadCount > 0
        if (item.needsHumanReply !== true) return false
        if (query.attention === 'reply') return true
        const inbound = lastCustomerTime(item)
        return Boolean(query.overdueAt && inbound && inbound <= query.overdueAt)
      })
      .sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt))
      .slice(0, query.limit)
      .map(clone)
  }

  async summarizeConversations(
    workspaceId: string,
    userId: string,
    overdueAt: string,
  ): Promise<InboxSummary> {
    const rows = [...this.conversations.values()].filter((item) => {
      if (item.workspaceId !== workspaceId) return false
      const hiddenAt = this.views.get(workspaceId + ':' + item.id)?.hiddenAt
      return !(hiddenAt && Date.parse(hiddenAt) >= Date.parse(item.lastMessageAt))
    })
    const reply = (chat: InboxConversation) =>
      chat.status === 'open' && chat.needsHumanReply === true
    const count = (fn: (chat: InboxConversation) => boolean) => rows.filter(fn).length
    return {
      total: rows.length,
      mine: count((item) => item.assigneeUserId === userId),
      unassigned: count((item) => item.assigneeUserId === null),
      closed: count((item) => item.status === 'closed'),
      new: count((item) => item.status === 'open' && item.unreadCount > 0),
      needsReply: count(reply),
      highPriority: count(
        (item) =>
          reply(item) && Boolean(lastCustomerTime(item) && lastCustomerTime(item)! <= overdueAt),
      ),
      problems: count((item) => this.isInboxProblem(workspaceId, item)),
    }
  }

  async failedOutboundSinceLatest(workspaceId: string, ids: string[]): Promise<string[]> {
    return ids.filter((id) => {
      const chat = this.conversations.get(id)
      return chat?.workspaceId === workspaceId && chat.deliveryFailed === true
    })
  }

  async updateConversation(
    workspaceId: string,
    id: string,
    patch: InboxConversationPatch,
  ): Promise<void> {
    const value = this.conversations.get(id)
    if (value && value.workspaceId === workspaceId)
      this.conversations.set(id, { ...value, ...clone(patch) })
  }

  async listConversationViews(workspaceId: string): Promise<InboxConversationView[]> {
    return [...this.views.entries()]
      .filter(([key]) => key.startsWith(workspaceId + ':'))
      .map(([, view]) => clone(view))
  }

  async getConversationView(
    workspaceId: string,
    id: string,
  ): Promise<InboxConversationView | null> {
    const view = this.views.get(workspaceId + ':' + id)
    return view ? clone(view) : null
  }

  async setConversationView(
    workspaceId: string,
    id: string,
    patch: InboxConversationViewPatch,
  ): Promise<void> {
    const key = workspaceId + ':' + id
    const previous = this.views.get(key) ?? {
      conversationId: id,
      displayName: null,
      hiddenAt: null,
    }
    this.views.set(key, { ...previous, ...clone(patch) })
  }

  async bumpUnread(workspaceId: string, id: string): Promise<void> {
    const value = this.conversations.get(id)
    if (value && value.workspaceId === workspaceId)
      this.conversations.set(id, { ...value, unreadCount: value.unreadCount + 1 })
  }

  async insertMessage(message: InboxMessage): Promise<boolean> {
    if (
      message.externalMessageId !== null &&
      [...this.messages.values()].some(
        (item) =>
          item.conversationId === message.conversationId &&
          item.externalMessageId === message.externalMessageId,
      )
    )
      return false
    this.messages.set(message.id, clone(message))
    return true
  }

  async updateMessage(
    workspaceId: string,
    id: string,
    patch: Partial<Pick<InboxMessage, 'status' | 'error' | 'externalMessageId'>>,
  ): Promise<void> {
    const value = this.messages.get(id)
    if (value && value.workspaceId === workspaceId) this.messages.set(id, { ...value, ...patch })
  }

  async listMessages(
    workspaceId: string,
    conversationId: string,
    query: { limit: number; before?: string },
  ): Promise<InboxMessage[]> {
    return [...this.messages.values()]
      .filter((item) => item.workspaceId === workspaceId && item.conversationId === conversationId)
      .filter((item) => !query.before || item.sentAt < query.before)
      .sort((a, b) => b.sentAt.localeCompare(a.sentAt) || b.createdAt.localeCompare(a.createdAt))
      .slice(0, query.limit)
      .reverse()
      .map(clone)
  }

  async countUnread(workspaceId: string): Promise<number> {
    return [...this.conversations.values()]
      .filter((item) => item.workspaceId === workspaceId && item.status === 'open')
      .reduce((sum, item) => sum + item.unreadCount, 0)
  }

  private readonly bots = new Map<string, Record<string, unknown>>()
  async getBotSettings(workspaceId: string) {
    const value = this.bots.get(workspaceId)
    return value ? structuredClone(value) : null
  }
  async saveBotSettings(workspaceId: string, settings: Record<string, unknown>) {
    this.bots.set(workspaceId, structuredClone(settings))
  }
}

// Postgres hands timestamps back as "2026-11-12 07:53:20+00"; callers compare and parse ISO.
const iso = (value: string) => new Date(value).toISOString()
const isoOrNull = (value: string | null) => (value ? iso(value) : null)

type ChannelRow = typeof inboxChannels.$inferSelect
type ConversationRow = typeof inboxConversations.$inferSelect
type MessageRow = typeof inboxMessages.$inferSelect

const channelFromRow = (row: ChannelRow): InboxChannel => ({
  ...row,
  provider: row.provider as InboxProvider,
  status: row.status as InboxChannelStatus,
  lastInboundAt: isoOrNull(row.lastInboundAt),
  createdAt: iso(row.createdAt),
  updatedAt: iso(row.updatedAt),
})

const conversationFromRow = (row: ConversationRow): InboxConversation => ({
  ...row,
  status: row.status as InboxConversation['status'],
  lastDirection: row.lastDirection as InboxDirection,
  lastMessageAt: iso(row.lastMessageAt),
  lastInboundAt: isoOrNull(row.lastInboundAt),
  createdAt: iso(row.createdAt),
  updatedAt: iso(row.updatedAt),
})

const messageFromRow = (row: MessageRow): InboxMessage => ({
  ...row,
  direction: row.direction as InboxDirection,
  status: row.status as InboxMessageStatus,
  sentAt: iso(row.sentAt),
  createdAt: iso(row.createdAt),
})

/** Shared SQL predicates so filtering and overview aggregation agree before LIMIT. */
const hiddenConversationExpr = (workspaceId: string) => sql`exists (
  select 1 from "inbox_conversation_views" cv
  where cv."workspace_id" = ${workspaceId}
    and cv."conversation_id" = ${inboxConversations.id}
    and cv."hidden_at" >= ${inboxConversations.lastMessageAt}
)`
const lastCustomerTimeExpr = sql`coalesce(${inboxConversations.lastInboundAt},
  case when ${inboxConversations.lastDirection} = 'in' then ${inboxConversations.lastMessageAt} end)`
const channelErrorExpr = sql`exists (
  select 1 from "inbox_channels" ch
  where ch."id" = ${inboxConversations.channelId}
    and ch."workspace_id" = ${inboxConversations.workspaceId}
    and ch."status" = 'error'
)`

export class DrizzleInboxStore implements InboxStore {
  constructor(private readonly db: AeraDatabase) {}

  async insertChannel(channel: InboxChannel): Promise<void> {
    await this.db.insert(inboxChannels).values(channel)
  }

  async listChannels(workspaceId: string): Promise<InboxChannel[]> {
    const rows = await this.db
      .select()
      .from(inboxChannels)
      .where(eq(inboxChannels.workspaceId, workspaceId))
      .orderBy(inboxChannels.createdAt)
    return rows.map(channelFromRow)
  }

  async getChannel(channelId: string): Promise<InboxChannel | null> {
    const [row] = await this.db
      .select()
      .from(inboxChannels)
      .where(eq(inboxChannels.id, channelId))
      .limit(1)
    return row ? channelFromRow(row) : null
  }

  async findChannelsByExternalId(provider: string, externalId: string): Promise<InboxChannel[]> {
    const rows = await this.db
      .select()
      .from(inboxChannels)
      .where(and(eq(inboxChannels.provider, provider), eq(inboxChannels.externalId, externalId)))
      .limit(20)
    return rows.map(channelFromRow)
  }

  async updateChannel(channelId: string, patch: InboxChannelPatch): Promise<void> {
    if (Object.keys(patch).length === 0) return
    await this.db.update(inboxChannels).set(patch).where(eq(inboxChannels.id, channelId))
  }

  async deleteChannel(workspaceId: string, channelId: string): Promise<boolean> {
    const rows = await this.db
      .delete(inboxChannels)
      .where(and(eq(inboxChannels.id, channelId), eq(inboxChannels.workspaceId, workspaceId)))
      .returning({ id: inboxChannels.id })
    return rows.length === 1
  }

  async upsertConversation(candidate: InboxConversation): Promise<InboxConversation> {
    await this.db
      .insert(inboxConversations)
      .values(candidate)
      .onConflictDoNothing({
        target: [
          inboxConversations.channelId,
          inboxConversations.externalChannelId,
          inboxConversations.externalChatId,
        ],
      })
    const [row] = await this.db
      .select()
      .from(inboxConversations)
      .where(
        and(
          eq(inboxConversations.channelId, candidate.channelId),
          eq(inboxConversations.externalChannelId, candidate.externalChannelId),
          eq(inboxConversations.externalChatId, candidate.externalChatId),
        ),
      )
      .limit(1)
    if (!row) throw new Error('INBOX_CONVERSATION_UPSERT_FAILED')
    return conversationFromRow(row)
  }

  async findConversation(channelId: string, externalChannelId: string, externalChatId: string) {
    const [row] = await this.db
      .select()
      .from(inboxConversations)
      .where(
        and(
          eq(inboxConversations.channelId, channelId),
          eq(inboxConversations.externalChannelId, externalChannelId),
          eq(inboxConversations.externalChatId, externalChatId),
        ),
      )
      .limit(1)
    return row ? conversationFromRow(row) : null
  }

  async getConversation(workspaceId: string, id: string): Promise<InboxConversation | null> {
    const [row] = await this.db
      .select()
      .from(inboxConversations)
      .where(and(eq(inboxConversations.id, id), eq(inboxConversations.workspaceId, workspaceId)))
      .limit(1)
    return row ? conversationFromRow(row) : null
  }

  async listConversations(
    workspaceId: string,
    query: InboxConversationQuery,
  ): Promise<InboxConversation[]> {
    const filters: SQL[] = [eq(inboxConversations.workspaceId, workspaceId)]
    // Hide before LIMIT. Every queue filter is applied in SQL, never just to one fetched page.
    if (query.visibility) {
      const hidden = hiddenConversationExpr(workspaceId)
      filters.push(query.visibility === 'hidden' ? hidden : sql`not ${hidden}`)
    }
    if (query.status) filters.push(eq(inboxConversations.status, query.status))
    if (query.contactId) filters.push(eq(inboxConversations.contactId, query.contactId))
    if (query.dealId) filters.push(eq(inboxConversations.dealId, query.dealId))
    if (query.channelId) filters.push(eq(inboxConversations.channelId, query.channelId))
    if (query.search) {
      // Literal substring (not LIKE pattern); protects %, _, and backslashes, before LIMIT.
      const needle = query.search.toLocaleLowerCase()
      filters.push(sql`(
        position(${needle} in lower(${inboxConversations.title})) > 0
        or position(${needle} in lower(coalesce(${inboxConversations.phone}, ''))) > 0
        or position(${needle} in lower(coalesce(${inboxConversations.username}, ''))) > 0
        or position(${needle} in lower(${inboxConversations.lastMessagePreview})) > 0
        or exists (
          select 1 from "inbox_conversation_views" v
          where v."workspace_id" = ${workspaceId}
            and v."conversation_id" = ${inboxConversations.id}
            and position(${needle} in lower(coalesce(v."display_name", ''))) > 0
        )
      )`)
    }
    if (query.assigneeUserId === null)
      filters.push(sql`${inboxConversations.assigneeUserId} is null`)
    else if (query.assigneeUserId !== undefined)
      filters.push(eq(inboxConversations.assigneeUserId, query.assigneeUserId))
    if (query.attention) {
      filters.push(eq(inboxConversations.status, 'open'))
      if (query.attention === 'new') filters.push(sql`${inboxConversations.unreadCount} > 0`)
      if (query.attention === 'reply' || query.attention === 'high') {
        filters.push(
          eq(inboxConversations.needsHumanReply, true),
        )
        if (query.attention === 'high' && query.overdueAt)
          filters.push(sql`${lastCustomerTimeExpr} <= ${query.overdueAt}`)
      }
      if (query.attention === 'problems')
        filters.push(sql`(${channelErrorExpr} or ${inboxConversations.deliveryFailed} = true)`)
    }
    const rows = await this.db
      .select()
      .from(inboxConversations)
      .where(and(...filters))
      .orderBy(desc(inboxConversations.lastMessageAt))
      .limit(query.limit)
    return rows.map(conversationFromRow)
  }

  async summarizeConversations(
    workspaceId: string,
    userId: string,
    overdueAt: string,
  ): Promise<InboxSummary> {
    const needsReply = sql`(${inboxConversations.status} = 'open' and ${inboxConversations.needsHumanReply} = true)`
    const isProblem = sql`(${inboxConversations.status} = 'open' and
      (${channelErrorExpr} or ${inboxConversations.deliveryFailed} = true))`
    const [row] = await this.db
      .select({
        total: sql<string>`count(*)`,
        mine: sql<string>`count(*) filter (where ${inboxConversations.assigneeUserId} = ${userId})`,
        unassigned: sql<string>`count(*) filter (where ${inboxConversations.assigneeUserId} is null)`,
        closed: sql<string>`count(*) filter (where ${inboxConversations.status} = 'closed')`,
        new: sql<string>`count(*) filter (where ${inboxConversations.status} = 'open' and ${inboxConversations.unreadCount} > 0)`,
        needsReply: sql<string>`count(*) filter (where ${needsReply})`,
        highPriority: sql<string>`count(*) filter (where ${needsReply} and ${lastCustomerTimeExpr} <= ${overdueAt})`,
        problems: sql<string>`count(*) filter (where ${isProblem})`,
      })
      .from(inboxConversations)
      .where(
        and(
          eq(inboxConversations.workspaceId, workspaceId),
          sql`not ${hiddenConversationExpr(workspaceId)}`,
        ),
      )
    return {
      total: Number(row?.total ?? 0),
      mine: Number(row?.mine ?? 0),
      unassigned: Number(row?.unassigned ?? 0),
      closed: Number(row?.closed ?? 0),
      new: Number(row?.new ?? 0),
      needsReply: Number(row?.needsReply ?? 0),
      highPriority: Number(row?.highPriority ?? 0),
      problems: Number(row?.problems ?? 0),
    }
  }

  async failedOutboundSinceLatest(workspaceId: string, ids: string[]): Promise<string[]> {
    if (ids.length === 0) return []
    const rows = await this.db
      .select({ id: inboxConversations.id })
      .from(inboxConversations)
      .where(
        and(
          eq(inboxConversations.workspaceId, workspaceId),
          inArray(inboxConversations.id, ids),
          eq(inboxConversations.deliveryFailed, true),
        ),
      )
    return rows.map((row) => row.id)
  }

  async updateConversation(
    workspaceId: string,
    id: string,
    patch: InboxConversationPatch,
  ): Promise<void> {
    if (Object.keys(patch).length === 0) return
    await this.db
      .update(inboxConversations)
      .set(patch)
      .where(and(eq(inboxConversations.id, id), eq(inboxConversations.workspaceId, workspaceId)))
  }

  async listConversationViews(workspaceId: string): Promise<InboxConversationView[]> {
    const rows = await this.db
      .select()
      .from(inboxConversationViews)
      .where(eq(inboxConversationViews.workspaceId, workspaceId))
    return rows.map((row) => ({
      conversationId: row.conversationId,
      displayName: row.displayName,
      hiddenAt: isoOrNull(row.hiddenAt),
    }))
  }

  async getConversationView(
    workspaceId: string,
    id: string,
  ): Promise<InboxConversationView | null> {
    const [row] = await this.db
      .select()
      .from(inboxConversationViews)
      .where(
        and(
          eq(inboxConversationViews.workspaceId, workspaceId),
          eq(inboxConversationViews.conversationId, id),
        ),
      )
      .limit(1)
    return row
      ? {
          conversationId: row.conversationId,
          displayName: row.displayName,
          hiddenAt: isoOrNull(row.hiddenAt),
        }
      : null
  }

  async setConversationView(
    workspaceId: string,
    id: string,
    patch: InboxConversationViewPatch,
    at: string,
  ): Promise<void> {
    if (!Object.keys(patch).length) return
    await this.db
      .insert(inboxConversationViews)
      .values({
        workspaceId,
        conversationId: id,
        displayName: patch.displayName ?? null,
        hiddenAt: patch.hiddenAt ?? null,
        updatedAt: at,
      })
      .onConflictDoUpdate({
        target: [inboxConversationViews.workspaceId, inboxConversationViews.conversationId],
        set: { ...patch, updatedAt: at },
      })
  }

  async bumpUnread(workspaceId: string, id: string): Promise<void> {
    await this.db
      .update(inboxConversations)
      .set({ unreadCount: sql`${inboxConversations.unreadCount} + 1` })
      .where(and(eq(inboxConversations.id, id), eq(inboxConversations.workspaceId, workspaceId)))
  }

  async insertMessage(message: InboxMessage): Promise<boolean> {
    const rows = await this.db
      .insert(inboxMessages)
      .values(message)
      .onConflictDoNothing({
        target: [inboxMessages.conversationId, inboxMessages.externalMessageId],
      })
      .returning({ id: inboxMessages.id })
    return rows.length === 1
  }

  async updateMessage(
    workspaceId: string,
    id: string,
    patch: Partial<Pick<InboxMessage, 'status' | 'error' | 'externalMessageId'>>,
  ): Promise<void> {
    if (Object.keys(patch).length === 0) return
    await this.db
      .update(inboxMessages)
      .set(patch)
      .where(and(eq(inboxMessages.id, id), eq(inboxMessages.workspaceId, workspaceId)))
  }

  async listMessages(
    workspaceId: string,
    conversationId: string,
    query: { limit: number; before?: string },
  ): Promise<InboxMessage[]> {
    const filters: SQL[] = [
      eq(inboxMessages.workspaceId, workspaceId),
      eq(inboxMessages.conversationId, conversationId),
    ]
    if (query.before) filters.push(lt(inboxMessages.sentAt, query.before))
    const rows = await this.db
      .select()
      .from(inboxMessages)
      .where(and(...filters))
      .orderBy(desc(inboxMessages.sentAt), desc(inboxMessages.createdAt))
      .limit(query.limit)
    return rows.map(messageFromRow).reverse()
  }

  async countUnread(workspaceId: string): Promise<number> {
    const [row] = await this.db
      .select({
        total: sql<string | number | null>`coalesce(sum(${inboxConversations.unreadCount}), 0)`,
      })
      .from(inboxConversations)
      .where(
        and(eq(inboxConversations.workspaceId, workspaceId), eq(inboxConversations.status, 'open')),
      )
    return Number(row?.total ?? 0)
  }

  async getBotSettings(workspaceId: string) {
    const [row] = await this.db
      .select()
      .from(inboxBotSettings)
      .where(eq(inboxBotSettings.workspaceId, workspaceId))
      .limit(1)
    return row ? row.settings : null
  }

  async saveBotSettings(workspaceId: string, settings: Record<string, unknown>, at: string) {
    await this.db
      .insert(inboxBotSettings)
      .values({ workspaceId, settings, updatedAt: at })
      .onConflictDoUpdate({
        target: inboxBotSettings.workspaceId,
        set: { settings, updatedAt: at },
      })
  }
}
