import { and, eq, gt, isNull } from 'drizzle-orm'
import type { AeraDatabase } from './store'
import { maxAccounts, maxLinkGrants } from './max-schema'
import { users } from './schema'

export type MaxLanguage = 'ru' | 'en'

export type MaxAccount = {
  maxUserId: string
  workspaceId: string
  userId: string
  chatId: string
  username: string | null
  firstName: string | null
  lastName: string | null
  language: MaxLanguage
  notificationsEnabled: boolean
  digestEnabled: boolean
  criticalAlertsEnabled: boolean
  lastAlertFingerprint: string | null
  lastDigestDate: string | null
  linkedAt: string
  lastSeenAt: string
  stoppedAt: string | null
}

export type MaxLinkGrant = {
  tokenDigest: string
  workspaceId: string
  userId: string
  createdAt: string
  expiresAt: string
  consumedAt: string | null
}

export type MaxLinkResult = 'linked' | 'max_already_linked'

export interface MaxStore {
  insertGrant(grant: MaxLinkGrant): Promise<void>
  consumeGrant(tokenDigest: string, consumedAt: string): Promise<MaxLinkGrant | null>
  getAccount(maxUserId: string): Promise<MaxAccount | null>
  getAccountByUserId(userId: string): Promise<MaxAccount | null>
  listAccounts(): Promise<MaxAccount[]>
  linkAccount(account: MaxAccount): Promise<MaxLinkResult>
  stopAccount(maxUserId: string, stoppedAt: string): Promise<boolean>
  unlinkUser(workspaceId: string, userId: string): Promise<boolean>
  updateDeliveryState(
    maxUserId: string,
    patch: Partial<Pick<MaxAccount, 'lastAlertFingerprint' | 'lastDigestDate'>>,
    at: string,
  ): Promise<void>
}

export class MemoryMaxStore implements MaxStore {
  private readonly grants = new Map<string, MaxLinkGrant>()
  private readonly accounts = new Map<string, MaxAccount>()

  async insertGrant(grant: MaxLinkGrant): Promise<void> {
    if (this.grants.has(grant.tokenDigest)) throw new Error('MAX_LINK_GRANT_EXISTS')
    this.grants.set(grant.tokenDigest, structuredClone(grant))
  }

  async consumeGrant(tokenDigest: string, consumedAt: string): Promise<MaxLinkGrant | null> {
    const grant = this.grants.get(tokenDigest)
    if (!grant || grant.consumedAt || grant.expiresAt <= consumedAt) return null
    const consumed = { ...grant, consumedAt }
    this.grants.set(tokenDigest, consumed)
    return structuredClone(consumed)
  }

  async getAccount(maxUserId: string): Promise<MaxAccount | null> {
    const value = this.accounts.get(maxUserId)
    return value ? structuredClone(value) : null
  }

  async getAccountByUserId(userId: string): Promise<MaxAccount | null> {
    const value = [...this.accounts.values()].find((item) => item.userId === userId)
    return value ? structuredClone(value) : null
  }

  async listAccounts(): Promise<MaxAccount[]> {
    return [...this.accounts.values()].map((item) => structuredClone(item))
  }

  async linkAccount(account: MaxAccount): Promise<MaxLinkResult> {
    const byMax = this.accounts.get(account.maxUserId)
    if (byMax && byMax.userId !== account.userId) return 'max_already_linked'
    const byUser = [...this.accounts.values()].find((item) => item.userId === account.userId)
    if (byUser && byUser.maxUserId !== account.maxUserId) this.accounts.delete(byUser.maxUserId)
    this.accounts.set(account.maxUserId, structuredClone(account))
    return 'linked'
  }

  async stopAccount(maxUserId: string, stoppedAt: string): Promise<boolean> {
    const account = this.accounts.get(maxUserId)
    if (!account) return false
    this.accounts.set(maxUserId, { ...account, stoppedAt, lastSeenAt: stoppedAt })
    return true
  }

