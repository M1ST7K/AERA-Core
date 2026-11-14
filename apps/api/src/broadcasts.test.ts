import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import { TelegramInboxAdapter, type InboxAdapter, type InboxWebhookTarget } from './inbox-providers'
import type { MailServer, MailTransport } from './mail-transport'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

const W = `/v1/workspaces/${DEMO_WORKSPACE_ID}`
const TOKEN = '123456789:AAEexampleexampleexampleexample1234'

class FakeMail implements MailTransport {
  sent: Array<{ to: string; data: string }> = []
  async verify() {}
  async fetch() {
    return { messages: [], cursors: {} }
  }
  async send(_server: MailServer, raw: { to: string; data: string }) {
    this.sent.push(raw)
  }
  async appendSent() {}
}

class FakeTelegram implements InboxAdapter {
  webhook: InboxWebhookTarget | null = null
  sent: Array<{ chat: string; text: string }> = []
  private readonly real = new TelegramInboxAdapter(async () => new Response('{}'))
  async verify() {
    return { externalId: '42', name: '@shop_bot' }
  }
  async connectWebhook(_token: string, target: InboxWebhookTarget) {
    this.webhook = target
  }
  async disconnectWebhook() {}
  parse(body: unknown, now: string) {
    return this.real.parse(body, now)
  }
  async send(_token: string, to: { externalChatId: string }, text: string) {
    this.sent.push({ chat: to.externalChatId, text })
    return { state: 'sent' as const, externalMessageId: `out-${this.sent.length}` }
  }
}

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let owner: string
let mail: FakeMail
let telegram: FakeTelegram
// Friday 13 Nov 2026, 12:00 UTC = 15:00 Moscow, inside the 09:00–21:00 window.
let clock = new Date('2026-11-13T12:00:00.000Z')

