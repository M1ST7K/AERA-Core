import { createHmac } from 'node:crypto'
import type { CrmService } from './crm-service'
import type { TeamTenantStore } from './team'
import { WazzupLabelMessageStore, type WazzupInboundMessage } from './wazzup-label-messages'
import { WazzupLabelClientError, providerChannelMatchesChat } from './wazzup-label-client'
import type { WazzupLabelClient, WazzupLabelProviderChannel } from './wazzup-label-client'

/**
 * Read-only virtual Inbox over the *original encrypted* Wazzup Label documents.
 * Nothing is copied to plaintext inbox_messages; there is no second webhook,
 * credential, provider subscription or fake outgoing Wazzup API-key adapter.
 * The caller must have passed normal workspace crm.read authorization already.
 */
export type LabelInboxMessage = {
  id: string
  direction: 'in' | 'out'
  body: string
  attachments: []
  authorUserId: null
  authorName: null
  status: 'received' | 'unknown'
  sentAt: string
}
export type LabelInboxConversation = {
  id: string
  channelId: string
  provider: 'wazzup'
  channelName: 'Wazzup Label'
  transport: string
  title: string
  phone: string | null
  username: null
  contactId: string | null
  dealId: string | null
  assigneeUserId: null
  status: 'open'
  unreadCount: 0
  lastMessageAt: string
  lastMessagePreview: string
  lastDirection: 'in' | 'out'
  readOnly: boolean
}
export type LabelInboxChannel = {
  id: string
  provider: 'wazzup'
  source: 'wazzup_label'
  /** Safe public connection id to associate confirmed transports with Sources UI. */
  sourceConnectionId: string
  name: 'Wazzup Label'
  status: 'active' | 'error'
  transports: string[]
  availableTransports?: string[]
  pendingTransports?: string[]
  accounts?: ReadonlyArray<{ id: string; transport: string; name: string; status: 'active' | 'init' | 'disabled' }>
  autoCreateDeal: false
  lastInboundAt: string | null
  widgetUrl: null
}
export type LabelInboxSnapshot = {
  channels: LabelInboxChannel[]
  conversations: LabelInboxConversation[]
  messages: Map<string, LabelInboxMessage[]>
}
export type WazzupLabelInboxReader = {
  read(workspaceId: string): Promise<LabelInboxSnapshot>
  send?(workspaceId: string, conversationId: string, text: string, clientMessageId: string): Promise<string>
}

const phoneDigits = (value: string) => value.replace(/\D/g, '')
function directWhatsAppPhone(event: WazzupInboundMessage): string | null {
  if (event.chatType !== 'whatsapp') return null
  const digits = phoneDigits(event.chatId)
  return digits.length >= 7 && digits.length <= 16 ? digits : null
}
const preview = (value: string) => value.replace(/\s+/g, ' ').trim().slice(0, 140)

/** This projection does not create a CRM contact or deal from historical events.
 * It links existing, unambiguous CRM records by exact phone only.
 */
export class WazzupLabelInboxProjection implements WazzupLabelInboxReader {
  private readonly documents: WazzupLabelMessageStore
  private readonly key: Buffer

  constructor(
    private readonly store: TeamTenantStore,
    credentialsKeyBase64: string,
    private readonly crm?: CrmService,
    private readonly gateway?: WazzupLabelClient,
  ) {
    this.documents = new WazzupLabelMessageStore(credentialsKeyBase64)
    this.key = createHmac('sha256', Buffer.from(credentialsKeyBase64, 'base64'))
      .update('AERA_WAZZUP_LABEL_VIRTUAL_INBOX_IDS_V1').digest()
  }

  private opaque(parts: readonly string[], prefix: string): string {
    return prefix + createHmac('sha256', this.key)
      .update(JSON.stringify(parts)).digest('base64url').slice(0, 36)
  }

  private async linkExistingContact(workspaceId: string, chat: LabelInboxConversation) {
    if (!this.crm || !chat.phone) return
    const digits = phoneDigits(chat.phone)
    // Never guess identities for group/short phone numbers or use data from other tenants.
    if (digits.length < 10 || digits.length > 16) return
    try {
      const records = await this.crm.store.listRecords(workspaceId, 'contact', {
        phoneDigits: digits, sort: 'updatedAt', direction: 'desc', limit: 2,
      })
      const matching = records.items.filter((record) => {
        if (record.objectType !== 'contact' || !record.phone) return false
        const candidate = phoneDigits(record.phone)
        return candidate === digits ||
          (candidate.length === 11 && digits.length === 11 &&
            /^[78]/.test(candidate) && /^[78]/.test(digits) &&
            candidate.slice(1) === digits.slice(1))
      })
      if (records.nextCursor || matching.length !== 1) return
      const contact = matching[0]!
      chat.contactId = contact.id
      const deals = await this.crm.store.listRecords(workspaceId, 'deal', {
        associatedWith: { type: 'contact', id: contact.id },
        sort: 'updatedAt', direction: 'desc', limit: 20,
      })
      const found = deals.items.filter((deal) => deal.objectType === 'deal')
      if (found.length === 1) chat.dealId = found[0]!.id
    } catch {
      // Inbox history must remain readable even if a CRM lookup is unavailable.
      // We never create a misleading link or persist a guessed relationship.
    }
  }

