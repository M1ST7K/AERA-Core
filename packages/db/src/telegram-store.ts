import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq } from 'drizzle-orm'
import type { AeraDatabase } from './store'
import { telegramAccounts, telegramSupportTickets } from './telegram-schema'

/** Languages the bot and the Mini App speak. */
export type TelegramLanguage = 'ru' | 'en'

export const TELEGRAM_LANGUAGES: readonly TelegramLanguage[] = ['ru', 'en']

export type TelegramPreferences = {
  notificationsEnabled: boolean
  digestEnabled: boolean
  criticalAlertsEnabled: boolean
  dataAlertIntervalMinutes?: number
  language: TelegramLanguage
}

export type TelegramAccount = TelegramPreferences & {
  telegramUserId: string
  workspaceId: string
  userId: string
  username: string | null
  firstName: string | null
  lastName: string | null
  isPlatformAdmin: boolean
  linkedAt: string
  lastSeenAt: string
}

export type TelegramSupportTicket = {
  id: string
  workspaceId: string
  telegramUserId: string
  userId: string
  status: string
  subject: string
  message: string
  adminReply: string | null
  createdAt: string
  updatedAt: string
  resolvedAt: string | null
}

export interface TelegramStore {
  getAccount(telegramUserId: string): Promise<TelegramAccount | undefined>
  upsertAccount(
    input: Omit<TelegramAccount, 'linkedAt'> & { linkedAt?: string },
  ): Promise<TelegramAccount>
  /** Atomic first-bind: never change another person's Telegram or create a second Telegram
   * link for the same AERA user. Backed by BOTH PostgreSQL unique constraints.
   */
  linkAccountOnce(
    input: Omit<TelegramAccount, 'linkedAt'> & { linkedAt?: string },
  ): Promise<'new' | 'existing' | 'conflict'>
  listAccounts(): Promise<TelegramAccount[]>
  /** The Telegram account linked to an AERA user; at most one (`telegram_accounts_user_uq`). */
  getAccountByUserId(userId: string): Promise<TelegramAccount | undefined>
  setWorkspace(telegramUserId: string, workspaceId: string, at: string): Promise<void>
  setPreferences(
    telegramUserId: string,
    patch: Partial<TelegramPreferences>,
    at: string,
  ): Promise<void>
  setPlatformAdmin(telegramUserId: string, value: boolean, at: string): Promise<void>
  countPlatformAdmins(): Promise<number>
  unlink(telegramUserId: string): Promise<void>
  createTicket(input: {
    workspaceId: string
    telegramUserId: string
    userId: string
    subject: string
    message: string
    at: string
  }): Promise<TelegramSupportTicket>
  listUserTickets(telegramUserId: string): Promise<TelegramSupportTicket[]>
  listOpenTickets(limit?: number): Promise<TelegramSupportTicket[]>
  resolveTicket(
    id: string,
    adminReply: string,
    at: string,
  ): Promise<TelegramSupportTicket | undefined>
}

const iso = (value: string): string => new Date(value).toISOString()
const isoOrNull = (value: string | null): string | null => (value ? iso(value) : null)
const account = (row: typeof telegramAccounts.$inferSelect): TelegramAccount => ({
  ...row,
  linkedAt: iso(row.linkedAt),
  lastSeenAt: iso(row.lastSeenAt),
})
const ticket = (row: typeof telegramSupportTickets.$inferSelect): TelegramSupportTicket => ({
  ...row,
  createdAt: iso(row.createdAt),
  updatedAt: iso(row.updatedAt),
  resolvedAt: isoOrNull(row.resolvedAt),
})

export class DrizzleTelegramStore implements TelegramStore {
  constructor(private readonly db: AeraDatabase) {}

  async getAccount(telegramUserId: string) {
    const [row] = await this.db
      .select()
      .from(telegramAccounts)
      .where(eq(telegramAccounts.telegramUserId, telegramUserId))
      .limit(1)
    return row ? account(row) : undefined
  }

  async getAccountByUserId(userId: string) {
    const [row] = await this.db
      .select()
      .from(telegramAccounts)
      .where(eq(telegramAccounts.userId, userId))
      .limit(1)
    return row ? account(row) : undefined
  }

