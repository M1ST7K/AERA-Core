import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import type {
  MailCursors,
  MailEnvelope,
  MailFull,
  MailServer,
  MailTransport,
} from './mail-transport'
import { nextSendTime, renderMergeFields } from './sequences'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

const W = `/v1/workspaces/${DEMO_WORKSPACE_ID}`
const DAY = 86_400_000

class FakeMail implements MailTransport {
  inbox: MailFull[] = []
  sent: Array<{ to: string; data: string }> = []
  async verify() {}
  async fetch(
    _server: MailServer,
    cursors: MailCursors,
    options: { pick: (envelope: MailEnvelope) => Promise<boolean> },
  ) {
    const after = cursors['inbox']?.uid ?? 0
    const fresh = this.inbox.filter((item) => item.uid > after)
    const messages: MailFull[] = []
    for (const item of fresh) if (await options.pick(item)) messages.push(item)
    const top = Math.max(after, ...fresh.map((item) => item.uid))
    return { messages, cursors: { inbox: { validity: '1', uid: top } } }
  }
  async send(_server: MailServer, raw: { to: string; data: string }) {
    this.sent.push(raw)
  }
  async appendSent() {}
}

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let owner: string
let fake: FakeMail
// Wednesday 11 Nov 2026, 12:00 UTC = 15:00 Moscow.
let clock = new Date('2026-11-11T12:00:00.000Z')

async function relogin() {
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  owner = ((await session.json()) as AuthSessionDto).accessToken
}

