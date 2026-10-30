import { sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { createPgliteDb } from './pglite'
import { DrizzleNotificationStore } from './notification-store'

describe('notification delivery sending state', () => {
  it('persists sending and abandons an expired lease as unknown', async () => {
    const pg = await createPgliteDb()
    try {
      await pg.db.execute(
        sql`insert into workspaces (id, name, base_currency, timezone, locale) values ('ws_send', 'W', 'RUB', 'UTC', 'ru-RU')`,
      )
      await pg.db.execute(
        sql`insert into users (id, email, display_name, created_at) values ('user_send', 'send@aera.invalid', 'U', '2026-10-30T12:00:00.000Z')`,
      )
      const store = new DrizzleNotificationStore(pg.db as never)
      await store.insertNotification({
        id: 'ntf_send',
        userId: 'user_send',
        workspaceId: 'ws_send',
        kind: 'signal',
        title: 'Сигнал',
        body: 'Текст',
        link: '/sales',
        dedupKey: 'signal:send',
        createdAt: '2026-10-30T12:00:00.000Z',
        readAt: null,
      })
      await store.saveDelivery({
        notificationId: 'ntf_send',
        workspaceId: 'ws_send',
        channel: 'max',
        status: 'retrying',
        attempts: 1,
        code: 'TEMPORARY',
        providerMessageId: null,
        nextAttemptAt: '2026-10-30T12:01:00.000Z',
        updatedAt: '2026-10-30T12:00:00.000Z',
      })

      const claimed = await store.claimDeliveries(
        '2026-10-30T12:01:00.000Z',
        '2026-10-30T12:06:00.000Z',
        10,
      )
      expect(claimed).toHaveLength(1)
      expect(
        await store.markDeliverySending(
          'ntf_send',
          'ws_send',
          'max',
          '2026-10-30T12:01:00.000Z',
        ),
      ).toBe(true)
      expect(await store.listDeliveries('user_send', ['ntf_send'])).toMatchObject([
        { status: 'sending', nextAttemptAt: '2026-10-30T12:06:00.000Z' },
      ])

      expect(await store.abandonUnknownDeliveries('2026-10-30T12:07:00.000Z')).toBe(1)
      expect(await store.listDeliveries('user_send', ['ntf_send'])).toMatchObject([
        {
          status: 'unknown',
          code: 'DELIVERY_OUTCOME_UNKNOWN',
          attempts: 1,
          nextAttemptAt: null,
        },
      ])
      expect(
        await store.claimDeliveries(
          '2026-10-30T12:08:00.000Z',
          '2026-10-30T12:13:00.000Z',
          10,
        ),
      ).toEqual([])
    } finally {
      await pg.close()
    }
  })
})