  async upsertAccount(input: Omit<TelegramAccount, 'linkedAt'> & { linkedAt?: string }) {
    const values = { ...input, linkedAt: input.linkedAt ?? input.lastSeenAt }
    const [row] = await this.db
      .insert(telegramAccounts)
      .values(values)
      .onConflictDoUpdate({
        target: telegramAccounts.telegramUserId,
        set: {
          workspaceId: input.workspaceId,
          userId: input.userId,
          username: input.username,
          firstName: input.firstName,
          lastName: input.lastName,
          lastSeenAt: input.lastSeenAt,
          notificationsEnabled: input.notificationsEnabled,
          digestEnabled: input.digestEnabled,
          criticalAlertsEnabled: input.criticalAlertsEnabled,
          ...(input.dataAlertIntervalMinutes !== undefined
            ? { dataAlertIntervalMinutes: input.dataAlertIntervalMinutes }
            : {}),
          language: input.language,
          isPlatformAdmin: input.isPlatformAdmin,
        },
      })
      .returning()
    if (!row) throw new Error('Telegram account upsert failed')
    return account(row)
  }

  async linkAccountOnce(input: Omit<TelegramAccount, 'linkedAt'> & { linkedAt?: string }) {
    const values = { ...input, linkedAt: input.linkedAt ?? input.lastSeenAt }
    // Never UPSERT a foreign account: a conflicting Telegram ID must not change
    // its userId, while the unique(user_id) index prevents a second Telegram ID.
    const [inserted] = await this.db
      .insert(telegramAccounts)
      .values(values)
      .onConflictDoNothing()
      .returning({ telegramUserId: telegramAccounts.telegramUserId })
    if (inserted) return 'new' as const
    const [byTelegram, byUser] = await Promise.all([
      this.getAccount(input.telegramUserId),
      this.getAccountByUserId(input.userId),
    ])
    return byTelegram?.userId === input.userId &&
      byUser?.telegramUserId === input.telegramUserId
      ? 'existing' as const
      : 'conflict' as const
  }

  async listAccounts() {
    return (
      await this.db.select().from(telegramAccounts).orderBy(asc(telegramAccounts.linkedAt))
    ).map(account)
  }

  async setWorkspace(telegramUserId: string, workspaceId: string, at: string) {
    await this.db
      .update(telegramAccounts)
      .set({ workspaceId, lastSeenAt: at })
      .where(eq(telegramAccounts.telegramUserId, telegramUserId))
  }

  async setPreferences(telegramUserId: string, patch: Partial<TelegramPreferences>, at: string) {
    await this.db
      .update(telegramAccounts)
      .set({ ...patch, lastSeenAt: at })
      .where(eq(telegramAccounts.telegramUserId, telegramUserId))
  }

  async setPlatformAdmin(telegramUserId: string, value: boolean, at: string) {
    await this.db
      .update(telegramAccounts)
      .set({ isPlatformAdmin: value, lastSeenAt: at })
      .where(eq(telegramAccounts.telegramUserId, telegramUserId))
  }

  async countPlatformAdmins() {
    const rows = await this.db
      .select({ id: telegramAccounts.telegramUserId })
      .from(telegramAccounts)
      .where(eq(telegramAccounts.isPlatformAdmin, true))
    return rows.length
  }

  async unlink(telegramUserId: string) {
    await this.db
      .delete(telegramAccounts)
      .where(eq(telegramAccounts.telegramUserId, telegramUserId))
  }

  async createTicket(input: {
    workspaceId: string
    telegramUserId: string
    userId: string
    subject: string
    message: string
    at: string
  }) {
    const [row] = await this.db
      .insert(telegramSupportTickets)
      .values({ id: `tgs_${randomUUID()}`, ...input, createdAt: input.at, updatedAt: input.at })
      .returning()
    if (!row) throw new Error('Telegram support ticket insert failed')
    return ticket(row)
  }

  async listUserTickets(telegramUserId: string) {
    return (
      await this.db
        .select()
        .from(telegramSupportTickets)
        .where(eq(telegramSupportTickets.telegramUserId, telegramUserId))
        .orderBy(desc(telegramSupportTickets.createdAt))
    ).map(ticket)
  }

  async listOpenTickets(limit = 50) {
    return (
      await this.db
        .select()
        .from(telegramSupportTickets)
        .where(eq(telegramSupportTickets.status, 'open'))
        .orderBy(desc(telegramSupportTickets.createdAt))
        .limit(limit)
    ).map(ticket)
  }