  async read(workspaceId: string): Promise<LabelInboxSnapshot> {
    const repo = await this.store.forWorkspace(workspaceId)
    const sources = (await repo.listConnections()).filter((source) =>
      source.providerKey === 'wazzup_label' &&
      source.health.status !== 'disconnected' &&
      source.workspaceId === workspaceId)
    const channels: LabelInboxChannel[] = []
    const groups = new Map<string, { chat: LabelInboxConversation; items: LabelInboxMessage[] }>()
    for (const source of sources) {
      const events = await this.documents.listAll(repo, source.id)
      let configured: WazzupLabelProviderChannel[] = []
      try {
        if (this.gateway) configured = await this.gateway.channels(workspaceId, source.id)
      } catch {
        // Revoked credentials or a provider outage never make a chat writable.
      }
      const channelId = this.opaque([workspaceId, source.id], 'wlchannel_')
      const transports = new Set(configured.map((account) => account.transport))
      const live = new Map(configured.map((account) => [account.id, account]))
      for (const event of events) {
        const sentAt = new Date(event.timestamp)
        if (!Number.isFinite(sentAt.getTime())) continue
        // Only an authenticated inbound event proves this particular transport.
        if (event.direction === 'inbound') transports.add(event.chatType)
        const id = this.opaque([
          workspaceId, source.id, event.channelId, event.chatType, event.chatId,
        ], 'wlchat_')
        const direction = event.direction === 'inbound' ? 'in' : 'out'
        const msg: LabelInboxMessage = {
          id: this.opaque([workspaceId, source.id, event.messageId], 'wlmsg_'),
          direction,
          body: (event.text ?? '').slice(0, 8000),
          attachments: [],
          authorUserId: null,
          authorName: null,
          status: direction === 'in' ? 'received' : 'unknown',
          sentAt: sentAt.toISOString(),
        }
        const supported = live.get(event.channelId)
        const replyAllowed = event.direction === 'inbound' && supported?.status === 'active' &&
          providerChannelMatchesChat(supported.transport, event.chatType)
        let group = groups.get(id)
        if (!group) {
          const phone = directWhatsAppPhone(event)
          const chat: LabelInboxConversation = {
            id, channelId, provider: 'wazzup', channelName: 'Wazzup Label',
            transport: event.chatType, title: phone ?? event.chatId.slice(0, 200),
            phone, username: null, contactId: null, dealId: null,
            assigneeUserId: null, status: 'open', unreadCount: 0,
            lastMessageAt: msg.sentAt, lastMessagePreview: preview(msg.body),
            lastDirection: direction, readOnly: !replyAllowed,
          }
          group = { chat, items: [] }
          groups.set(id, group)
        }
        group.items.push(msg)
        if (replyAllowed) group.chat.readOnly = false
        if (msg.sentAt >= group.chat.lastMessageAt) {
          group.chat.lastMessageAt = msg.sentAt
          group.chat.lastMessagePreview = preview(msg.body)
          group.chat.lastDirection = direction
        }
      }
      channels.push({
        id: channelId, provider: 'wazzup', source: 'wazzup_label',
        sourceConnectionId: source.id,
        name: 'Wazzup Label',
        status: source.health.status === 'healthy' ? 'active' : 'error',
        transports: [...transports],
        availableTransports: [...new Set(configured.filter((entry) => entry.status === 'active').map((entry) => entry.transport))],
        pendingTransports: [...new Set(configured.filter((entry) => entry.status !== 'active').map((entry) => entry.transport))],
        accounts: configured.map((account) => ({
          id: this.opaque([workspaceId, source.id, account.id], 'wla_'),
          transport: account.transport, name: account.name, status: account.status,
        })),
        autoCreateDeal: false, lastInboundAt: source.health.lastWebhookAt ?? null,
        widgetUrl: null,
      })
    }
    const conversations = [...groups.values()].map(({ chat }) => chat)
    // Bounded CRM lookups; never turn a large 10k-event read into an unbounded
    // cross-system fan-out. Unlinked chats still appear in the main Inbox.
    for (const chat of conversations.filter((item) => item.phone).slice(0, 100))
      await this.linkExistingContact(workspaceId, chat)
    const messages = new Map<string, LabelInboxMessage[]>()
    for (const [id, group] of groups) {
      group.items.sort((a, b) => a.sentAt.localeCompare(b.sentAt))
      messages.set(id, group.items)
    }
    conversations.sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt))
    return { channels, conversations, messages }
  }

  /**
   * Resolve an opaque thread to the original tenant-encrypted inbound event.
   * The browser never sends a raw provider channel ID, chat ID, or OAuth secret.
   */
  async send(workspaceId: string, conversationId: string, text: string, clientMessageId: string): Promise<string> {
    if (!this.gateway) throw new WazzupLabelClientError('authorization')
    const repo = await this.store.forWorkspace(workspaceId)
    const sources = (await repo.listConnections()).filter((source) =>
      source.providerKey === 'wazzup_label' && source.workspaceId === workspaceId &&
      source.health.status !== 'disconnected')
    for (const source of sources) {
      const events = await this.documents.listAll(repo, source.id)
      const target = events.find((event) => event.direction === 'inbound' &&
        this.opaque([workspaceId, source.id, event.channelId, event.chatType, event.chatId], 'wlchat_') === conversationId)
      if (!target) continue
      return this.gateway.send(workspaceId, source.id, {
        channelId: target.channelId,
        chatType: target.chatType,
        chatId: target.chatId,
      }, text, clientMessageId)
    }
    throw new WazzupLabelClientError('authorization')
  }
}
