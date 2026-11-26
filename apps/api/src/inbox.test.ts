import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import {
  MaxInboxAdapter,
  TelegramInboxAdapter,
  WazzupInboxAdapter,
  type InboxAdapter,
  type InboxSendResult,
  type InboxWebhookTarget,
} from './inbox-providers'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

const W = `/v1/workspaces/${DEMO_WORKSPACE_ID}`
const TOKEN = '123456789:AAEexampleexampleexampleexample1234'

class FakeAdapter implements InboxAdapter {
  webhook: InboxWebhookTarget | null = null
  sent: Array<{ chat: string; text: string }> = []
  nextSend: InboxSendResult = { state: 'sent', externalMessageId: 'out-1' }
  private readonly real = new TelegramInboxAdapter(async () => new Response('{}'))
  async verify(token: string) {
    if (token !== TOKEN) throw new Error('rejected')
    return { externalId: '42', name: '@shop_bot' }
  }
  async connectWebhook(_token: string, target: InboxWebhookTarget) {
    this.webhook = target
  }
  async disconnectWebhook() {
    this.webhook = null
  }
  parse(body: unknown, now: string) {
    return this.real.parse(body, now)
  }
  async send(_token: string, to: { externalChatId: string }, text: string) {
    this.sent.push({ chat: to.externalChatId, text })
    return this.nextSend
  }
}

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let owner: string
let fake: FakeAdapter

async function call(method: string, path: string, body?: unknown, token = owner) {
  const response = await ctx.app.request(`${W}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, body: (text ? JSON.parse(text) : null) as Json }
}

const telegramUpdate = (id: number, text: string, extra: Json = {}) => ({
  update_id: id,
  message: {
    message_id: id,
    date: 1_794_300_000 + id,
    chat: { id: 5551, type: 'private' },
    from: { id: 5551, is_bot: false, first_name: 'Анна', last_name: 'Петрова', username: 'anna' },
    text,
    ...extra,
  },
})

async function connect() {
  const created = await call('POST', '/inbox/channels', { provider: 'telegram_bot', token: TOKEN })
  expect(created.status).toBe(201)
  return created.body.channel as Json
}

async function deliver(channelId: string, update: unknown, secret = fake.webhook?.secret ?? '') {
  return ctx.app.request(`/v1/inbox/hooks/telegram_bot/${channelId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
    body: JSON.stringify(update),
  })
}

beforeEach(async () => {
  fake = new FakeAdapter()
  ctx = await bootstrapDemoApi({
    now: () => new Date('2026-11-11T12:00:00.000Z'),
    inbox: { publicBaseUrl: 'https://api.example.test', adapters: { telegram_bot: fake } },
  })
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  owner = ((await session.json()) as AuthSessionDto).accessToken
})

