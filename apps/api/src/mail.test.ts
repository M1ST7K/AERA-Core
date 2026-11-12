import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import {
  buildMail,
  MailTransportError,
  presetFor,
  validMailHost,
  type MailCursors,
  type MailEnvelope,
  type MailFull,
  type MailServer,
  type MailTransport,
} from './mail-transport'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

const W = `/v1/workspaces/${DEMO_WORKSPACE_ID}`

class FakeMail implements MailTransport {
  inbox: MailFull[] = []
  downloaded: string[] = []
  sent: Array<{ to: string; data: string; server: MailServer }> = []
  failSend = false
  async verify(server: MailServer) {
    if (server.password !== 'app-password') throw new MailTransportError('AUTH_FAILED')
  }
  async fetch(
    _server: MailServer,
    cursors: MailCursors,
    options: { pick: (envelope: MailEnvelope) => Promise<boolean> },
  ) {
    const after = cursors['inbox']?.uid ?? 0
    const fresh = this.inbox.filter((item) => item.uid > after)
    const messages: MailFull[] = []
    for (const item of fresh)
      if (await options.pick(item)) {
        this.downloaded.push(item.messageId)
        messages.push(item)
      }
    const top = Math.max(after, ...fresh.map((item) => item.uid))
    return { messages, cursors: { inbox: { validity: '1', uid: top } } }
  }
  async send(server: MailServer, raw: { to: string; data: string }) {
    if (this.failSend) throw new MailTransportError('SEND_FAILED')
    this.sent.push({ ...raw, server })
  }
  async appendSent() {}
}

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let owner: string
let fake: FakeMail

