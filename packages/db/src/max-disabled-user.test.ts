import { sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { createPgliteDb } from './index'
import { DrizzleMaxStore, type MaxAccount } from './max-store'

describe('MAX disabled user delivery guard', () => {
  it('hides an existing MAX binding after the AERA user is disabled', async () => {
    const pg = await createPgliteDb()
    try {
      await pg.db.execute(
        sql`insert into workspaces (id, name, base_currency, timezone, locale) values ('ws_1', 'W', 'RUB', 'UTC', 'ru-RU')`,
      )
      await pg.db.execute(
        sql`insert into users (id, email, display_name, created_at) values ('user_1', 'u@aera.invalid', 'U', '2026-10-30T12:00:00.000Z')`,
      )
      const store = new DrizzleMaxStore(pg.db as never)
      const account: MaxAccount = {
        maxUserId: 'max_1',
        workspaceId: 'ws_1',
        userId: 'user_1',
        chatId: 'chat_1',
        username: null,
        firstName: 'U',
        lastName: null,
        language: 'ru',
        notificationsEnabled: true,
        digestEnabled: true,
        criticalAlertsEnabled: true,
        lastAlertFingerprint: null,
        lastDigestDate: null,
        linkedAt: '2026-10-30T12:00:00.000Z',
        lastSeenAt: '2026-10-30T12:00:00.000Z',
        stoppedAt: null,
      }
      expect(await store.linkAccount(account)).toBe('linked')
      expect((await store.getAccountByUserId('user_1'))?.chatId).toBe('chat_1')

      await pg.db.execute(
        sql`update users set disabled_at = '2026-10-30T12:01:00.000Z' where id = 'user_1'`,
      )

      // The binding is retained for history, but delivery lookup fails closed immediately.
      expect(await store.getAccount('max_1')).not.toBeNull()
      expect(await store.getAccountByUserId('user_1')).toBeNull()
    } finally {
      await pg.close()
    }
  })
})
