import { createPgliteDb, DrizzleNotificationStore } from '@aera/db'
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
import { startNoticeChannelRuntime } from './notice-channel-runtime'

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
  channel: 'max' | 'email' | 'telegram',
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

function center(store: DrizzleNotificationStore) {
  return new NotificationCenter(
    store,
    KEY,
    () => clock,
    async () => 'sent',
  )
}

async function testHarness(adapters: NoticeChannelAdapter[]) {
  const pg = await createPgliteDb()
  await pg.db.execute(
    sql`insert into workspaces (id, name, base_currency, timezone, locale) values ('ws_1', 'W', 'RUB', 'UTC', 'ru-RU')`,
  )
  await pg.db.execute(
    sql`insert into users (id, email, display_name, created_at) values ('user_1', 'u@aera.invalid', 'U', ${clock.toISOString()})`,
  )
  const store = new DrizzleNotificationStore(pg.db as never)
  const c = center(store)
  const members = new Set(['user_1'])
  const runtime = startNoticeChannelRuntime({
    db: pg.db as never,
    store,
    tenants: {
      listMemberships: async (userId: string) =>
        members.has(userId) ? [{ workspaceId: 'ws_1', status: 'active' }] : [],
    } as never,
    adapters,
    now: () => clock,
    initialDelayMs: 60 * 60_000,
  })
  return {
    store,
    c,
    members,
    runtime,
    close: async () => {
      await runtime.stop()
      await pg.close()
    },
  }
}