describe('shared inbox', () => {
  it('delivers a retried send with the same idempotency key exactly once', async () => {
    const channel = await connect()
    expect((await deliver(channel.id, telegramUpdate(1, 'Где заказ?'))).status).toBe(200)
    const conversation = (await call('GET', '/inbox/conversations')).body.conversations[0]
    const path = `/inbox/conversations/${conversation.id}/messages`
    const keyed = { 'idempotency-key': 'ask_retry-0001' }
    const send = (text: string, headers: Record<string, string> = keyed) =>
      ctx.app.request(`${W}${path}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${owner}`,
          'content-type': 'application/json',
          ...headers,
        },
        body: JSON.stringify({ text }),
      })
    const first = await send('Заказ отправлен.')
    expect(first.status).toBe(201)
    const firstBody = (await first.json()) as Json
    // A retry after a lost response, and two racing duplicates: one delivery in total.
    const retry = await send('Заказ отправлен.')
    const racing = await Promise.all([send('Заказ отправлен.'), send('Заказ отправлен.')])
    expect([retry.status, ...racing.map((item) => item.status)]).toEqual([201, 201, 201])
    expect(((await retry.json()) as Json).message.id).toBe(firstBody.message.id)
    expect(fake.sent).toEqual([{ chat: '5551', text: 'Заказ отправлен.' }])
    // The same key with another text is refused, not sent.
    expect((await send('Другой текст')).status).toBe(422)
    // A new key is a new send; no key keeps the old behaviour.
    expect((await send('Ещё раз', { 'idempotency-key': 'ask_retry-0002' })).status).toBe(201)
    expect((await send('Без ключа', {})).status).toBe(201)
    expect(fake.sent).toHaveLength(3)
  })

  it('connects a bot with a sealed token and a secret-protected webhook', async () => {
    const rejected = await call('POST', '/inbox/channels', {
      provider: 'telegram_bot',
      token: 'bad',
    })
    expect(rejected.status).toBe(400)
    const channel = await connect()
    expect(channel.name).toBe('@shop_bot')
    expect(JSON.stringify(channel)).not.toContain(TOKEN)
    expect(fake.webhook?.url).toBe(
      `https://api.example.test/v1/inbox/hooks/telegram_bot/${channel.id}`,
    )
    expect(fake.webhook?.secret.length).toBeGreaterThan(30)
    const again = await call('POST', '/inbox/channels', { provider: 'telegram_bot', token: TOKEN })
    expect(again.status).toBe(409)
    const list = await call('GET', '/inbox/channels')
    expect(list.body.channels).toHaveLength(1)
    expect(JSON.stringify(list.body)).not.toContain(TOKEN)
  })

  it('stores an inbound chat once, creates a CRM contact and deal, and answers from the cabinet', async () => {
    const channel = await connect()
    expect((await deliver(channel.id, telegramUpdate(1, 'Сколько стоит?'), 'wrong')).status).toBe(
      404,
    )
    expect((await deliver(channel.id, telegramUpdate(1, 'Сколько стоит?'))).status).toBe(200)
    expect((await deliver(channel.id, telegramUpdate(1, 'Сколько стоит?'))).status).toBe(200)
    expect((await deliver(channel.id, telegramUpdate(2, 'Есть доставка?'))).status).toBe(200)

    const list = await call('GET', '/inbox/conversations')
    expect(list.status).toBe(200)
    expect(list.body.unread).toBe(2)
    expect(list.body.overview).toMatchObject({
      total: 1,
      new: 1,
      needsReply: 1,
      problems: 0,
    })
    expect(list.body.attentionSlaMinutes).toBe(120)
    expect((list.body.conversations as Json[])[0]?.attention).toMatchObject({
      new: true,
      needsReply: true,
      problem: null,
    })
    expect(
      (await call('GET', '/inbox/conversations?attention=new')).body.conversations,
    ).toHaveLength(1)
    expect(
      (await call('GET', '/inbox/conversations?attention=reply')).body.conversations,
    ).toHaveLength(1)
    expect((await call('GET', '/inbox/conversations?attention=unknown')).status).toBe(400)
    expect(
      (await call('GET', '/inbox/conversations?q=' + encodeURIComponent('Анна'))).body
        .conversations,
    ).toHaveLength(1)
    expect(
      (await call('GET', '/inbox/conversations?q=impossible')).body.conversations,
    ).toHaveLength(0)
    expect((await call('GET', '/inbox/conversations?q=' + 'x'.repeat(101))).status).toBe(400)
    const conversation = (list.body.conversations as Json[])[0]!
    expect(conversation.title).toBe('Анна Петрова')
    expect(conversation.lastMessagePreview).toBe('Есть доставка?')
    expect(conversation.provider).toBe('telegram_bot')
    expect(conversation.contactId).toMatch(/\S/)
    expect(conversation.dealId).toMatch(/\S/)

    const contact = await call('GET', `/crm/contacts/${conversation.contactId}`)
    expect(contact.body.record.firstName).toBe('Анна')
    const deal = await call('GET', `/crm/deals/${conversation.dealId}`)
    expect(deal.body.record.name).toContain('Анна')
    expect((deal.body.associations as Json[]).map((a) => a.objectId)).toContain(
      conversation.contactId,
    )

    const byDeal = await call('GET', `/inbox/conversations?dealId=${conversation.dealId}`)
    expect(byDeal.body.conversations).toHaveLength(1)

    const reply = await call('POST', `/inbox/conversations/${conversation.id}/messages`, {
      text: 'Добрый день! 2 500 ₽',
    })
    expect(reply.status).toBe(201)
    expect(reply.body.message.status).toBe('sent')
    expect(fake.sent).toEqual([{ chat: '5551', text: 'Добрый день! 2 500 ₽' }])

    const thread = await call('GET', `/inbox/conversations/${conversation.id}`)
    expect((thread.body.messages as Json[]).map((m) => [m.direction, m.body])).toEqual([
      ['in', 'Сколько стоит?'],
      ['in', 'Есть доставка?'],
      ['out', 'Добрый день! 2 500 ₽'],
    ])
    expect(thread.body.conversation.unreadCount).toBe(0)
    expect(thread.body.conversation.assigneeUserId).toMatch(/\S/)

    // A failed provider send is an actionable problem, not an invented negative deal status.
    fake.nextSend = { state: 'failed', error: 'HTTP_400' }
    const rejected = await call('POST', `/inbox/conversations/${conversation.id}/messages`, {
      text: 'Не удалось отправить',
    })
    expect(rejected.body.message.status).toBe('failed')
    const incident = await call('GET', '/inbox/conversations?attention=problems')
    expect(incident.body.overview.problems).toBe(1)
    expect(incident.body.conversations[0]?.attention.problem).toBe('outbound_failed')
    fake.nextSend = { state: 'sent', externalMessageId: 'out-3' }
    const recovered = await call('POST', `/inbox/conversations/${conversation.id}/messages`, {
      text: 'Повторно отправлено',
    })
    expect(recovered.body.message.status).toBe('sent')
    expect((await call('GET', '/inbox/conversations')).body.overview.problems).toBe(0)

    // A second chat from the same person later reuses the open deal instead of opening another.
    await deliver(channel.id, telegramUpdate(3, 'Ещё вопрос'))
    const deals = await call('GET', '/crm/deals')
    expect(
      (deals.body.items as Json[]).filter((d) => String(d.name).startsWith('Обращение')),
    ).toHaveLength(1)
  })

  it('site chat: a visitor writes from the client site, the manager answers, the visitor reads it', async () => {
    const created = await call('POST', '/inbox/channels', { provider: 'site_chat' })
    expect(created.status).toBe(201)
    const channel = created.body.channel as Json
    expect(channel.widgetUrl).toBe(
      `https://api.example.test/v1/public/chat/${channel.id}/widget.js`,
    )
    const script = await ctx.app.request(`/v1/public/chat/${channel.id}/widget.js`)
    expect(script.headers.get('content-type')).toContain('javascript')
    const js = await script.text()
    expect(js).toContain(`https://api.example.test/v1/public/chat/${channel.id}`)
    expect(() => new Function(js)).not.toThrow()

    const visitor = 'v_abcdefghijklmnopqrstuv'
    const post = (body: Json) =>
      ctx.app.request(`/v1/public/chat/${channel.id}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://shop.example' },
        body: JSON.stringify(body),
      })
    const first = await post({
      visitor,
      text: 'Есть ли доставка в Тверь?',
      name: 'Иван Соколов',
      phone: '+7 999 111-22-33',
      page: 'https://shop.example/catalog/oslo',
    })
    expect(first.status).toBe(201)
    expect(first.headers.get('access-control-allow-origin')).toBe('*')
    expect((await post({ visitor: 'short', text: 'x' })).status).toBe(400)
    expect((await post({ visitor, text: '' })).status).toBe(400)

    const list = await call('GET', '/inbox/conversations')
    const conversation = (list.body.conversations as Json[])[0]!
    expect(conversation).toMatchObject({
      provider: 'site_chat',
      title: 'Иван Соколов',
      transport: 'site',
    })
    expect(conversation.contactId).toMatch(/\S/)
    const thread = await call('GET', `/inbox/conversations/${conversation.id}`)
    expect(thread.body.messages[0].attachments).toEqual([
      { kind: 'page', name: 'shop.example/catalog/oslo', url: 'https://shop.example/catalog/oslo' },
    ])

    const reply = await call('POST', `/inbox/conversations/${conversation.id}/messages`, {
      text: 'Да, доставим за 2 дня.',
    })
    expect(reply.body.message.status).toBe('sent')
    const read = await ctx.app.request(`/v1/public/chat/${channel.id}/messages?visitor=${visitor}`)
    const seen = (await read.json()) as Json
    // The test clock stands still, so both messages share one time; order is checked by the store.
    expect(seen.messages.map((m: Json) => [m.direction, m.body])).toEqual(
      expect.arrayContaining([
        ['in', 'Есть ли доставка в Тверь?'],
        ['out', 'Да, доставим за 2 дня.'],
      ]),
    )
    expect(seen.messages).toHaveLength(2)
    expect(JSON.stringify(seen)).not.toContain('authorUserId')
    // Another visitor sees nothing of this chat.
    const other = await ctx.app.request(
      `/v1/public/chat/${channel.id}/messages?visitor=v_zzzzzzzzzzzzzzzzzzzzzz`,
    )
    expect(((await other.json()) as Json).messages).toEqual([])
    // A bot channel id is not a site chat.
    const bot = await connect()
    expect(
      (await ctx.app.request(`/v1/public/chat/${bot.id}/messages?visitor=${visitor}`)).status,
    ).toBe(404)
    // Flooding from one visitor is cut off.
    let last = 0
    for (let i = 0; i < 21; i += 1) last = (await post({ visitor, text: `спам ${i}` })).status
    expect(last).toBe(429)
  })

  it('keeps a failed send visible and does not mark it as delivered', async () => {
    const channel = await connect()
    await deliver(channel.id, telegramUpdate(1, 'Привет'))
    const conversation = (
      (await call('GET', '/inbox/conversations')).body.conversations as Json[]
    )[0]!
    fake.nextSend = { state: 'failed', error: 'BLOCKED_BY_USER' }
    const reply = await call('POST', `/inbox/conversations/${conversation.id}/messages`, {
      text: 'Ответ',
    })
    expect(reply.status).toBe(201)
    expect(reply.body.message.status).toBe('failed')
    expect(reply.body.message.error).toBe('BLOCKED_BY_USER')
    const after = await call('GET', `/inbox/conversations/${conversation.id}`)
    expect(after.body.conversation.lastDirection).toBe('in')
  })

  it('does not declare an unknown network send a reply or clear the unread customer SLA', async () => {
    const channel = await connect()
    await deliver(channel.id, telegramUpdate(1, 'Клиент ожидает ответа'))
    const before = (await call('GET', '/inbox/conversations')).body.conversations[0] as Json
    expect(before.lastDirection).toBe('in')
    expect(before.unreadCount).toBe(1)
    fake.nextSend = { state: 'unknown', error: 'NETWORK_OUTCOME_UNKNOWN' }
    const result = await call('POST', `/inbox/conversations/${before.id}/messages`, {
      text: 'Ответ с неподтверждённой доставкой',
    })
    expect(result.status).toBe(201)
    expect(result.body.message.status).toBe('unknown')
    const after = (await call('GET', '/inbox/conversations')).body.conversations[0] as Json
    expect(after.lastDirection).toBe('in')
    expect(after.unreadCount).toBe(1)
    expect(after.attention.needsReply).toBe(true)
  })

  it('validates assignment, closing and removal; removed channels stop receiving', async () => {
    const channel = await connect()
    await deliver(channel.id, telegramUpdate(1, 'Привет'))
    const conversation = (
      (await call('GET', '/inbox/conversations')).body.conversations as Json[]
    )[0]!
    expect(
      (await call('PATCH', `/inbox/conversations/${conversation.id}`, { assigneeUserId: 'nobody' }))
        .status,
    ).toBe(400)
    const closed = await call('PATCH', `/inbox/conversations/${conversation.id}`, {
      status: 'closed',
    })
    expect(closed.body.conversation.status).toBe('closed')
    expect((await call('GET', '/inbox/conversations?status=open')).body.conversations).toHaveLength(
      0,
    )
    await deliver(channel.id, telegramUpdate(2, 'Ещё'))
    expect((await call('GET', '/inbox/conversations?status=open')).body.conversations).toHaveLength(
      1,
    )

    const secret = fake.webhook!.secret
    expect((await call('DELETE', `/inbox/channels/${channel.id}`)).status).toBe(200)
    expect((await deliver(channel.id, telegramUpdate(3, 'После удаления'), secret)).status).toBe(
      404,
    )
    expect((await call('GET', '/inbox/conversations')).body.conversations).toHaveLength(0)
  })

  it('aliases and hides a customer chat without deleting provider history, then restores it', async () => {
    const channel = await connect()
    await deliver(channel.id, telegramUpdate(1, 'Hello'))
    const [item] = (await call('GET', '/inbox/conversations')).body.conversations as Json[]
    expect(item).toBeTruthy()
    const renamed = await call('PATCH', `/inbox/conversations/${item.id}`, { displayName: 'Мария' })
    expect(renamed.status).toBe(200)
    expect(renamed.body.conversation.title).toBe('Мария')
    expect((await call('GET', '/inbox/conversations')).body.conversations[0].title).toBe('Мария')
    const rejected = await call('PATCH', `/inbox/conversations/${item.id}`, { displayName: '   ' })
    expect(rejected.status).toBe(400)
    const removed = await call('DELETE', `/inbox/conversations/${item.id}`)
    expect(removed.status).toBe(200)
    expect((await call('GET', '/inbox/conversations')).body.conversations).toHaveLength(0)
    expect(
      (await call('GET', '/inbox/conversations?visibility=hidden')).body.conversations[0].title,
    ).toBe('Мария')
    const thread = await call('GET', `/inbox/conversations/${item.id}`)
    expect(thread.body.messages).toHaveLength(1)
    expect(thread.body.conversation.title).toBe('Мария')
    const restored = await call('PATCH', `/inbox/conversations/${item.id}`, { hidden: false })
    expect(restored.status).toBe(200)
    expect((await call('GET', '/inbox/conversations')).body.conversations).toHaveLength(1)
  })

  it('needs a public address to connect', async () => {
    ctx = await bootstrapDemoApi({ inbox: { adapters: { telegram_bot: fake } } })
    const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
    owner = ((await session.json()) as AuthSessionDto).accessToken
    expect((await call('GET', '/inbox/channels')).body.connectable).toBe(false)
    const created = await call('POST', '/inbox/channels', {
      provider: 'telegram_bot',
      token: TOKEN,
    })
    expect(created.status).toBe(503)
  })
})

describe('inbox provider payloads', () => {
  const now = '2026-11-11T12:00:00.000Z'

  it('telegram: private text and captions only, never bots or groups', () => {
    const tg = new TelegramInboxAdapter(async () => new Response('{}'))
    expect(tg.parse(telegramUpdate(7, 'Привет'), now)[0]).toMatchObject({
      externalChatId: '5551',
      externalMessageId: '7',
      text: 'Привет',
      fromName: 'Анна Петрова',
      username: 'anna',
    })
    const group = telegramUpdate(8, 'x')
    group.message.chat.type = 'group'
    expect(tg.parse(group, now)).toEqual([])
    const photo = telegramUpdate(9, '')
    delete (photo.message as Json).text
    Object.assign(photo.message, { photo: [{}], caption: 'Вот фото' })
    expect(tg.parse(photo, now)[0]).toMatchObject({
      text: 'Вот фото',
      attachments: [{ kind: 'image' }],
    })
  })

  it('max: dialog messages with mid', () => {
    const max = new MaxInboxAdapter(async () => new Response('{}'))
    const items = max.parse(
      {
        update_type: 'message_created',
        timestamp: 1_794_300_000_000,
        message: {
          sender: { user_id: 77, name: 'Иван', is_bot: false },
          recipient: { chat_id: 900, chat_type: 'dialog' },
          body: { mid: 'mid.abc', text: 'Здравствуйте' },
        },
      },
      now,
    )
    expect(items[0]).toMatchObject({
      externalChatId: '900',
      externalMessageId: 'mid.abc',
      fromName: 'Иван',
    })
  })

  it('wazzup: whatsapp messages carry the phone, echoes are outgoing', () => {
    const wz = new WazzupInboxAdapter(async () => new Response('{}'))
    const items = wz.parse(
      {
        messages: [
          {
            messageId: 'm-1',
            channelId: 'ch-1',
            chatType: 'whatsapp',
            chatId: '79990001122',
            dateTime: '2026-11-11T09:00:00.000Z',
            type: 'text',
            text: 'Добрый день',
            isEcho: false,
            contact: { name: 'Ольга' },
          },
          {
            messageId: 'm-2',
            channelId: 'ch-1',
            chatType: 'whatsapp',
            chatId: '79990001122',
            dateTime: '2026-11-11T09:01:00.000Z',
            type: 'text',
            text: 'Ответ с телефона',
            isEcho: true,
          },
          { messageId: 'm-3', chatType: 'fax', chatId: '1', channelId: 'x', text: 'no' },
        ],
      },
      now,
    )
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      phone: '+79990001122',
      fromName: 'Ольга',
      echo: false,
      transport: 'whatsapp',
    })
    expect(items[1]?.echo).toBe(true)
  })

  it('reports an unknown outcome instead of failure when the network drops', async () => {
    const wz = new WazzupInboxAdapter(async () => {
      throw new Error('reset')
    })
    expect(
      await wz.send(
        'abcdefabcdefabcdef12',
        { externalChannelId: 'c', externalChatId: '1', transport: 'whatsapp' },
        'hi',
      ),
    ).toEqual({ state: 'unknown', error: 'NETWORK_OUTCOME_UNKNOWN' })
  })
})

describe('inbox chat bot', () => {
  const fresh = Date.parse('2026-11-11T11:59:30.000Z') / 1000
  const from = (id: number) => ({
    chat: { id, type: 'private' },
    from: { id, is_bot: false, first_name: 'Гость' },
  })

  it('greets, answers by keyword, keeps quiet while a manager writes, and covers off-hours', async () => {
    const channel = await connect()
    let sequence = 0
    const send = fake.send.bind(fake)
    fake.send = async (token, to, text) => {
      await send(token, to, text)
      return { state: 'sent', externalMessageId: `out-${(sequence += 1)}` }
    }
    // Off by default: nothing is sent.
    expect((await call('GET', '/inbox/bot')).body.bot.enabled).toBe(false)
    await deliver(channel.id, telegramUpdate(1, 'Привет', { date: fresh }))
    expect(fake.sent).toEqual([])

    const bad = await call('PUT', '/inbox/bot', {
      enabled: true,
      greeting: { enabled: true, text: '' },
    })
    expect(bad.status).toBe(400)
    expect(bad.body.error.fields.greeting).toBe('REQUIRED')

    const settings = {
      enabled: true,
      name: 'Помощник',
      greeting: { enabled: true, text: 'Здравствуйте! Менеджер скоро ответит.' },
      offHours: {
        enabled: true,
        text: 'Сейчас мы не на связи, ответим утром.',
        timezone: 'Europe/Moscow',
        days: [1, 2, 3, 4, 5],
        start: '09:00',
        end: '18:00',
      },
      rules: [
        { keywords: ['доставк'], reply: 'Доставка по Москве бесплатно от 3000 ₽.' },
        { keywords: ['цена', 'стоит'], reply: 'Цены в каталоге: example.ru/price' },
      ],
    }
    const saved = await call('PUT', '/inbox/bot', settings)
    expect(saved.status).toBe(200)

    // A new chat on Wednesday 15:00 Moscow: greeting plus the keyword answer.
    await deliver(channel.id, telegramUpdate(2, 'А ДОСТАВКА есть?', { date: fresh, ...from(7001) }))
    expect(fake.sent.map((item) => item.text)).toEqual([
      'Здравствуйте! Менеджер скоро ответит.',
      'Доставка по Москве бесплатно от 3000 ₽.',
    ])
    const list = await call('GET', '/inbox/conversations')
    const chat = (list.body.conversations as Json[]).find((item) => item.title === 'Гость')!
    // The bot answering does not mark the chat as read.
    expect(chat.unreadCount).toBe(1)
    expect(chat.attention.needsReply).toBe(true)
    // A manager reading a bot-answered conversation must NOT claim it was answered.
    expect((await call('POST', `/inbox/conversations/${chat.id}/read`)).status).toBe(200)
    const afterRead = (await call('GET', '/inbox/conversations')).body.conversations.find(
      (item: Json) => item.id === chat.id,
    ) as Json
    expect(afterRead.unreadCount).toBe(0)
    expect(afterRead.attention.needsReply).toBe(true)
    expect(
      (await call('GET', '/inbox/conversations?attention=reply')).body.conversations.some(
        (item: Json) => item.id === chat.id,
      ),
    ).toBe(true)
    const messages = await call('GET', `/inbox/conversations/${chat.id}`)
    expect(
      (messages.body.messages as Json[]).filter((m) => m.authorName === 'Помощник'),
    ).toHaveLength(2)

    // The same question again: no repeat, no second greeting.
    fake.sent = []
    await deliver(channel.id, telegramUpdate(3, 'доставка?', { date: fresh, ...from(7001) }))
    expect(fake.sent).toEqual([])

    // A manager joins: the bot steps aside.
    await call('POST', `/inbox/conversations/${chat.id}/messages`, { text: 'Добрый день, я Мария' })
    fake.sent = []
    await deliver(channel.id, telegramUpdate(4, 'Сколько стоит?', { date: fresh, ...from(7001) }))
    expect(fake.sent).toEqual([])

    // History from long ago is never answered.
    await deliver(channel.id, telegramUpdate(5, 'цена', from(7002)))
    expect(fake.sent).toEqual([])

    // Off-hours: only weekends are working days now.
    await call('PUT', '/inbox/bot', {
      ...settings,
      offHours: { ...settings.offHours, days: [6, 7] },
    })
    await deliver(channel.id, telegramUpdate(6, 'Здравствуйте', { date: fresh, ...from(7003) }))
    expect(fake.sent.map((item) => item.text)).toEqual(['Сейчас мы не на связи, ответим утром.'])
  })
})

describe('live updates', () => {
  it('streams «a chat changed» to members and refuses strangers', async () => {
    const stranger = await ctx.app.request(`${W}/live`, {
      headers: { authorization: 'Bearer nope' },
    })
    expect(stranger.status).toBe(401)
    const channel = await connect()
    const controller = new AbortController()
    const response = await ctx.app.request(`${W}/live`, {
      headers: { authorization: `Bearer ${owner}` },
      signal: controller.signal,
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let text = ''
    const until = async (needle: string) => {
      while (!text.includes(needle)) {
        const { value, done } = await reader.read()
        if (done) break
        text += decoder.decode(value)
      }
      return text.includes(needle)
    }
    expect(await until('event: ready')).toBe(true)
    await deliver(channel.id, telegramUpdate(1, 'Привет'))
    expect(await until('event: inbox')).toBe(true)
    const conversation = (
      (await call('GET', '/inbox/conversations')).body.conversations as Json[]
    )[0]!
    expect(text).toContain(`"conversationId":"${conversation.id}"`)
    // Only what changed, never the message itself.
    expect(text).not.toContain('Привет')
    controller.abort()
    await reader.cancel().catch(() => undefined)
  })
})
