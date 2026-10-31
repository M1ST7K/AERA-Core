import { acceptedDelivery } from '@aera/domain'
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
})
