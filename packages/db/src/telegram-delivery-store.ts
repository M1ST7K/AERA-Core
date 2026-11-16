import { eq } from 'drizzle-orm'
import type { AeraDatabase } from './store'
import { telegramAccounts } from './telegram-schema'

export type TelegramDeliveryState = {
  lastAlertFingerprint: string | null
  lastDigestDate: string | null
  lastDataAlertAt?: string | null
}

export class DrizzleTelegramDeliveryStore {
  constructor(private readonly db: AeraDatabase) {}

  async get(telegramUserId: string): Promise<TelegramDeliveryState | undefined> {
    const [row] = await this.db
      .select({
        lastAlertFingerprint: telegramAccounts.lastAlertFingerprint,
        lastDigestDate: telegramAccounts.lastDigestDate,
        lastDataAlertAt: telegramAccounts.lastDataAlertAt,
      })
      .from(telegramAccounts)
      .where(eq(telegramAccounts.telegramUserId, telegramUserId))
      .limit(1)
    return row
  }

  async update(telegramUserId: string, patch: Partial<TelegramDeliveryState>, at: string) {
    await this.db
      .update(telegramAccounts)
      .set({ ...patch, lastSeenAt: at })
      .where(eq(telegramAccounts.telegramUserId, telegramUserId))
  }
}