async function call(method: string, path: string, body?: unknown) {
  const response = await ctx.app.request(`${W}${path}`, {
    method,
    headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, body: (text ? JSON.parse(text) : null) as Json }
}

const incoming = (uid: number, from: string, subject: string): MailFull => ({
  folder: 'inbox',
  uid,
  messageId: `<m${uid}@client.ru>`,
  from: { address: from, name: 'Клиент' },
  to: [{ address: 'sales@yandex.ru', name: null }],
  sentAt: `2026-11-11T09:0${uid}:00.000Z`,
  inReplyTo: null,
  subject,
  body: `Текст ${uid}`,
  hasAttachments: false,
})

beforeEach(async () => {
  fake = new FakeMail()
  ctx = await bootstrapDemoApi({
    now: () => new Date('2026-11-11T12:00:00.000Z'),
    mailTransport: fake,
    mailPublicBaseUrl: 'https://api.aera.test',
  })
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  owner = ((await session.json()) as AuthSessionDto).accessToken
})

describe('manager mailbox', () => {
  it('connects with an app password and fills IMAP/SMTP from the known provider', async () => {
    expect(
      (await call('POST', '/mail/accounts', { address: 'sales@yandex.ru', password: 'wrong' }))
        .status,
    ).toBe(400)
    const created = await call('POST', '/mail/accounts', {
      address: 'Sales@Yandex.ru',
      password: 'app-password',
    })
    expect(created.status).toBe(201)
    expect(created.body.account.address).toBe('sales@yandex.ru')
    expect(JSON.stringify(created.body)).not.toContain('app-password')
    expect(
      (
        await call('POST', '/mail/accounts', {
          address: 'sales@yandex.ru',
          password: 'app-password',
        })
      ).status,
    ).toBe(409)
    expect(
      (
        await call('POST', '/mail/accounts', {
          address: 'a@corp-unknown.ru',
          password: 'app-password',
        })
      ).status,
    ).toBe(400)
    const custom = await call('POST', '/mail/accounts', {
      address: 'a@corp-unknown.ru',
      password: 'app-password',
      imapHost: 'imap.corp-unknown.ru',
      smtpHost: 'smtp.corp-unknown.ru',
    })
    expect(custom.status).toBe(201)
  })

  it('keeps only mail with CRM contacts, links it to the open deal and replies from the own address', async () => {
    const contact = await call('POST', '/crm/contacts', {
      firstName: 'Ольга',
      email: 'olga@client.ru',
    })
    const contactId = contact.body.record.id as string
    const deal = await call('POST', '/crm/deals', { name: 'Кресла Oslo' })
    await call('POST', '/crm/associations', {
      from: { type: 'deal', id: deal.body.record.id },
      to: { type: 'contact', id: contactId },
    })
    const account = (
      await call('POST', '/mail/accounts', { address: 'sales@yandex.ru', password: 'app-password' })
    ).body.account
    fake.inbox = [
      incoming(1, 'olga@client.ru', 'Пришлите КП'),
      incoming(2, 'friend@private.ru', 'Личное'),
    ]
    const synced = await call('POST', `/mail/accounts/${account.id}/sync`)
    expect(synced.body.stored).toBe(1)
    expect(fake.downloaded).toEqual(['<m1@client.ru>'])

    const byDeal = await call('GET', `/mail/messages?dealId=${deal.body.record.id}`)
    expect((byDeal.body.messages as Json[]).map((m) => m.subject)).toEqual(['Пришлите КП'])
    expect(JSON.stringify(byDeal.body)).not.toContain('Личное')

    const again = await call('POST', `/mail/accounts/${account.id}/sync`)
    expect(again.body.stored).toBe(0)

    const reply = await call('POST', '/mail/send', {
      to: 'olga@client.ru',
      subject: 'Re: Пришлите КП',
      text: 'Ольга, добрый день! КП во вложении следующим письмом.',
      inReplyTo: '<m1@client.ru>',
    })
    expect(reply.status).toBe(201)
    expect(reply.body.message.status).toBe('sent')
    expect(reply.body.message.dealId).toBe(deal.body.record.id)
    expect(fake.sent[0]?.server.address).toBe('sales@yandex.ru')
    expect(fake.sent[0]?.data).toContain('In-Reply-To: <m1@client.ru>')
    const thread = await call('GET', `/mail/messages?contactId=${contactId}`)
    expect((thread.body.messages as Json[]).map((m) => m.direction)).toEqual(['out', 'in'])
  })

  it('puts letters from strangers into «Неразобранное» only when the mailbox owner turns it on', async () => {
    const account = (
      await call('POST', '/mail/accounts', { address: 'sales@yandex.ru', password: 'app-password' })
    ).body.account
    expect(account.collectUnsorted).toBe(false)
    fake.inbox = [incoming(1, 'friend@private.ru', 'Личное')]
    expect((await call('POST', `/mail/accounts/${account.id}/sync`)).body.stored).toBe(0)

    const on = await call('PATCH', `/mail/accounts/${account.id}`, { collectUnsorted: true })
    expect(on.body.account.collectUnsorted).toBe(true)
    expect(
      (await call('PATCH', `/mail/accounts/${account.id}`, { collectUnsorted: 'yes' })).status,
    ).toBe(400)
    fake.inbox = [
      incoming(2, 'buyer@client.ru', 'Хотим купить'),
      incoming(3, 'noreply@bank.ru', 'Выписка'),
    ]
    expect((await call('POST', `/mail/accounts/${account.id}/sync`)).body.stored).toBe(1)
    expect(fake.downloaded).not.toContain('<m3@client.ru>')
  })

  it('fills a template from the contact and marks the letter opened by its pixel', async () => {
    const contact = await call('POST', '/crm/contacts', {
      firstName: 'Ольга',
      lastName: 'Ким',
      email: 'olga@client.ru',
    })
    const contactId = contact.body.record.id as string
    await call('POST', '/mail/accounts', {
      address: 'sales@yandex.ru',
      password: 'app-password',
      displayName: 'Максим',
    })
    const created = await call('POST', '/mail/templates', {
      name: 'Коммерческое предложение',
      subject: 'КП для {{company | вас}}',
      body: 'Здравствуйте, {{first_name | коллега}}!\nС уважением, {{manager}}',
    })
    expect(created.status).toBe(201)
    const listed = await call('GET', '/mail/templates')
    expect(listed.body).toMatchObject({
      tracking: true,
      items: [{ name: 'Коммерческое предложение' }],
    })
    expect((await call('POST', '/mail/templates', { name: '', body: '' })).status).toBe(400)
    const renamed = await call('PATCH', `/mail/templates/${created.body.template.id}`, {
      name: 'КП',
    })
    expect(renamed.body.template).toMatchObject({ name: 'КП', subject: 'КП для {{company | вас}}' })

    const sent = await call('POST', '/mail/send', {
      to: 'olga@client.ru',
      contactId,
      subject: created.body.template.subject,
      text: created.body.template.body,
      track: true,
    })
    expect(sent.status).toBe(201)
    expect(sent.body.message).toMatchObject({
      subject: 'КП для вас',
      body: 'Здравствуйте, Ольга!\nС уважением, Максим',
      tracked: true,
      openedAt: null,
      openCount: 0,
    })
    const raw = fake.sent[0]?.data ?? ''
    expect(raw).toContain('multipart/alternative')
    const html = raw
      .split(/--aera-[^\r\n]+/)
      .find((part) => part.includes('text/html'))
      ?.split('\r\n\r\n')[1]
    const decoded = Buffer.from((html ?? '').replace(/\s+/g, ''), 'base64').toString('utf8')
    const pixel = decoded.match(/https:\/\/api\.aera\.test(\/v1\/mail\/o\/[A-Za-z0-9]+\.gif)/)
    expect(pixel).not.toBeNull()

    const open = await ctx.app.request(pixel?.[1] ?? '')
    expect(open.status).toBe(200)
    expect(open.headers.get('content-type')).toBe('image/gif')
    await ctx.app.request(pixel?.[1] ?? '')
    const unknown = await ctx.app.request('/v1/mail/o/AAAAAAAAAAAAAAAAAAAAAAAA.gif')
    expect(unknown.status).toBe(200)
    const thread = await call('GET', `/mail/messages?contactId=${contactId}`)
    expect(thread.body.messages[0]).toMatchObject({ openCount: 2 })
    expect(thread.body.messages[0].openedAt).toBe('2026-11-11T12:00:00.000Z')

    // Without tracking the letter stays plain text.
    await call('POST', '/mail/send', { to: 'olga@client.ru', subject: 's', text: 't' })
    expect(fake.sent[1]?.data).toContain('Content-Type: text/plain')
    expect(fake.sent[1]?.data).not.toContain('multipart')
    expect((await call('DELETE', `/mail/templates/${created.body.template.id}`)).status).toBe(200)
    expect((await call('GET', '/mail/templates')).body.items).toEqual([])
  })

  it('reports a failed send and needs a connected mailbox', async () => {
    expect(
      (await call('POST', '/mail/send', { to: 'a@b.ru', subject: 'x', text: 'y' })).status,
    ).toBe(409)
    await call('POST', '/mail/accounts', { address: 'sales@yandex.ru', password: 'app-password' })
    fake.failSend = true
    const failed = await call('POST', '/mail/send', { to: 'a@b.ru', subject: 'x', text: 'y' })
    expect(failed.body.message.status).toBe('failed')
    expect(
      (await call('POST', '/mail/send', { to: 'a@b.ru', subject: 'x\r\nBcc: z@z.ru', text: 'y' }))
        .status,
    ).toBe(400)
  })
})

describe('mail helpers', () => {
  it('knows the common Russian providers and refuses internal hosts', () => {
    expect(presetFor('a@mail.ru')).toEqual({ imap: 'imap.mail.ru', smtp: 'smtp.mail.ru' })
    expect(presetFor('a@company.ru')).toBeNull()
    expect(validMailHost('imap.company.ru')).toBe(true)
    expect(validMailHost('localhost')).toBe(false)
    expect(validMailHost('10.0.0.1')).toBe(false)
    expect(validMailHost('mail.corp.internal')).toBe(false)
  })

  it('builds a threaded UTF-8 message without header injection', () => {
    const mail = buildMail({
      from: 'sales@yandex.ru',
      fromName: 'Отдел продаж',
      to: 'olga@client.ru',
      subject: 'Счёт',
      text: 'Добрый день',
      inReplyTo: '<m1@client.ru>',
      domain: 'yandex.ru',
    })
    expect(mail.messageId).toMatch(/^<[0-9a-f-]+@yandex\.ru>$/)
    expect(mail.data).toContain('References: <m1@client.ru>')
    expect(() =>
      buildMail({
        from: 'a@b.ru',
        fromName: null,
        to: 'x@y.ru\r\nBcc: z@z.ru',
        subject: 's',
        text: 't',
        inReplyTo: null,
        domain: 'b.ru',
      }),
    ).toThrow()
  })
})
