import { createHmac } from 'node:crypto'
import {
  activateRepricedCatalog,
  createPgliteDb,
  emailVerificationState,
  freePlanGrants,
  freePlanPhoneKey,
  freePlanStatus,
  insertRegistrationTrialGrant,
  ownerPhoneVerifications,
  users,
  type AeraDatabase,
} from '@aera/db'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import type { TelegramRuntimeConfig } from './telegram'

/**
 * The bot's /phone flow through the real webhook handler and bootstrap wiring: the same
 * `recordOwnerPhone` production uses, on a real (PGlite) database.
 */

const config: TelegramRuntimeConfig = {
  botToken: '123456:PHONE_TEST',
  publicBaseUrl: 'https://aera.example',
  webhookSecret: 'phone-secret-123456',
  adminUserIds: [],
  updateMode: 'webhook',
}

function initData(id: number) {
  const values: Record<string, string> = {
    auth_date: String(Math.floor(Date.now() / 1000)),
    query_id: `AAphone${id}`,
    user: JSON.stringify({ id, first_name: 'Owner', language_code: 'ru' }),
  }
  const check = Object.entries(values)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n')
  const secret = createHmac('sha256', 'WebAppData').update(config.botToken).digest()
  return new URLSearchParams({
    ...values,
    hash: createHmac('sha256', secret).update(check).digest('hex'),
  }).toString()
}

type Sent = { method: string; payload: Record<string, unknown> }
let sent: Sent[] = []
let api: Awaited<ReturnType<typeof bootstrapDemoApi>>
let db: Awaited<ReturnType<typeof createPgliteDb>>['db']
let close: () => Promise<void>
const owners: Record<number, string> = {}
const OWN = 4242
const SECOND = 5252
const UNLINKED = 9999

const webhook = (update: unknown) =>
  api.app.request('/v1/telegram/webhook', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-telegram-bot-api-secret-token': config.webhookSecret,
    },
    body: JSON.stringify(update),
  })

let updateId = 1
const message = (from: number, extra: Record<string, unknown>) =>
  webhook({
    update_id: (updateId += 1),
    message: {
      message_id: updateId,
      chat: { id: from, type: 'private' },
      from: { id: from, first_name: 'Owner', language_code: 'ru' },
      ...extra,
    },
  })

const lastText = () =>
  String(sent.filter((item) => item.method === 'sendMessage').at(-1)?.payload.text ?? '')
const lastMarkup = () =>
  sent.filter((item) => item.method === 'sendMessage').at(-1)?.payload.reply_markup as
    { keyboard?: Array<Array<{ request_contact?: boolean }>> } | undefined

const phones = async (userId: string) =>
  db.select().from(ownerPhoneVerifications).where(eq(ownerPhoneVerifications.userId, userId))

beforeAll(async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: { body?: string }) => {
      sent.push({ method: String(url).split('/').at(-1)!, payload: JSON.parse(init?.body ?? '{}') })
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 })
    }),
  )
  ;({ db, close } = await createPgliteDb())
  const verification = new Map<string, string>()
  api = await bootstrapDemoApi({
    telegram: config,
    freePlanDb: db as unknown as AeraDatabase,
    verificationMailer: {
      sendVerification: async (input) => {
        verification.set(input.email, input.token)
      },
    },
  })
  for (const [tg, email] of [
    [OWN, 'own@phone.example'],
    [SECOND, 'second@phone.example'],
  ] as const) {
    const reg = await api.app.request('/v1/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: 'phone password 1', displayName: 'Owner' }),
    })
    const user = ((await reg.json()) as { user: { id: string } }).user
    owners[tg] = user.id
    const verified = await api.app.request('/v1/auth/email-verification/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: verification.get(email) }),
    })
    expect(verified.status).toBe(200)
    await api.runtime.store.addMembership({
      workspaceId: DEMO_WORKSPACE_ID,
      userId: user.id,
      role: 'owner',
    })
    const link = await api.app.request('/v1/telegram/api/link', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-init-data': initData(tg) },
      body: JSON.stringify({ email, password: 'phone password 1' }),
    })
    expect(link.status).toBe(200)
    // The same owners in the billing database, each with an ended trial and a verified email.
    await db
      .insert(users)
      .values({ id: user.id, email, displayName: 'Owner', createdAt: '2026-11-01T09:00:00.000Z' })
    await db
      .insert(emailVerificationState)
      .values({ userId: user.id, verifiedAt: '2026-11-01T09:00:00.000Z' })
    await insertRegistrationTrialGrant(db as unknown as AeraDatabase, {
      userId: user.id,
      displayName: 'Owner',
      startedAt: '2026-11-01T09:00:00.000Z',
      workspaceId: `ws_free_${tg}`,
    })
  }
  await activateRepricedCatalog(db as unknown as AeraDatabase, '2026-11-15T00:00:00.000Z')
})

afterEach(() => {
  sent = []
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await close()
})

describe('Telegram /phone for the Free plan', () => {
  const afterTrial = new Date('2026-11-21T09:00:00.000Z')

  it('/phone sends a one-button keyboard that shares the own phone', async () => {
    expect((await message(OWN, { text: '/phone' })).status).toBe(200)
    expect(lastText()).toContain('подтвердите свой телефон')
    expect(lastMarkup()?.keyboard?.[0]?.[0]?.request_contact).toBe(true)
    // The deep link from the website opens the same step.
    await message(OWN, { text: '/start phone' })
    expect(lastMarkup()?.keyboard?.[0]?.[0]?.request_contact).toBe(true)
  })

  it('refuses a contact card that belongs to another Telegram user', async () => {
    await message(OWN, { contact: { phone_number: '+79160000000', user_id: 777 } })
    expect(lastText()).toContain('Это не ваш номер')
    expect(lastMarkup()?.keyboard?.[0]?.[0]?.request_contact).toBe(true)
    await message(OWN, { contact: { phone_number: '+79160000000' } })
    expect(lastText()).toContain('Это не ваш номер')
    expect(await phones(owners[OWN]!)).toHaveLength(0)
  })

  it('refuses a contact from a Telegram account that is not linked to AERA', async () => {
    await message(UNLINKED, { contact: { phone_number: '+79160000009', user_id: UNLINKED } })
    expect(lastText()).toContain('войдите в аккаунт')
    expect(await db.select().from(ownerPhoneVerifications)).toHaveLength(0)
  })

  it('verifies the own contact and stores only a hash of the E.164 number', async () => {
    await message(OWN, { contact: { phone_number: '8 (916) 123-45-67', user_id: OWN } })
    expect(lastText()).toContain('Телефон подтверждён')
    const [row] = await phones(owners[OWN]!)
    expect(row).toMatchObject({
      telegramUserId: String(OWN),
      phoneKey: freePlanPhoneKey('+79161234567'),
    })
    expect(JSON.stringify(row)).not.toContain('9161234567')
    expect(
      await freePlanStatus(db as unknown as AeraDatabase, `ws_free_${OWN}`, afterTrial),
    ).toEqual({
      free: true,
      step: null,
    })
  })

  it('a second owner with the same phone gets no second Free', async () => {
    await message(SECOND, { contact: { phone_number: '+7 916 123 45 67', user_id: SECOND } })
    expect(lastText()).toContain('Телефон подтверждён')
    expect(
      await freePlanStatus(db as unknown as AeraDatabase, `ws_free_${SECOND}`, afterTrial),
    ).toEqual({
      free: false,
      step: null,
    })
    expect(await db.select().from(freePlanGrants)).toHaveLength(1)
  })
})