async function call(method: string, path: string, body?: unknown, token: string | null = owner) {
  const response = await ctx.app.request(path.startsWith('/v1') ? path : `${W}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, body: (text ? JSON.parse(text) : null) as Json }
}

const decoded = (raw: string) =>
  raw
    .split(/\r\n--[^\r\n]+/)
    .map((part) => {
      const [head, ...rest] = part.split('\r\n\r\n')
      const body = rest.join('\r\n\r\n')
      return /base64/i.test(head ?? '')
        ? Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8')
        : body
    })
    .join('\n')

async function relogin() {
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  owner = ((await session.json()) as AuthSessionDto).accessToken
}

beforeEach(async () => {
  clock = new Date('2026-11-13T12:00:00.000Z')
  mail = new FakeMail()
  telegram = new FakeTelegram()
  ctx = await bootstrapDemoApi({
    now: () => clock,
    mailTransport: mail,
    mailPublicBaseUrl: 'https://api.aera.test',
    inbox: { publicBaseUrl: 'https://api.aera.test', adapters: { telegram_bot: telegram } },
  })
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  owner = ((await session.json()) as AuthSessionDto).accessToken
})

describe('broadcasts', () => {
  it('emails a segment once, inside the window, with a working unsubscribe link', async () => {
    await call('POST', '/mail/accounts', { address: 'sales@yandex.ru', password: 'app-password' })
    const olga = (
      await call('POST', '/crm/contacts', { firstName: 'Ольга', email: 'olga@client.ru' })
    ).body.record as Json
    const ivan = (await call('POST', '/crm/contacts', { firstName: 'Иван', email: 'ivan@client.ru' })).body.record as Json
    await call('POST', '/crm/contacts', { firstName: 'Без почты', phone: '+79990001122' })
    const stopped = (
      await call('POST', '/crm/contacts', { firstName: 'Пётр', email: 'p@client.ru' })
    ).body.record as Json
    expect((await call('PUT', `/broadcast-optout/${stopped.id}`)).status).toBe(200)

    const unconsented = await call('POST', '/broadcasts/preview', { channel: 'email', segment: {} })
    expect(unconsented.body.preview).toMatchObject({ reachable: 0, noConsent: 2, optedOut: 1 })
    expect((await call('PUT', `/broadcasts/consents/${olga.id}`, {
      channel: 'email', evidenceRef: 'bad', grantedAt: clock.toISOString(),
    })).status).toBe(400)
    for (const id of [olga.id, ivan.id]) {
      expect((await call('PUT', `/broadcasts/consents/${id}`, {
        channel: 'email', evidenceRef: 'crm-form-consent-2026', grantedAt: clock.toISOString(),
      })).status).toBe(200)
    }
    const options = await call('GET', '/broadcasts/options')
    expect(options.body.pipelines.length).toBeGreaterThan(0)
    const preview = await call('POST', '/broadcasts/preview', { channel: 'email', segment: {} })
    expect(preview.body.preview).toMatchObject({ reachable: 2, noAddress: 1, optedOut: 1 })

    expect(
      (await call('POST', '/broadcasts', { name: 'Акция', channel: 'email', body: 'x' })).status,
    ).toBe(400)
    const created = await call('POST', '/broadcasts', {
      name: 'Ноябрьская акция',
      channel: 'email',
      subject: '{{first_name|Клиент}}, скидка 10%',
      body: 'Здравствуйте, {{first_name}}! До конца месяца скидка 10%.',
      segment: {},
    })
    expect(created.status).toBe(201)
    const id = created.body.broadcast.id as string
    const started = await call('POST', `/broadcasts/${id}/start`)
    expect(started.status).toBe(200)
    expect(started.body.broadcast.stats).toMatchObject({ total: 2, pending: 2, sent: 0 })

    // 23:30 Moscow: nothing goes out at night.
    clock = new Date('2026-11-13T20:30:00.000Z')
    expect(await ctx.runBroadcasts(DEMO_WORKSPACE_ID)).toBe(0)
    clock = new Date('2026-11-14T07:00:00.000Z')
    await relogin()
    expect(await ctx.runBroadcasts(DEMO_WORKSPACE_ID)).toBe(2)
    expect(await ctx.runBroadcasts(DEMO_WORKSPACE_ID)).toBe(0)
    expect(mail.sent.map((item) => item.to).sort()).toEqual(['ivan@client.ru', 'olga@client.ru'])
    const letter = decoded(mail.sent.find((item) => item.to === 'olga@client.ru')!.data)
    expect(letter).toContain('Здравствуйте, Ольга!')
    const link = /https:\/\/aera-platform\.ru\/u\/([^/\s]+)\/([A-Za-z0-9_-]+)/.exec(letter)
    expect(link?.[1]).toBe(DEMO_WORKSPACE_ID)

    const detail = await call('GET', `/broadcasts/${id}`)
    expect(detail.body.broadcast.status).toBe('done')
    expect(detail.body.broadcast.stats).toMatchObject({ sent: 2, failed: 0, opened: 0 })

    const pub = `/v1/public/unsubscribe/${DEMO_WORKSPACE_ID}/${link?.[2]}`
    expect((await call('GET', pub, undefined, null)).body.unsubscribed).toBe(false)
    expect((await call('POST', pub, {}, null)).body.unsubscribed).toBe(true)
    expect(
      (
        await call(
          'GET',
          `/v1/public/unsubscribe/${DEMO_WORKSPACE_ID}/${'x'.repeat(30)}`,
          undefined,
          null,
        )
      ).status,
    ).toBe(404)
    const after = await call('POST', '/broadcasts/preview', { channel: 'email', segment: {} })
    expect(after.body.preview).toMatchObject({ reachable: 1, optedOut: 2 })
    expect(olga.id).toBeTruthy()
  })

  it('writes into existing Telegram chats only and honours «СТОП»', async () => {
    const channel = (
      await call('POST', '/inbox/channels', { provider: 'telegram_bot', token: TOKEN })
    ).body.channel as Json
    const deliver = (id: number, text: string) =>
      ctx.app.request(`/v1/inbox/hooks/telegram_bot/${channel.id}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-telegram-bot-api-secret-token': telegram.webhook?.secret ?? '',
        },
        body: JSON.stringify({
          update_id: id,
          message: {
            message_id: id,
            date: Math.floor(clock.getTime() / 1000) + id,
            chat: { id: 5551, type: 'private' },
            from: { id: 5551, is_bot: false, first_name: 'Анна', username: 'anna' },
            text,
          },
        }),
      })
    expect((await deliver(1, 'Здравствуйте')).status).toBe(200)
    const noChat = (await call('POST', '/crm/contacts', { firstName: 'Без чата', email: 'x@client.ru' })).body.record as Json
    const all = (await call('GET', '/crm/contacts')).body.items as Json[]
    const chatContact = all.find((item) => item.id !== noChat.id)
    expect(chatContact?.id).toBeTruthy()
    expect((await call('PUT', `/broadcasts/consents/${chatContact!.id}`, {
      channel: 'telegram', evidenceRef: 'telegram-inbound-optin-2026', grantedAt: clock.toISOString(),
    })).status).toBe(200)

    const preview = await call('POST', '/broadcasts/preview', { channel: 'telegram', segment: {} })
    expect(preview.body.preview).toMatchObject({ reachable: 1, noAddress: 1 })
    const id = (
      await call('POST', '/broadcasts', {
        name: 'Новинки',
        channel: 'telegram',
        body: '{{first_name}}, у нас новая коллекция.',
      })
    ).body.broadcast.id as string
    expect((await call('POST', `/broadcasts/${id}/start`)).status).toBe(200)
    expect(await ctx.runBroadcasts(DEMO_WORKSPACE_ID)).toBe(1)
    const sent = telegram.sent.at(-1)!
    expect(sent.chat).toBe('5551')
    expect(sent.text).toContain('Анна, у нас новая коллекция.')
    expect(sent.text).toContain('СТОП')

    clock = new Date('2026-11-13T12:20:00.000Z')
    expect((await deliver(2, 'Стоп')).status).toBe(200)
    await ctx.runBroadcasts(DEMO_WORKSPACE_ID)
    await relogin()
    const detail = await call('GET', `/broadcasts/${id}`)
    expect(detail.body.broadcast.stats).toMatchObject({ sent: 1, replied: 1, opened: null })
    const again = await call('POST', '/broadcasts/preview', { channel: 'telegram', segment: {} })
    expect(again.body.preview).toMatchObject({ reachable: 0, optedOut: 1 })
  })
})
