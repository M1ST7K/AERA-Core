import { createPgliteDb, DrizzleNotificationStore, MemoryNotificationStore } from '@aera/db'
import {
  acceptedDelivery,
  rejectedDelivery,
  retryableDelivery,
  unknownDelivery,
  type ChannelNotice,
  type DeliveryResult,
} from '@aera/domain'
import { sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import {
  emailNoticeChannel,
  emailSend,
  maxNoticeChannel,
  telegramTrialNoticeChannel,
  type NoticeChannelAdapter,
} from './channels'
import { MailAddressError, SmtpReplyError, SmtpUnconfirmedDeliveryError } from './email'
import { NotificationCenter } from './notifications'

const KEY = Buffer.alloc(32, 7).toString('base64')
const BASE = 'https://aera-platform.ru'
let clock = new Date('2026-10-30T12:00:00.000Z')
const event = {
  userId: 'user_1',
  workspaceId: 'ws_1',
  kind: 'signal' as const,
  title: 'Клиенты в риске оттока',
  body: 'ООО «Ромашка»: нет оплаты 20 дней',
  link: '/records/organizations/c1',
  dedupKey: 'risk:1',
}

/** A channel that answers from a script and remembers what it was asked to send. */
function fakeChannel(
  channel: 'max' | 'email',
  answers: Array<DeliveryResult | null | Error>,
): NoticeChannelAdapter & { sent: ChannelNotice[] } {
  const sent: ChannelNotice[] = []
  return {
    channel,
    sent,
    send: async (_userId, _workspaceId, notice) => {
      const answer = answers.length
        ? (answers.shift() as DeliveryResult | null | Error)
        : acceptedDelivery('ok')
      if (answer instanceof Error) throw answer
      if (answer) sent.push(notice)
      return answer
    },
  }
}

async function idOf(c: NotificationCenter, dedupKey: string) {
  const { items } = await c.store.listNotifications('user_1', 50)
  return items.find((item) => item.dedupKey === dedupKey)!.id
}

function center(store = new MemoryNotificationStore()) {
  return new NotificationCenter(
    store,
    KEY,
    () => clock,
    async () => 'sent',
  )
}

describe('notice copies to other channels', () => {
  it('copies to MAX by default and to email only after the user turns it on', async () => {
    const c = center()
    const max = fakeChannel('max', [acceptedDelivery('mid-1')])
    const email = fakeChannel('email', [acceptedDelivery('smtp-1')])
    c.useChannels([max, email])
    expect(await c.notify(event)).toBe(true)
    expect(max.sent).toEqual([{ title: event.title, body: event.body, link: event.link }])
    expect(email.sent).toEqual([])

    await c.store.updateSettings('user_1', { channelEmail: true, channelMax: false }, '')
    expect(await c.notify({ ...event, dedupKey: 'risk:2' })).toBe(true)
    expect(max.sent).toHaveLength(1)
    expect(email.sent).toHaveLength(1)
    // The same event never goes out twice.
    expect(await c.notify(event)).toBe(false)
    expect(max.sent).toHaveLength(1)

    const { items } = await c.store.listNotifications('user_1', 10)
    const deliveries = await c.store.listDeliveries(
      'user_1',
      items.map((item) => item.id),
    )
    expect(deliveries.map((d) => [d.channel, d.status, d.providerMessageId]).sort()).toEqual([
      ['email', 'sent', 'smtp-1'],
      ['max', 'sent', 'mid-1'],
    ])
    expect(
      await c.store.listDeliveries(
        'someone_else',
        items.map((item) => item.id),
      ),
    ).toEqual([])
  })

  it('retries a passing failure, records nothing without a destination, never resends unknown', async () => {
    clock = new Date('2026-10-30T12:00:00.000Z')
    const c = center()
    const max = fakeChannel('max', [
      retryableDelivery('RATE_LIMITED'),
      acceptedDelivery('mid-2'),
      null,
      new Error('socket closed'),
    ])
    c.useChannels([max])
    await c.notify(event)
    const id = await idOf(c, 'risk:1')
    expect(await c.store.listDeliveries('user_1', [id])).toMatchObject([
      { status: 'retrying', attempts: 1, nextAttemptAt: '2026-10-30T12:01:00.000Z' },
    ])
    expect(await c.retryDeliveries()).toBe(0)
    clock = new Date('2026-10-30T12:01:00.000Z')
    expect(await c.retryDeliveries()).toBe(1)
    expect(await c.store.listDeliveries('user_1', [id])).toMatchObject([
      { status: 'sent', attempts: 2, providerMessageId: 'mid-2', nextAttemptAt: null },
    ])

    await c.notify({ ...event, dedupKey: 'risk:3' })
    const unlinked = await idOf(c, 'risk:3')
    expect(await c.store.listDeliveries('user_1', [unlinked])).toEqual([])

    await c.notify({ ...event, dedupKey: 'risk:4' })
    const broken = await idOf(c, 'risk:4')
    expect(await c.store.listDeliveries('user_1', [broken])).toMatchObject([
      { status: 'unknown', code: 'ADAPTER_ERROR', nextAttemptAt: null },
    ])
  })

  it('drops a retry for a channel the user switched off', async () => {
    clock = new Date('2026-10-30T12:00:00.000Z')
    const c = center()
    c.useChannels([fakeChannel('max', [retryableDelivery()])])
    await c.notify(event)
    await c.store.updateSettings('user_1', { channelMax: false }, '')
    clock = new Date('2026-10-30T12:05:00.000Z')
    await c.retryDeliveries()
    const id = await idOf(c, 'risk:1')
    expect(await c.store.listDeliveries('user_1', [id])).toMatchObject([
      { status: 'failed', code: 'CHANNEL_OFF' },
    ])
  })

  it('drops a retry for a kind of notice the user switched off', async () => {
    clock = new Date('2026-10-30T12:00:00.000Z')
    const c = center()
    const max = fakeChannel('max', [retryableDelivery()])
    c.useChannels([max])
    await c.notify(event)
    await c.store.updateSettings('user_1', { signals: false }, '')
    clock = new Date('2026-10-30T12:05:00.000Z')
    await c.retryDeliveries()
    const id = await idOf(c, 'risk:1')
    expect(await c.store.listDeliveries('user_1', [id])).toMatchObject([
      { status: 'failed', code: 'KIND_OFF' },
    ])
    expect(max.sent).toHaveLength(1)
  })

  it('closes a pending retry once the destination or the access is gone', async () => {
    clock = new Date('2026-10-30T12:00:00.000Z')
    const c = center()
    c.useChannels([fakeChannel('max', [retryableDelivery(), null])])
    await c.notify(event)
    clock = new Date('2026-10-30T12:05:00.000Z')
    expect(await c.retryDeliveries()).toBe(1)
    const id = await idOf(c, 'risk:1')
    expect(await c.store.listDeliveries('user_1', [id])).toMatchObject([
      { status: 'failed', code: 'DESTINATION_GONE', attempts: 1, nextAttemptAt: null },
    ])

    const members = new Set(['user_1'])
    const max = fakeChannel('max', [retryableDelivery()])
    c.useChannels([max], async (userId) => members.has(userId))
    await c.notify({ ...event, dedupKey: 'risk:5' })
    members.delete('user_1')
    clock = new Date('2026-10-30T12:10:00.000Z')
    await c.retryDeliveries()
    const revoked = await idOf(c, 'risk:5')
    expect(await c.store.listDeliveries('user_1', [revoked])).toMatchObject([
      { status: 'failed', code: 'ACCESS_REVOKED' },
    ])
    // Only the first, failed attempt went out; nothing after the access was revoked.
    expect(max.sent).toHaveLength(1)
  })

  it('keeps settings and delivery status in PostgreSQL', async () => {
    clock = new Date('2026-10-30T12:00:00.000Z')
    const pg = await createPgliteDb()
    try {
      await pg.db.execute(
        sql`insert into workspaces (id, name, base_currency, timezone, locale) values ('ws_1', 'W', 'RUB', 'UTC', 'ru-RU')`,
      )
      await pg.db.execute(
        sql`insert into users (id, email, display_name, created_at) values ('user_1', 'u@aera.invalid', 'U', ${clock.toISOString()})`,
      )
      const store = new DrizzleNotificationStore(pg.db as never)
      expect(await store.getSettings('user_1')).toMatchObject({
        channelMax: true,
        channelEmail: false,
      })
      const c = center(store as never)
      c.useChannels([fakeChannel('max', [retryableDelivery('RATE_LIMITED')])])
      await c.notify(event)
      clock = new Date('2026-10-30T12:01:00.000Z')
      const lease = new Date(clock.getTime() + 60_000).toISOString()
      // Two overlapping sweeps: only the first gets the copy.
      const [first, second] = await Promise.all([
        store.claimDeliveries(clock.toISOString(), lease, 10),
        store.claimDeliveries(clock.toISOString(), lease, 10),
      ])
      expect([...first!, ...second!]).toMatchObject([
        {
          delivery: { channel: 'max', status: 'retrying', workspaceId: 'ws_1' },
          notification: { title: event.title },
        },
      ])
      expect(await store.claimDeliveries(clock.toISOString(), lease, 10)).toEqual([])
      // The lease runs out and the sweep sends it.
      clock = new Date(lease)
      await c.retryDeliveries()
      expect(await store.claimDeliveries(clock.toISOString(), lease, 10)).toEqual([])
      expect(
        await store.updateSettings('user_1', { channelEmail: true }, clock.toISOString()),
      ).toMatchObject({ channelEmail: true, channelMax: true })
    } finally {
      await pg.close()
    }
  })
})

describe('channel adapters', () => {
  const notice = { title: 'Сигнал', body: 'Текст', link: '/sales' }

  it('sends MAX copies as plain text to a linked, active chat only', async () => {
    const texts: Array<[string, string]> = []
    const account = {
      workspaceId: 'ws',
      chatId: '42',
      language: 'ru' as const,
      stoppedAt: null as string | null,
    }
    const max = maxNoticeChannel({
      accounts: { getAccountByUserId: async (id) => (id === 'linked' ? account : null) },
      sendText: async (chatId, text) => {
        texts.push([chatId, text])
        return acceptedDelivery('mid')
      },
      baseUrl: BASE,
    })
    expect(await max.send('nobody', 'ws', notice)).toBeNull()
    expect(await max.send('linked', 'ws', notice)).toEqual(acceptedDelivery('mid'))
    expect(texts).toEqual([
      ['42', 'Сигнал\n\nТекст\n\nОткрыть в AERA: https://aera-platform.ru/sales'],
    ])
    account.stoppedAt = '2026-10-30T00:00:00.000Z'
    expect(await max.send('linked', 'ws', notice)).toBeNull()
  })

  it('sends linked Telegram trial notices as HTML and rejects disabled or foreign workspace accounts', async () => {
    const sent: Array<{ chatId: string; text: string }> = []
    const account = {
      workspaceId: 'ws',
      telegramUserId: '123456',
      language: 'ru' as const,
      notificationsEnabled: true,
    }
    const adapter = telegramTrialNoticeChannel({
      accounts: { getAccountByUserId: async (id) => id === 'linked' ? account : undefined },
      send: async (input) => {
        sent.push(input)
        return { ok: true as const, messageId: 'msg-42' }
      },
      baseUrl: BASE,
    })
    expect(await adapter.send('unknown', 'ws', notice)).toBeNull()
    expect(await adapter.send('linked', 'foreign', notice)).toBeNull()
    account.notificationsEnabled = false
    expect(await adapter.send('linked', 'ws', notice)).toBeNull()
    account.notificationsEnabled = true
    expect(await adapter.send('linked', 'ws', notice)).toEqual(acceptedDelivery('msg-42'))
    expect(sent).toEqual([{ chatId: '123456', text: '<b>Сигнал</b>\\n\\nТекст\\n\\n<a href="https://aera-platform.ru/sales">Открыть в AERA</a>' }])
  })

  it('retains retryable/unknown/rejected results for a trial Telegram notice', async () => {
    const base = {
      accounts: { getAccountByUserId: async () => ({ workspaceId: 'ws', telegramUserId: '11', language: 'en' as const, notificationsEnabled: true }) },
      baseUrl: BASE,
    }
    for (const [status, expected] of [
      ['retryable', retryableDelivery('TELEGRAM_UNAVAILABLE')],
      ['rejected', rejectedDelivery('TELEGRAM_REJECTED')],
      ['unknown', unknownDelivery('TELEGRAM_UNCONFIRMED')],
    ] as const) {
      const adapter = telegramTrialNoticeChannel({ ...base, send: async () => ({ ok: false, kind: status }) })
      expect(await adapter.send('linked', 'ws', notice)).toEqual(expected)
    }
  })

  it('emails only a confirmed address and maps transport errors', async () => {
    const mails: unknown[] = []
    const send = emailSend(async (input) => {
      if (input.to === 'down@aera.invalid') throw new Error('sales email provider returned 503')
      if (input.to === 'bad')
        throw new MailAddressError('recipient', 'SMTP recipient mailbox is invalid')
      // Keywords in a transient reply must not make it final.
      if (input.to === 'busy@aera.invalid')
        throw new SmtpReplyError(450, 'RCPT TO', '450 4.2.1 mailbox busy, try again')
      if (input.to === 'gone@aera.invalid')
        throw new SmtpReplyError(550, 'RCPT TO', '550 5.1.1 no such user')
      if (input.to === 'spam@aera.invalid')
        throw new SmtpReplyError(554, 'message delivery', '554 5.7.1 message refused')
      if (input.to === 'text@aera.invalid') throw new Error('address lookup failed, try later')
      mails.push(input)
      return { acceptanceId: 'smtp-1' }
    }, 'AERA <info@aera-platform.ru>')
    const users = {
      getUser: async (id: string) =>
        ({
          confirmed: { email: 'owner@aera.invalid', emailVerifiedAt: '2026-01-01' },
          unconfirmed: { email: 'new@aera.invalid', emailVerifiedAt: null },
          disabled: { email: 'off@aera.invalid', emailVerifiedAt: '2026-01-01', disabledAt: 'x' },
        })[id],
    }
    const email = emailNoticeChannel({ users, send, baseUrl: BASE })
    expect(await email.send('unconfirmed', 'ws', notice)).toBeNull()
    expect(await email.send('disabled', 'ws', notice)).toBeNull()
    expect(await email.send('missing', 'ws', notice)).toBeNull()
    expect(await email.send('confirmed', 'ws', notice)).toEqual(acceptedDelivery('smtp-1'))
    expect(mails).toMatchObject([
      {
        workspaceId: 'ws',
        from: 'AERA <info@aera-platform.ru>',
        to: 'owner@aera.invalid',
        subject: 'Сигнал',
      },
    ])
    expect(
      await send({ workspaceId: 'ws', to: 'down@aera.invalid', subject: 's', text: 't' }),
    ).toEqual(retryableDelivery('PROVIDER_UNAVAILABLE'))
    expect(await send({ workspaceId: 'ws', to: 'bad', subject: 's', text: 't' })).toMatchObject({
      kind: 'rejected',
      code: 'INVALID_RECIPIENT',
    })
    const outcome = (to: string) => send({ workspaceId: 'ws', to, subject: 's', text: 't' })
    expect(await outcome('busy@aera.invalid')).toEqual(retryableDelivery('PROVIDER_UNAVAILABLE'))
    expect(await outcome('gone@aera.invalid')).toEqual(rejectedDelivery('INVALID_RECIPIENT'))
    expect(await outcome('spam@aera.invalid')).toEqual(rejectedDelivery('SMTP_REJECTED'))
    expect(await outcome('text@aera.invalid')).toEqual(retryableDelivery('PROVIDER_UNAVAILABLE'))
    // Sent but never acknowledged: it may have arrived, so it is not retried.
    const unconfirmed = emailSend(async () => {
      throw new SmtpUnconfirmedDeliveryError(new Error('SMTP reply timed out'))
    }, 'AERA <info@aera-platform.ru>')
    expect(
      await unconfirmed({ workspaceId: 'ws', to: 'a@aera.invalid', subject: 's', text: 't' }),
    ).toEqual(unknownDelivery('SMTP_UNCONFIRMED'))
  })
})
