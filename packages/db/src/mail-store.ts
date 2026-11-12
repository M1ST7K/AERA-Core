import type { StoredConnectorCredential } from '@aera/ingestion'
import { and, desc, eq, or } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { mailAccounts, mailMessages, type MailAddressRow } from './mail-schema'
import type { AeraDatabase } from './store'

export type MailCursor = { validity: string; uid: number }

export type MailAccount = {
  id: string
  workspaceId: string
  userId: string
  address: string
  displayName: string | null
  imapHost: string
  imapPort: number
  smtpHost: string
  smtpPort: number
  credential: StoredConnectorCredential
  status: 'active' | 'error'
  lastError: string | null
  lastSyncAt: string | null
  cursors: Record<string, MailCursor>
  createdAt: string
  updatedAt: string
}

export type MailMessage = {
  id: string
  workspaceId: string
  accountId: string
  messageId: string
  inReplyTo: string | null
  direction: 'in' | 'out'
  fromAddress: string
  fromName: string | null
  to: MailAddressRow[]
  subject: string
  body: string
  hasAttachments: boolean
  contactId: string | null
  dealId: string | null
  authorUserId: string | null
  status: 'received' | 'sent' | 'failed'
  error: string | null
  sentAt: string
  createdAt: string
}

export type MailAccountPatch = Partial<
  Pick<
    MailAccount,
    'status' | 'lastError' | 'lastSyncAt' | 'cursors' | 'credential' | 'displayName' | 'updatedAt'
  >
>

export interface MailStore {
  insertAccount(account: MailAccount): Promise<boolean>
  listAccounts(workspaceId: string): Promise<MailAccount[]>
  listAllAccounts(): Promise<MailAccount[]>
  getAccount(workspaceId: string, id: string): Promise<MailAccount | null>
  updateAccount(workspaceId: string, id: string, patch: MailAccountPatch): Promise<void>
  deleteAccount(workspaceId: string, id: string): Promise<boolean>
  /** False when this Message-ID is already stored for the mailbox. */
  insertMessage(message: MailMessage): Promise<boolean>
  listMessages(
    workspaceId: string,
    query: { contactId?: string; dealId?: string; limit: number },
  ): Promise<MailMessage[]>
}

const clone = <T>(value: T): T => structuredClone(value)

export class MemoryMailStore implements MailStore {
  private readonly accounts = new Map<string, MailAccount>()
  private readonly messages = new Map<string, MailMessage>()

  async insertAccount(account: MailAccount): Promise<boolean> {
    if (
      [...this.accounts.values()].some(
        (item) => item.workspaceId === account.workspaceId && item.address === account.address,
      )
    )
      return false
    this.accounts.set(account.id, clone(account))
    return true
  }

  async listAccounts(workspaceId: string): Promise<MailAccount[]> {
    return [...this.accounts.values()].filter((item) => item.workspaceId === workspaceId).map(clone)
  }

  async listAllAccounts(): Promise<MailAccount[]> {
    return [...this.accounts.values()].map(clone)
  }

  async getAccount(workspaceId: string, id: string): Promise<MailAccount | null> {
    const value = this.accounts.get(id)
    return value && value.workspaceId === workspaceId ? clone(value) : null
  }

  async updateAccount(workspaceId: string, id: string, patch: MailAccountPatch): Promise<void> {
    const value = this.accounts.get(id)
    if (value && value.workspaceId === workspaceId)
      this.accounts.set(id, { ...value, ...clone(patch) })
  }

  async deleteAccount(workspaceId: string, id: string): Promise<boolean> {
    const value = this.accounts.get(id)
    if (!value || value.workspaceId !== workspaceId) return false
    this.accounts.delete(id)
    for (const message of [...this.messages.values()])
      if (message.accountId === id) this.messages.delete(message.id)
    return true
  }

  async insertMessage(message: MailMessage): Promise<boolean> {
    if (
      [...this.messages.values()].some(
        (item) => item.accountId === message.accountId && item.messageId === message.messageId,
      )
    )
      return false
    this.messages.set(message.id, clone(message))
    return true
  }

