import type { StoredConnectorCredential } from '@aera/ingestion'
import { and, desc, eq, gte, isNull, or, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import {
  mailAccounts,
  mailMessages,
  mailTemplates,
  unsortedDismissals,
  type MailAddressRow,
} from './mail-schema'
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
  /** Letters from strangers go to «Неразобранное»; off by default, so personal mail stays out. */
  collectUnsorted: boolean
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
  /** Sent letters with open tracking carry a pixel token; opens are counted by it. */
  trackToken?: string | null
  openedAt?: string | null
  openCount?: number
}

export type MailTemplate = {
  id: string
  workspaceId: string
  name: string
  subject: string
  body: string
  createdBy: string
  createdAt: string
  updatedAt: string
}

export type MailAccountPatch = Partial<
  Pick<
    MailAccount,
    | 'status'
    | 'lastError'
    | 'lastSyncAt'
    | 'cursors'
    | 'credential'
    | 'displayName'
    | 'collectUnsorted'
    | 'updatedAt'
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
  /** Letters from people who are not clients yet, newest first («Неразобранное»). */
  listUnsorted(workspaceId: string, since: string, limit: number): Promise<MailMessage[]>
  /** Links a stranger's stored letters to the client made from them; returns how many. */
  assignSender(
    workspaceId: string,
    address: string,
    link: { contactId: string; dealId: string | null },
  ): Promise<number>
  /** Forgets a stranger's stored letters, for a sender the person chose to ignore. */
  deleteUnsorted(workspaceId: string, address: string): Promise<number>
  listDismissed(workspaceId: string): Promise<Set<string>>
  dismiss(workspaceId: string, key: string, actorId: string, at: string): Promise<void>
  /** Records one open of a tracked letter; false for an unknown token. */
  markOpened(token: string, at: string): Promise<boolean>
  listTemplates(workspaceId: string): Promise<MailTemplate[]>
  saveTemplate(template: MailTemplate): Promise<void>
  deleteTemplate(workspaceId: string, id: string): Promise<boolean>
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

  private readonly dismissed = new Map<string, Set<string>>()

  private strangers(workspaceId: string, address?: string) {
    return [...this.messages.values()].filter(
      (item) =>
        item.workspaceId === workspaceId &&
        item.contactId === null &&
        item.direction === 'in' &&
        (address === undefined || item.fromAddress.toLowerCase() === address),
    )
  }

  async listUnsorted(workspaceId: string, since: string, limit: number) {
    return this.strangers(workspaceId)
      .filter((item) => item.sentAt >= since)
      .sort((a, b) => b.sentAt.localeCompare(a.sentAt))
      .slice(0, limit)
      .map(clone)
  }

  async assignSender(
    workspaceId: string,
    address: string,
    link: { contactId: string; dealId: string | null },
  ) {
    const rows = this.strangers(workspaceId, address)
    for (const row of rows) Object.assign(row, link)
    return rows.length
  }

  async deleteUnsorted(workspaceId: string, address: string) {
    const rows = this.strangers(workspaceId, address)
    for (const row of rows) this.messages.delete(row.id)
    return rows.length
  }

  async listDismissed(workspaceId: string) {
    return new Set(this.dismissed.get(workspaceId) ?? [])
  }

  async dismiss(workspaceId: string, key: string) {
    const set = this.dismissed.get(workspaceId) ?? new Set<string>()
    set.add(key)
    this.dismissed.set(workspaceId, set)
  }

  private readonly templates = new Map<string, MailTemplate>()

  async markOpened(token: string, at: string) {
    const row = [...this.messages.values()].find((item) => item.trackToken === token)
    if (!row) return false
    row.openedAt ??= at
    row.openCount = (row.openCount ?? 0) + 1
    return true
  }

  async listTemplates(workspaceId: string) {
    return [...this.templates.values()]
      .filter((item) => item.workspaceId === workspaceId)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(clone)
  }

  async saveTemplate(template: MailTemplate) {
    const current = this.templates.get(template.id)
    if (current && current.workspaceId !== template.workspaceId) return
    this.templates.set(template.id, clone(template))
  }

  async deleteTemplate(workspaceId: string, id: string) {
    const row = this.templates.get(id)
    if (!row || row.workspaceId !== workspaceId) return false
    return this.templates.delete(id)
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
  openedAt: row.openedAt ? iso(row.openedAt) : null,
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

  private strangers(workspaceId: string, address: string) {
    return and(
      eq(mailMessages.workspaceId, workspaceId),
      isNull(mailMessages.contactId),
      eq(mailMessages.direction, 'in'),
      sql`lower(${mailMessages.fromAddress}) = ${address}`,
    )
  }

  async listUnsorted(workspaceId: string, since: string, limit: number) {
    const rows = await this.db
      .select()
      .from(mailMessages)
      .where(
        and(
          eq(mailMessages.workspaceId, workspaceId),
          isNull(mailMessages.contactId),
          eq(mailMessages.direction, 'in'),
          gte(mailMessages.sentAt, since),
        ),
      )
      .orderBy(desc(mailMessages.sentAt))
      .limit(limit)
    return rows.map(messageFromRow)
  }

  async assignSender(
    workspaceId: string,
    address: string,
    link: { contactId: string; dealId: string | null },
  ) {
    const rows = await this.db
      .update(mailMessages)
      .set(link)
      .where(this.strangers(workspaceId, address))
      .returning({ id: mailMessages.id })
    return rows.length
  }

  async deleteUnsorted(workspaceId: string, address: string) {
    const rows = await this.db
      .delete(mailMessages)
      .where(this.strangers(workspaceId, address))
      .returning({ id: mailMessages.id })
    return rows.length
  }

  async listDismissed(workspaceId: string) {
    const rows = await this.db
      .select({ key: unsortedDismissals.key })
      .from(unsortedDismissals)
      .where(eq(unsortedDismissals.workspaceId, workspaceId))
    return new Set(rows.map((row) => row.key))
  }

  async dismiss(workspaceId: string, key: string, actorId: string, at: string) {
    await this.db
      .insert(unsortedDismissals)
      .values({ workspaceId, key, dismissedBy: actorId, dismissedAt: at })
      .onConflictDoNothing()
  }

  async markOpened(token: string, at: string) {
    const rows = await this.db
      .update(mailMessages)
      .set({
        openedAt: sql`coalesce(${mailMessages.openedAt}, ${at}::timestamptz)`,
        openCount: sql`${mailMessages.openCount} + 1`,
      })
      .where(eq(mailMessages.trackToken, token))
      .returning({ id: mailMessages.id })
    return rows.length === 1
  }

  async listTemplates(workspaceId: string) {
    const rows = await this.db
      .select()
      .from(mailTemplates)
      .where(eq(mailTemplates.workspaceId, workspaceId))
      .orderBy(mailTemplates.name)
    return rows.map((row) => ({
      ...row,
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
    }))
  }

  async saveTemplate(template: MailTemplate) {
    await this.db
      .insert(mailTemplates)
      .values(template)
      .onConflictDoUpdate({
        target: mailTemplates.id,
        set: {
          name: template.name,
          subject: template.subject,
          body: template.body,
          updatedAt: template.updatedAt,
        },
        setWhere: eq(mailTemplates.workspaceId, template.workspaceId),
      })
  }

  async deleteTemplate(workspaceId: string, id: string) {
    const rows = await this.db
      .delete(mailTemplates)
      .where(and(eq(mailTemplates.workspaceId, workspaceId), eq(mailTemplates.id, id)))
      .returning({ id: mailTemplates.id })
    return rows.length === 1
  }
}