async function call(method: string, path: string, body?: unknown) {
  const response = await ctx.app.request(`${W}${path}`, {
    method,
    headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, body: (text ? JSON.parse(text) : null) as Json }
}

const decoded = (raw: string) => {
  const [head, ...rest] = raw.split('\r\n\r\n')
  const body = rest.join('\r\n\r\n')
  return /base64/i.test(head ?? '')
    ? Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8')
    : body
}

const steps = [
  {
    kind: 'email',
    delayDays: 0,
    subject: 'Предложение для {{company|вашей компании}}',
    body: 'Здравствуйте, {{first_name|коллега}}! Это {{manager}}.',
  },
  { kind: 'call', delayDays: 2, body: 'Уточнить, получил ли КП' },
  { kind: 'email', delayDays: 3, body: 'Напомню о предложении, {{first_name}}.' },
]

beforeEach(async () => {
  clock = new Date('2026-11-11T12:00:00.000Z')
  fake = new FakeMail()
  ctx = await bootstrapDemoApi({ now: () => clock, mailTransport: fake })
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  owner = ((await session.json()) as AuthSessionDto).accessToken
})

describe('sequence helpers', () => {
  it('fills merge fields with fallbacks', () => {
    expect(
      renderMergeFields('Привет, {{ first_name | коллега }}! {{unknown}}{{company}}', {
        first_name: '',
        company: 'Oslo',
      }),
    ).toBe('Привет, коллега! Oslo')
  })

  it('moves a send into the next working window', () => {
    const window = { days: [1, 2, 3, 4, 5], from: '09:00', to: '18:00' }
    // Saturday 14 Nov 12:00 MSK → Monday 16 Nov 09:00 MSK.
    expect(
      new Date(
        nextSendTime(Date.parse('2026-11-14T09:00:00.000Z'), window, 'Europe/Moscow'),
      ).toISOString(),
    ).toBe('2026-11-16T06:00:00.000Z')
    // Wednesday 20:00 MSK → Thursday 09:00 MSK; inside the window stays as is.
    expect(
      new Date(
        nextSendTime(Date.parse('2026-11-11T17:00:00.000Z'), window, 'Europe/Moscow'),
      ).toISOString(),
    ).toBe('2026-11-12T06:00:00.000Z')
    expect(nextSendTime(Date.parse('2026-11-11T12:00:00.000Z'), window, 'Europe/Moscow')).toBe(
      Date.parse('2026-11-11T12:00:00.000Z'),
    )
  })
})

describe('sequences', () => {
  it('validates steps and needs a mailbox for email steps', async () => {
    expect((await call('POST', '/sequences', { name: 'X', steps: [] })).status).toBe(400)
    expect(
      (
        await call('POST', '/sequences', {
          name: 'X',
          steps: [{ kind: 'email', delayDays: 0, body: 'без темы' }],
        })
      ).status,
    ).toBe(400)
    const created = await call('POST', '/sequences', { name: 'После демо', steps })
    expect(created.status).toBe(201)
    expect(created.body.sequence.steps).toHaveLength(3)
    const contact = await call('POST', '/crm/contacts', {
      firstName: 'Ольга',
      email: 'o@client.ru',
    })
    const enroll = await call('POST', `/sequences/${created.body.sequence.id}/enroll`, {
      contactIds: [contact.body.record.id],
    })
    expect(enroll.status).toBe(409)
    expect(enroll.body.code ?? enroll.body.error?.code).toBe('MAIL_ACCOUNT_REQUIRED')
  })

  it('sends from the manager mailbox, creates the call task and stops on reply', async () => {
    await call('POST', '/mail/accounts', { address: 'sales@yandex.ru', password: 'app-password' })
    const olga = await call('POST', '/crm/contacts', {
      firstName: 'Ольга',
      email: 'olga@client.ru',
    })
    const silent = await call('POST', '/crm/contacts', {
      firstName: 'Без почты',
      phone: '+79990001122',
    })
    const sequence = (await call('POST', '/sequences', { name: 'После демо', steps })).body
      .sequence as Json
    const enroll = await call('POST', `/sequences/${sequence.id}/enroll`, {
      contactIds: [olga.body.record.id, silent.body.record.id],
    })
    expect(enroll.status).toBe(201)
    expect(enroll.body.enrolled).toBe(1)
    expect(enroll.body.skipped).toEqual([{ contactId: silent.body.record.id, reason: 'no_email' }])
    const again = await call('POST', `/sequences/${sequence.id}/enroll`, {
      contactIds: [olga.body.record.id],
    })
    expect(again.body.skipped[0].reason).toBe('already')

    // Step 1: email right away, merge fields filled.
    expect(await ctx.runSequences()).toBe(1)
    expect(fake.sent).toHaveLength(1)
    expect(fake.sent[0]!.to).toBe('olga@client.ru')
    expect(decoded(fake.sent[0]!.data)).toContain('Здравствуйте, Ольга!')
    // Nothing due until the delay passes; a second pass never re-sends.
    await ctx.runSequences()
    expect(fake.sent).toHaveLength(1)

    // Step 2 after two days: a call task for the sender, linked to the contact.
    clock = new Date(clock.getTime() + 2 * DAY + 60_000)
    await ctx.runSequences()
    expect(fake.sent).toHaveLength(1)
    await relogin()
    let detail = (await call('GET', `/sequences/${sequence.id}`)).body
    expect(detail.steps.map((step: Json) => [step.sent, step.done])).toEqual([
      [1, 0],
      [0, 1],
      [0, 0],
    ])
    expect(detail.stats).toMatchObject({ enrolled: 1, active: 1, emailsSent: 1 })

    // The client replies; mail sync files it on the contact, so the last email never goes out.
    fake.inbox.push({
      folder: 'inbox',
      uid: 1,
      messageId: '<r1@client.ru>',
      from: { address: 'olga@client.ru', name: 'Ольга' },
      to: [{ address: 'sales@yandex.ru', name: null }],
      sentAt: new Date(clock.getTime() - 60_000).toISOString(),
      inReplyTo: null,
      subject: 'Re: Предложение',
      body: 'Давайте созвонимся',
      hasAttachments: false,
    })
    const accounts = (await call('GET', '/mail/accounts')).body.accounts as Json[]
    await call('POST', `/mail/accounts/${accounts[0]!.id}/sync`)
    clock = new Date(clock.getTime() + 3 * DAY + 60_000)
    await ctx.runSequences()
    expect(fake.sent).toHaveLength(1)
    await relogin()
    detail = (await call('GET', `/sequences/${sequence.id}`)).body
    expect(detail.enrollments[0]).toMatchObject({
      status: 'stopped',
      stopReason: 'replied',
      contactName: 'Ольга',
    })
    expect(detail.stats).toMatchObject({ replied: 1, replyRate: 1 })

    const onCard = await call('GET', `/sequence-enrollments?contactId=${olga.body.record.id}`)
    expect(onCard.body.enrollments[0]).toMatchObject({
      sequenceName: 'После демо',
      totalSteps: 3,
      status: 'stopped',
    })
  })

  it('stops by hand and on archive', async () => {
    await call('POST', '/mail/accounts', { address: 'sales@yandex.ru', password: 'app-password' })
    const a = await call('POST', '/crm/contacts', { firstName: 'А', email: 'a@client.ru' })
    const b = await call('POST', '/crm/contacts', { firstName: 'Б', email: 'b@client.ru' })
    const sequence = (await call('POST', '/sequences', { name: 'Холодные', steps })).body
      .sequence as Json
    await call('POST', `/sequences/${sequence.id}/enroll`, {
      contactIds: [a.body.record.id, b.body.record.id],
    })
    const detail = (await call('GET', `/sequences/${sequence.id}`)).body
    const first = detail.enrollments.find((row: Json) => row.contactId === a.body.record.id)
    const stopped = await call('POST', `/sequences/${sequence.id}/enrollments/${first.id}/stop`)
    expect(stopped.body.enrollment).toMatchObject({ status: 'stopped', stopReason: 'manual' })
    expect((await call('PUT', `/sequences/${sequence.id}`, { status: 'archived' })).status).toBe(
      200,
    )
    await ctx.runSequences()
    expect(fake.sent).toHaveLength(0)
    const after = (await call('GET', `/sequences/${sequence.id}`)).body
    expect(after.stats).toMatchObject({ active: 0, stopped: 2 })
    expect((await call('GET', '/sequences')).body.sequences).toHaveLength(0)
  })
})
