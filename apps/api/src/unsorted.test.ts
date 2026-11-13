import type { AuthSessionDto } from '@aera/contracts'
import { createPgliteDb, type PgliteDb } from '@aera/db'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootstrapProductionApi, type ProductionApiConfig } from './bootstrap'
import { isAutomatedSender } from './mail'

const KEY = Buffer.alloc(32, 9).toString('base64')
const CONFIG: ProductionApiConfig = {
  databaseUrl: 'postgres://unused',
  credentialsKeyBase64: KEY,
  corsOrigins: [],
  auth: { provider: 'password', registrationOpen: true },
  restEgress: { allowlist: [] },
}
let pg: { db: PgliteDb; close: () => Promise<void> }
let api: Awaited<ReturnType<typeof bootstrapProductionApi>>
let token: string
let userId: string
let seq = 0

const call = async (method: string, path: string, body?: unknown) => {
  const response = await api.app.request(`/v1/workspaces/ws_un${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'idempotency-key': `idem-${(seq += 1)}-${Date.now()}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

async function letter(id: string, from: string, name: string | null, subject: string) {
  const at = new Date(Date.now() - 3_600_000).toISOString()
  await pg.db.execute(sql`
    INSERT INTO mail_messages (id, workspace_id, account_id, message_id, direction, from_address,
      from_name, "to", subject, body, has_attachments, contact_id, deal_id, status, sent_at,
      created_at)
    VALUES (${id}, 'ws_un', 'mla_1', ${`<${id}@mail>`}, 'in', ${from}, ${name}, '[]'::jsonb,
      ${subject}, 'Здравствуйте, хотим заказать поставку', false, NULL, NULL, 'received', ${at},
      ${at})`)
}

beforeAll(async () => {
  pg = await createPgliteDb()
  api = await bootstrapProductionApi(CONFIG, { database: pg, scrypt: { N: 2 ** 10, r: 8, p: 1 } })
  const json = { 'content-type': 'application/json' }
  await api.app.request('/v1/auth/register', {
    method: 'POST',
    headers: json,
    body: JSON.stringify({
      email: 'un@example.com',
      password: 'long enough password',
      displayName: 'U',
    }),
  })
  const login = await api.app.request('/v1/auth/login', {
    method: 'POST',
    headers: json,
    body: JSON.stringify({ email: 'un@example.com', password: 'long enough password' }),
  })
  const session = (await login.json()) as AuthSessionDto
  token = session.accessToken
  userId = session.user.id
  await api.runtime.store.createOwnedWorkspace(
    {
      id: 'ws_un',
      name: 'UN',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
    } as never,
    userId,
  )
  const now = new Date().toISOString()
  await pg.db.execute(sql`
    INSERT INTO mail_accounts (id, workspace_id, user_id, address, imap_host, imap_port, smtp_host,
      smtp_port, credential, created_at, updated_at)
    VALUES ('mla_1', 'ws_un', ${userId}, 'sales@shop.ru', 'imap.x', 993, 'smtp.x', 465,
      '{}'::jsonb, ${now}, ${now})`)
})

afterAll(async () => {
  await api.close()
})

describe('«Неразобранное» from calls and letters', () => {
  it('lists strangers, makes a client and a deal from one, and ignores another', async () => {
    const known = await call('POST', '/records/contacts', {
      displayName: 'Known',
      email: 'known@client.ru',
      phone: '+7 (999) 555-44-33',
    })
    expect(known.status).toBe(201)
    await letter('m1', 'anna@client.ru', 'Анна Смирнова', 'Заказ')
    await letter('m2', 'anna@client.ru', null, 'Re: Заказ')
    await letter('m3', 'known@client.ru', 'Known', 'Привет')
    const log = (phone: string, extra: Record<string, unknown> = {}) =>
      call('POST', '/sales-operations', {
        action: 'log_call',
        origin: 'user',
        confirm: true,
        direction: 'inbound',
        outcome: 'missed',
        durationSeconds: 0,
        occurredAt: new Date().toISOString(),
        phone,
        subjectType: 'telephony_call',
        subjectId: `ext_${phone}`,
        ...extra,
      })
    expect((await log('89990001122')).status).toBeLessThan(300)
    expect((await log('+7 999 555-44-33')).status).toBeLessThan(300)
    expect((await log('+7 900 111-22-33', { direction: 'outbound' })).status).toBeLessThan(300)

    const listed = await call('GET', '/unsorted')
    expect(listed.status).toBe(200)
    expect(
      listed.body.items.map((item: Record<string, unknown>) => [
        item['key'],
        item['count'],
        item['name'],
        item['missed'],
      ]),
    ).toEqual(
      expect.arrayContaining([
        ['email:anna@client.ru', 2, 'Анна Смирнова', 0],
        ['phone:79990001122', 1, null, 1],
      ]),
    )
    expect(listed.body.items).toHaveLength(2)
    // The known client's letter was linked to them on the way.
    const knownMail = await call('GET', `/mail/messages?contactId=${known.body.id}`)
    expect(knownMail.body.messages).toHaveLength(1)

    const pipeline = await call('POST', '/records/pipelines', {
      name: 'Продажи',
      stages: [{ name: 'Новая', position: 0 }],
    })
    const accepted = await call('POST', '/unsorted/accept', {
      key: 'email:anna@client.ru',
      name: 'Анна Смирнова',
      deal: { pipelineId: pipeline.body.id, stageId: pipeline.body.stages[0].id },
    })
    expect(accepted.status).toBe(200)
    expect(accepted.body).toMatchObject({ linkedLetters: 2, existing: false })
    const contact = await call('GET', `/records/contacts/${accepted.body.contactId}`)
    expect(contact.body).toMatchObject({ displayName: 'Анна Смирнова', email: 'anna@client.ru' })
    const deal = await call('GET', `/records/deals/${accepted.body.dealId}`)
    expect(deal.body.name).toBe('Обращение: Анна Смирнова')
    const dealMail = await call('GET', `/mail/messages?dealId=${accepted.body.dealId}`)
    expect(dealMail.body.messages).toHaveLength(2)

    expect((await call('POST', '/unsorted/dismiss', { key: 'phone:79990001122' })).status).toBe(200)
    expect((await call('POST', '/unsorted/dismiss', { key: 'phone:79990001122' })).status).toBe(200)
    expect((await call('GET', '/unsorted')).body.items).toEqual([])

    // An ignored sender's letters are forgotten.
    await letter('m4', 'spam@ads.ru', null, 'Скидки')
    const dismissed = await call('POST', '/unsorted/dismiss', { key: 'email:spam@ads.ru' })
    expect(dismissed.body).toEqual({ dismissed: true, forgottenLetters: 1 })

    expect((await call('POST', '/unsorted/accept', { key: 'email:bad' })).status).toBe(422)
    expect((await call('POST', '/unsorted/dismiss', { key: 'id:1' })).status).toBe(422)
  })

  it('never takes robots and newsletters for new clients', () => {
    for (const address of [
      'noreply@bank.ru',
      'no-reply@shop.com',
      'mailer-daemon@mx.ru',
      'newsletter@site.ru',
      'notifications@github.com',
    ])
      expect(isAutomatedSender(address)).toBe(true)
    for (const address of ['anna@client.ru', 'info@client.ru', 'sales@supplier.ru'])
      expect(isAutomatedSender(address)).toBe(false)
  })
})