  async unlinkUser(workspaceId: string, userId: string): Promise<boolean> {
    const account = [...this.accounts.values()].find(
      (item) => item.workspaceId === workspaceId && item.userId === userId,
    )
    if (!account) return false
    this.accounts.delete(account.maxUserId)
    return true
  }

  async updateDeliveryState(
    maxUserId: string,
    patch: Partial<Pick<MaxAccount, 'lastAlertFingerprint' | 'lastDigestDate'>>,
    at: string,
  ): Promise<void> {
    const account = this.accounts.get(maxUserId)
    if (account) this.accounts.set(maxUserId, { ...account, ...patch, lastSeenAt: at })
  }
}

export class DrizzleMaxStore implements MaxStore {
  constructor(private readonly db: AeraDatabase) {}

  async insertGrant(grant: MaxLinkGrant): Promise<void> {
    await this.db.insert(maxLinkGrants).values(grant)
  }

  async consumeGrant(tokenDigest: string, consumedAt: string): Promise<MaxLinkGrant | null> {
    const [row] = await this.db
      .update(maxLinkGrants)
      .set({ consumedAt })
      .where(
        and(
          eq(maxLinkGrants.tokenDigest, tokenDigest),
          isNull(maxLinkGrants.consumedAt),
          gt(maxLinkGrants.expiresAt, consumedAt),
        ),
      )
      .returning()
    return row ? (row as MaxLinkGrant) : null
  }

  async getAccount(maxUserId: string): Promise<MaxAccount | null> {
    const [row] = await this.db
      .select()
      .from(maxAccounts)
      .where(eq(maxAccounts.maxUserId, maxUserId))
      .limit(1)
    return row ? (row as MaxAccount) : null
  }

  async getAccountByUserId(userId: string): Promise<MaxAccount | null> {
    // A disabled identity can retain its workspace membership and MAX link for audit/history.
    // Delivery must nevertheless stop immediately, including retries already queued before disable.
    const [user] = await this.db
      .select({ disabledAt: users.disabledAt })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)
    if (!user || user.disabledAt) return null
    const [row] = await this.db
      .select()
      .from(maxAccounts)
      .where(eq(maxAccounts.userId, userId))
      .limit(1)
    return row ? (row as MaxAccount) : null
  }

  async listAccounts(): Promise<MaxAccount[]> {
    return (await this.db.select().from(maxAccounts)) as MaxAccount[]
  }

  async linkAccount(account: MaxAccount): Promise<MaxLinkResult> {
    return this.db.transaction(async (tx) => {
      const [byMax] = await tx
        .select({ userId: maxAccounts.userId })
        .from(maxAccounts)
        .where(eq(maxAccounts.maxUserId, account.maxUserId))
        .limit(1)
      if (byMax && byMax.userId !== account.userId) return 'max_already_linked' as const
      await tx.delete(maxAccounts).where(eq(maxAccounts.userId, account.userId))
      await tx.insert(maxAccounts).values(account)
      return 'linked' as const
    })
  }

  async stopAccount(maxUserId: string, stoppedAt: string): Promise<boolean> {
    const rows = await this.db
      .update(maxAccounts)
      .set({ stoppedAt, lastSeenAt: stoppedAt })
      .where(eq(maxAccounts.maxUserId, maxUserId))
      .returning({ id: maxAccounts.maxUserId })
    return rows.length === 1
  }

  async unlinkUser(workspaceId: string, userId: string): Promise<boolean> {
    const rows = await this.db
      .delete(maxAccounts)
      .where(and(eq(maxAccounts.workspaceId, workspaceId), eq(maxAccounts.userId, userId)))
      .returning({ id: maxAccounts.maxUserId })
    return rows.length === 1
  }

  async updateDeliveryState(
    maxUserId: string,
    patch: Partial<Pick<MaxAccount, 'lastAlertFingerprint' | 'lastDigestDate'>>,
    at: string,
  ): Promise<void> {
    await this.db
      .update(maxAccounts)
      .set({ ...patch, lastSeenAt: at })
      .where(eq(maxAccounts.maxUserId, maxUserId))
  }
}