  async resolveTicket(id: string, adminReply: string, at: string) {
    const [row] = await this.db
      .update(telegramSupportTickets)
      .set({ status: 'resolved', adminReply, updatedAt: at, resolvedAt: at })
      .where(and(eq(telegramSupportTickets.id, id), eq(telegramSupportTickets.status, 'open')))
      .returning()
    return row ? ticket(row) : undefined
  }
}

export class MemoryTelegramStore implements TelegramStore {
  private readonly accounts = new Map<string, TelegramAccount>()
  private readonly tickets = new Map<string, TelegramSupportTicket>()

  async getAccount(id: string) {
    return this.accounts.get(id) ? structuredClone(this.accounts.get(id)!) : undefined
  }
  async upsertAccount(input: Omit<TelegramAccount, 'linkedAt'> & { linkedAt?: string }) {
    const previous = this.accounts.get(input.telegramUserId)
    const value: TelegramAccount = {
      ...input,
      dataAlertIntervalMinutes: input.dataAlertIntervalMinutes ?? previous?.dataAlertIntervalMinutes ?? 10,
      linkedAt: previous?.linkedAt ?? input.linkedAt ?? input.lastSeenAt,
    }
    this.accounts.set(input.telegramUserId, value)
    return structuredClone(value)
  }
  async linkAccountOnce(input: Omit<TelegramAccount, 'linkedAt'> & { linkedAt?: string }) {
    const existing = this.accounts.get(input.telegramUserId)
    const sameUser = [...this.accounts.values()].find((row) => row.userId === input.userId)
    if (existing || sameUser) {
      return existing?.userId === input.userId &&
        sameUser?.telegramUserId === input.telegramUserId
        ? 'existing' as const
        : 'conflict' as const
    }
    // All checks and the write run synchronously before the first await, matching
    // the uniqueness behavior of the production store.
    this.accounts.set(input.telegramUserId, {
      ...input,
      dataAlertIntervalMinutes: input.dataAlertIntervalMinutes ?? 10,
      linkedAt: input.linkedAt ?? input.lastSeenAt,
    })
    return 'new' as const
  }
  async listAccounts() {
    return [...this.accounts.values()].map((x) => structuredClone(x))
  }
  async getAccountByUserId(userId: string) {
    const found = [...this.accounts.values()].find((x) => x.userId === userId)
    return found ? structuredClone(found) : undefined
  }
  async setWorkspace(id: string, workspaceId: string, at: string) {
    const value = this.accounts.get(id)
    if (value) this.accounts.set(id, { ...value, workspaceId, lastSeenAt: at })
  }
  async setPreferences(id: string, patch: Partial<TelegramPreferences>, at: string) {
    const value = this.accounts.get(id)
    if (value) this.accounts.set(id, { ...value, ...patch, lastSeenAt: at })
  }
  async setPlatformAdmin(id: string, isPlatformAdmin: boolean, at: string) {
    const value = this.accounts.get(id)
    if (value) this.accounts.set(id, { ...value, isPlatformAdmin, lastSeenAt: at })
  }
  async countPlatformAdmins() {
    return [...this.accounts.values()].filter((x) => x.isPlatformAdmin).length
  }
  async unlink(id: string) {
    this.accounts.delete(id)
  }
  async createTicket(input: {
    workspaceId: string
    telegramUserId: string
    userId: string
    subject: string
    message: string
    at: string
  }) {
    const value: TelegramSupportTicket = {
      id: `tgs_${randomUUID()}`,
      ...input,
      status: 'open',
      adminReply: null,
      createdAt: input.at,
      updatedAt: input.at,
      resolvedAt: null,
    }
    this.tickets.set(value.id, value)
    return structuredClone(value)
  }
  async listUserTickets(id: string) {
    return [...this.tickets.values()]
      .filter((x) => x.telegramUserId === id)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((x) => structuredClone(x))
  }
  async listOpenTickets(limit = 50) {
    return [...this.tickets.values()]
      .filter((x) => x.status === 'open')
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map((x) => structuredClone(x))
  }
  async resolveTicket(id: string, adminReply: string, at: string) {
    const value = this.tickets.get(id)
    if (!value || value.status !== 'open') return undefined
    const next = { ...value, status: 'resolved', adminReply, updatedAt: at, resolvedAt: at }
    this.tickets.set(id, next)
    return structuredClone(next)
  }
}
