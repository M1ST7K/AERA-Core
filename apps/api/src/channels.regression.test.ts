import { createPgliteDb, DrizzleMaxStore } from '@aera/db'
import { acceptedDelivery } from '@aera/domain'
import { sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { maxNoticeChannel } from './channels'

const BASE = 'https://aera-platform.ru'
const notice = { title: 'Сигнал', body: 'Текст', link: '/sales' }

describe('MAX notice safety regressions', () => {
  it('does not send a workspace notice through a MAX account linked in another workspace', async () => {
    const sent: string[] = []
    const channel = maxNoticeChannel({
      accounts: {
        getAccountByUserId: async () => ({
          workspaceId: 'ws_a',
          chatId: '42',
          language: 'ru' as const,
          stoppedAt: null,
        }),
      },
      sendText: async (chatId) => {
        sent.push(chatId)
        return acceptedDelivery('mid')
      },
      baseUrl: BASE,
    })

    expect(await channel.send('user_1', 'ws_b', notice)).toBeNull()
    expect(sent).toEqual([])
    expect(await channel.send('user_1', 'ws_a', notice)).toEqual(acceptedDelivery('mid'))
    expect(sent).toEqual(['42'])
  })

  it('stops resolving a persisted MAX destination as soon as the user is disabled', async () => {
    const pg = await createPgliteDb()
    try {
      const at = '2026-10-30T12:00:00.000Z'
      await pg.db.execute(
        sql`insert into workspaces (id, name, base_currency, timezone, locale) values ('ws_1', 'W', 'RUB', 'UTC', 'ru-RU')`,
      )
      await pg.db.execute(
        sql`insert into users (id, email, display_name, created_at) values ('user_1', 'u@aera.invalid', 'U', ${at})`,
      )
      await pg.db.execute(sql`
        insert into max_accounts (
          max_user_id, workspace_id, user_id, chat_id, language, linked_at, last_seen_at
        ) values ('max_1', 'ws_1', 'user_1', '42', 'ru', ${at}, ${at})
      `)

      const store = new DrizzleMaxStore(pg.db as never)
      expect(await store.getAccountByUserId('user_1')).toMatchObject({
        workspaceId: 'ws_1',
        chatId: '42',
      })

      await pg.db.execute(sql`update users set disabled_at = ${at} where id = 'user_1'`)
      expect(await store.getAccountByUserId('user_1')).toBeNull()
    } finally {
      await pg.close()
    }
  })
})