  async listMessages(
    workspaceId: string,
    query: { contactId?: string; dealId?: string; limit: number },
  ): Promise<MailMessage[]> {
    return [...this.messages.values()]
      .filter((item) => item.workspaceId === workspaceId)
      .filter(
        (item) =>
          (query.contactId !== undefined && item.contactId === query.contactId) ||
          (query.dealId !== undefined && item.dealId === query.dealId),
      )
      .sort((a, b) => b.sentAt.localeCompare(a.sentAt))
      .slice(0, query.limit)
      .map(clone)
  }
}

// Postgres hands timestamps back as "2026-11-12 07:53:20+00"; callers compare and parse ISO.
const iso = (value: string) => new Date(value).toISOString()

type AccountRow = typeof mailAccounts.$inferSelect
type MessageRow = typeof mailMessages.$inferSelect

const accountFromRow = (row: AccountRow): MailAccount => ({
  ...row,
  status: row.status === 'error' ? 'error' : 'active',
  lastSyncAt: row.lastSyncAt ? iso(row.lastSyncAt) : null,
  createdAt: iso(row.createdAt),
  updatedAt: iso(row.updatedAt),
})

const messageFromRow = (row: MessageRow): MailMessage => ({
  ...row,
  direction: row.direction === 'out' ? 'out' : 'in',
  status: row.status === 'sent' || row.status === 'failed' ? row.status : 'received',
  sentAt: iso(row.sentAt),
  createdAt: iso(row.createdAt),
})

export class DrizzleMailStore implements MailStore {
  constructor(private readonly db: AeraDatabase) {}

  async insertAccount(account: MailAccount): Promise<boolean> {
    const rows = await this.db
      .insert(mailAccounts)
      .values(account)
      .onConflictDoNothing({ target: [mailAccounts.workspaceId, mailAccounts.address] })
      .returning({ id: mailAccounts.id })
    return rows.length === 1
  }

  async listAccounts(workspaceId: string): Promise<MailAccount[]> {
    const rows = await this.db
      .select()
      .from(mailAccounts)
      .where(eq(mailAccounts.workspaceId, workspaceId))
      .orderBy(mailAccounts.createdAt)
    return rows.map(accountFromRow)
  }

  async listAllAccounts(): Promise<MailAccount[]> {
    return (await this.db.select().from(mailAccounts)).map(accountFromRow)
  }

  async getAccount(workspaceId: string, id: string): Promise<MailAccount | null> {
    const [row] = await this.db
      .select()
      .from(mailAccounts)
      .where(and(eq(mailAccounts.id, id), eq(mailAccounts.workspaceId, workspaceId)))
      .limit(1)
    return row ? accountFromRow(row) : null
  }

  async updateAccount(workspaceId: string, id: string, patch: MailAccountPatch): Promise<void> {
    if (Object.keys(patch).length === 0) return
    await this.db
      .update(mailAccounts)
      .set(patch)
      .where(and(eq(mailAccounts.id, id), eq(mailAccounts.workspaceId, workspaceId)))
  }

  async deleteAccount(workspaceId: string, id: string): Promise<boolean> {
    const rows = await this.db
      .delete(mailAccounts)
      .where(and(eq(mailAccounts.id, id), eq(mailAccounts.workspaceId, workspaceId)))
      .returning({ id: mailAccounts.id })
    return rows.length === 1
  }

  async insertMessage(message: MailMessage): Promise<boolean> {
    const rows = await this.db
      .insert(mailMessages)
      .values(message)
      .onConflictDoNothing({ target: [mailMessages.accountId, mailMessages.messageId] })
      .returning({ id: mailMessages.id })
    return rows.length === 1
  }

  async listMessages(
    workspaceId: string,
    query: { contactId?: string; dealId?: string; limit: number },
  ): Promise<MailMessage[]> {
    const match: SQL[] = []
    if (query.contactId !== undefined) match.push(eq(mailMessages.contactId, query.contactId))
    if (query.dealId !== undefined) match.push(eq(mailMessages.dealId, query.dealId))
    if (match.length === 0) return []
    const rows = await this.db
      .select()
      .from(mailMessages)
      .where(and(eq(mailMessages.workspaceId, workspaceId), or(...match)))
      .orderBy(desc(mailMessages.sentAt))
      .limit(query.limit)
    return rows.map(messageFromRow)
  }
}