describe('durable notice fan-out regression', () => {
  it('keeps MAX default, email opt-in, and Telegram trial-only without duplicate sends', async () => {
    clock = new Date('2026-11-04T12:00:00.000Z')
    const max = fakeChannel('max', [acceptedDelivery('mx-1')])
    const email = fakeChannel('email', [acceptedDelivery('em-1')])
    const telegram = fakeChannel('telegram', [acceptedDelivery('tg-1')])
    const h = await testHarness([max, email, telegram])
    try {
      await h.c.notify(event)
      await h.runtime.runOnce()
      expect(max.sent).toHaveLength(1)
      expect(email.sent).toHaveLength(0)
      expect(telegram.sent).toHaveLength(0)
      await h.store.updateSettings(
        'user_1',
        { channelEmail: true, channelMax: false },
        clock.toISOString(),
      )
      await h.c.notify({
        ...event,
        kind: 'trial',
        title: '7-дневный период истекает',
        dedupKey: 'trial:notice-1',
      })
      await h.runtime.runOnce()
      await h.runtime.runOnce()
      expect(max.sent).toHaveLength(1)
      expect(email.sent).toHaveLength(1)
      expect(telegram.sent).toHaveLength(1)
      const id = await idOf(h.c, 'trial:notice-1')
      const deliveries = await h.store.listDeliveries('user_1', [id])
      expect(
        deliveries.map((item) => [item.channel, item.status, item.providerMessageId]).sort(),
      ).toEqual([
        ['email', 'sent', 'em-1'],
        ['telegram', 'sent', 'tg-1'],
      ])
      expect(await h.store.listDeliveries('unauthorized', [id])).toEqual([])
    } finally {
      await h.close()
    }
  })

  it('drains more than 250 notifications with identical timestamps without starving trial notices', async () => {
    clock = new Date('2026-11-04T12:00:00.000Z')
    const max = fakeChannel('max', [])
    const telegram = fakeChannel('telegram', [])
    const h = await testHarness([max, telegram])
    try {
      // Fixed-time events deliberately share the same created_at. A timestamp-only
      // cursor could miss the final item; the id tie-breaker prevents this.
      for (let index = 0; index < 250; index++) {
        await h.c.notify({ ...event, dedupKey: `bulk:${index}` })
      }
      await h.c.notify({ ...event, kind: 'trial', dedupKey: 'trial:backlog-last' })
      await h.runtime.runOnce()
      expect(max.sent).toHaveLength(250)
      await h.runtime.runOnce()
      expect(max.sent).toHaveLength(251)
      expect(telegram.sent).toHaveLength(1)
      const lastId = await idOf(h.c, 'trial:backlog-last')
      expect(await h.store.listDeliveries('user_1', [lastId])).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ channel: 'max', status: 'sent' }),
          expect.objectContaining({ channel: 'telegram', status: 'sent' }),
        ]),
      )
    } finally {
      await h.close()
    }
  })

  it('retries transient Telegram failure but never blindly resends an unknown outcome', async () => {
    clock = new Date('2026-11-04T12:00:00.000Z')
    const telegram = fakeChannel('telegram', [
      retryableDelivery('RATE_LIMITED'),
      acceptedDelivery('tg-retry'),
      unknownDelivery('AMBIGUOUS'),
    ])
    const h = await testHarness([telegram])
    try {
      const trial = { ...event, kind: 'trial' as const, dedupKey: 'trial:retry' }
      await h.c.notify(trial)
      await h.runtime.runOnce()
      const first = await idOf(h.c, 'trial:retry')
      expect(await h.store.listDeliveries('user_1', [first])).toMatchObject([
        { status: 'retrying', attempts: 1 },
      ])
      clock = new Date('2026-11-04T12:01:00.000Z')
      await h.runtime.runOnce()
      expect(await h.store.listDeliveries('user_1', [first])).toMatchObject([
        { status: 'sent', attempts: 2 },
      ])
      await h.c.notify({ ...trial, dedupKey: 'trial:unknown' })
      await h.runtime.runOnce()
      const second = await idOf(h.c, 'trial:unknown')
      expect(await h.store.listDeliveries('user_1', [second])).toMatchObject([
        { status: 'unknown', nextAttemptAt: null },
      ])
      clock = new Date('2026-11-04T12:30:00.000Z')
      await h.runtime.runOnce()
      expect(telegram.sent).toHaveLength(3)
    } finally {
      await h.close()
    }
  })

  it('revokes pending retries on trial notice opt-out or workspace removal', async () => {
    clock = new Date('2026-11-04T12:00:00.000Z')
    const telegram = fakeChannel('telegram', [retryableDelivery(), retryableDelivery()])
    const h = await testHarness([telegram])
    try {
      await h.c.notify({ ...event, kind: 'trial', dedupKey: 'trial:disabled' })
      await h.runtime.runOnce()
      await h.store.updateSettings('user_1', { trial: false }, clock.toISOString())
      clock = new Date('2026-11-04T12:01:00.000Z')
      await h.runtime.runOnce()
      expect(
        await h.store.listDeliveries('user_1', [await idOf(h.c, 'trial:disabled')]),
      ).toMatchObject([{ status: 'failed' }])
      await h.store.updateSettings('user_1', { trial: true }, clock.toISOString())
      await h.c.notify({ ...event, kind: 'trial', dedupKey: 'trial:revoked' })
      await h.runtime.runOnce()
      h.members.delete('user_1')
      clock = new Date('2026-11-04T12:02:00.000Z')
      await h.runtime.runOnce()
      expect(
        await h.store.listDeliveries('user_1', [await idOf(h.c, 'trial:revoked')]),
      ).toMatchObject([{ status: 'failed' }])
      expect(telegram.sent).toHaveLength(2)
    } finally {
      await h.close()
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
      accounts: { getAccountByUserId: async (id) => (id === 'linked' ? account : undefined) },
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
    expect(sent).toEqual([
      {
        chatId: '123456',
        text: '<b>Сигнал</b>\n\nТекст\n\n<a href="https://aera-platform.ru/sales">Открыть в AERA</a>',
      },
    ])
  })

  it('retains retryable/unknown/rejected results for a trial Telegram notice', async () => {
    const base = {
      accounts: {
        getAccountByUserId: async () => ({
          workspaceId: 'ws',
          telegramUserId: '11',
          language: 'en' as const,
          notificationsEnabled: true,
        }),
      },
      baseUrl: BASE,
    }
    for (const [status, expected] of [
      ['retryable', retryableDelivery('TELEGRAM_UNAVAILABLE')],
      ['rejected', rejectedDelivery('TELEGRAM_REJECTED')],
      ['unknown', unknownDelivery('TELEGRAM_UNCONFIRMED')],
    ] as const) {
      const adapter = telegramTrialNoticeChannel({
        ...base,
        send: async () => ({ ok: false, kind: status }),
      })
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
