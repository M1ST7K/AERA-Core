import { createHmac } from 'node:crypto'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import { defaultOverviewDashboardLayout, withPinnedKpis } from './dashboard-layout'
import type { TelegramRuntimeConfig } from './telegram'
import {
  billingText,
  BOT_PROFILE,
  configureTelegramExperience,
  DESCRIPTION,
  DESCRIPTION_EN,
  SHORT_DESCRIPTION,
  SHORT_DESCRIPTION_EN,
} from './telegram-experience'
import { metricLabel } from './telegram-text'

/**
 * Design contract for the bot and Mini App: no raw keys or English statuses reach users, the
 * menu opens the app in one tap, and buttons the menu does not own are left alone.
 */

const config: TelegramRuntimeConfig = {
  botToken: '123456:DESIGN_TEST',
  publicBaseUrl: 'https://aera.example',
  webhookSecret: 'design-secret-123456',
  adminUserIds: [],
  updateMode: 'webhook',
}

function initData(user: Record<string, unknown> = {}) {
  const values: Record<string, string> = {
    auth_date: String(Math.floor(Date.now() / 1000)),
    query_id: 'AAdesign',
    user: JSON.stringify({
      id: 4242,
      first_name: 'Анна',
      username: 'anna',
      language_code: 'ru',
      ...user,
    }),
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
const aiUsage = {
  limit: 500,
  used: 500,
  remaining: 0,
  periodStart: '2026-10-01T00:00:00.000Z',
  periodEnd: '2026-11-01T00:00:00.000Z',
}
let aiAllowed = true
const aiRequests = {
  getUsage: vi.fn(async () => aiUsage),
  consume: vi.fn(async () => ({ allowed: aiAllowed, usage: aiUsage })),
}
let api: Awaited<ReturnType<typeof bootstrapDemoApi>>
let sent: Sent[] = []
let linkedUserId = ''

beforeAll(async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: { body?: string }) => {
      sent.push({ method: String(url).split('/').at(-1)!, payload: JSON.parse(init?.body ?? '{}') })
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 })
    }),
  )
  const verification = new Map<string, string>()
  api = await bootstrapDemoApi({
    telegram: config,
    aiRequests,
    verificationMailer: {
      sendVerification: async (input) => {
        verification.set(input.email, input.token)
      },
    },
  })
  const reg = await api.app.request('/v1/auth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'anna@design.example',
      password: 'design password 1',
      displayName: 'Анна',
    }),
  })
  const user = ((await reg.json()) as { user: { id: string } }).user
  linkedUserId = user.id
  // Only a verified email can link a Telegram account.
  const verified = await api.app.request('/v1/auth/email-verification/verify', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: verification.get('anna@design.example') }),
  })
  expect(verified.status).toBe(200)
  await api.runtime.store.addMembership({
    workspaceId: DEMO_WORKSPACE_ID,
    userId: user.id,
    role: 'owner',
  })
  const link = await api.app.request('/v1/telegram/api/link', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-init-data': initData() },
    body: JSON.stringify({ email: 'anna@design.example', password: 'design password 1' }),
  })
  expect(link.status).toBe(200)
})

afterEach(() => {
  sent = []
})

const webhook = (update: unknown) =>
  api.app.request('/v1/telegram/webhook', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-telegram-bot-api-secret-token': config.webhookSecret,
    },
    body: JSON.stringify(update),
  })

const RAW =
  /insight\.[a-zA-Z]|\b(healthy|degraded|action_required|rate_limited|syncing|WARNING|critical|warning)\b/

describe('Mini App shell', () => {
  it('loads the Telegram SDK from our own origin, never from telegram.org', async () => {
    const page = await api.app.request('/v1/telegram/app')
    expect(page.status).toBe(200)
    const html = await page.text()
    expect(html).toContain('<script src="sdk.js?64"></script>')
    expect(html).not.toContain('telegram.org/js')
    expect(page.headers.get('content-security-policy')).toContain(
      "script-src 'self' 'unsafe-inline';",
    )

    const sdk = await api.app.request('/v1/telegram/sdk.js')
    expect(sdk.status).toBe(200)
    expect(sdk.headers.get('content-type')).toContain('application/javascript')
    expect(await sdk.text()).toContain('Telegram.WebApp')
  })

  it('falls back to launch parameters in the URL when the SDK did not load', async () => {
    const html = await (await api.app.request('/v1/telegram/app')).text()
    expect(html).toContain('tgWebAppData')
  })
})

describe('cabinet inside Telegram', () => {
  it('trades fresh launch data of a linked account for a cabinet session', async () => {
    const res = await api.app.request('/v1/telegram/api/session', {
      method: 'POST',
      headers: { 'x-telegram-init-data': initData() },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { accessToken: string; user: { email: string } }
    expect(body.user.email).toBe('anna@design.example')
    const me = await api.app.request('/v1/me', {
      headers: { authorization: `Bearer ${body.accessToken}` },
    })
    expect(me.status).toBe(200)
  })

  it('refuses unlinked, forged and old launch data', async () => {
    const session = (init: string) =>
      api.app.request('/v1/telegram/api/session', {
        method: 'POST',
        headers: { 'x-telegram-init-data': init },
      })
    expect((await session(initData({ id: 9999 }))).status).toBe(404)
    expect((await session(initData().replace('anna', 'eve'))).status).toBe(401)
    const old = new URLSearchParams(initData())
    old.set('auth_date', String(Math.floor(Date.now() / 1000) - 2 * 60 * 60))
    expect((await session(old.toString())).status).toBe(401)
  })

  it('links the Telegram account of a user signed in to the cabinet', async () => {
    const login = await api.app.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'anna@design.example', password: 'design password 1' }),
    })
    const { accessToken } = (await login.json()) as { accessToken: string }
    const link = (init: string, token = accessToken) =>
      api.app.request('/v1/telegram/api/link-session', {
        method: 'POST',
        headers: { 'x-telegram-init-data': init, authorization: `Bearer ${token}` },
      })
    expect(await (await link(initData())).json()).toMatchObject({ linked: 'existing' })
    const secondLink = await link(initData({ id: 5151 }))
    expect(secondLink.status).toBe(409)
    expect(await secondLink.json()).toMatchObject({ error: 'TELEGRAM_ACCOUNT_ALREADY_LINKED' })
    expect((await link(initData({ id: 5252 }), 'aat_wrong')).status).toBe(401)
    const session = await api.app.request('/v1/telegram/api/session', {
      method: 'POST',
      headers: { 'x-telegram-init-data': initData({ id: 5151 }) },
    })
    expect(session.status).toBe(404)
    // The original Telegram identity must still own the active AERA binding.
    const original = await api.app.request('/v1/telegram/api/session', {
      method: 'POST',
      headers: { 'x-telegram-init-data': initData() },
    })
    expect(original.status).toBe(200)
  })

  it('hands the Mini App over to the website cabinet only when one is configured', async () => {
    expect(await (await api.app.request('/v1/telegram/app')).text()).toContain('var CABINET=""')
    const { telegramMiniAppHtml } = await import('./telegram-miniapp')
    const html = telegramMiniAppHtml('https://aera.example')
    expect(html).toContain('var CABINET="https://aera.example"')
    expect(html).toContain('"insights":"/analytics"')
    expect(html).not.toContain('"admin":"')
  })
})

describe('Mini App state', () => {
  async function state(query = '') {
    const res = await api.app.request(`/v1/telegram/api/state${query}`, {
      headers: { 'x-telegram-init-data': initData() },
    })
    expect(res.status).toBe(200)
    return (await res.json()) as {
      dashboard: {
        period: { days: number; requested: number; label: string }
        kpis: Array<{ label: string; formatted: string; changeText: string | null; tone: string }>
        insights: Array<{
          text: string
          severityLabel: string
          kind: string
          detail: string | null
        }>
        connections: Array<{ statusLabel: string }>
        dataState: { ok: boolean; text: string }
      }
    }
  }

  it('sends ready-to-show Russian texts, never message keys or raw statuses', async () => {
    const { dashboard } = await state()
    expect(dashboard.insights.length).toBeGreaterThan(0)
    for (const i of dashboard.insights) {
      expect(i.text).not.toMatch(RAW)
      expect(['Критично', 'Внимание', 'К сведению']).toContain(i.severityLabel)
    }
    for (const c of dashboard.connections) expect(c.statusLabel).not.toMatch(RAW)
    for (const k of dashboard.kpis) {
      expect(k.formatted).not.toMatch(/\d\.\d/)
      expect(['positive', 'negative', 'neutral']).toContain(k.tone)
    }
  })

  it('shows the pinned KPIs of the linked user, and the automatic ones after reset', async () => {
    const repo = await api.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    const autoLabels = (await state()).dashboard.kpis.map((k) => k.label)
    const pinned = ['customers', 'repeat_customer_rate', 'completed_outcomes'] as const
    const layout = defaultOverviewDashboardLayout()
    await repo.saveDashboardLayout(linkedUserId, {
      ...withPinnedKpis({ ...layout, updatedAt: null }, [...pinned]),
      updatedAt: null,
    })
    const labels = (await state()).dashboard.kpis.map((k) => k.label)
    expect(labels.slice(0, 3)).toEqual(pinned.map((key) => metricLabel(key)))
    const current = await repo.getDashboardLayout(linkedUserId, 'overview')
    await repo.saveDashboardLayout(linkedUserId, {
      ...withPinnedKpis(current, null),
      updatedAt: null,
    })
    expect((await state()).dashboard.kpis.map((k) => k.label)).toEqual(autoLabels)
  })

  it('uses the same 7-day window as the chat by default and accepts 30 and 90', async () => {
    expect((await state()).dashboard.period).toEqual({ days: 7, requested: 7, label: 'за 7 дней' })
    expect((await state('?days=30')).dashboard.period.days).toBe(30)
    expect((await state('?days=5')).dashboard.period.days).toBe(7)
    expect((await state('?days=30')).dashboard.period.requested).toBe(30)
  })

  it('reports data problems separately from business changes', async () => {
    const { dashboard } = await state('?days=30')
    const kinds = new Set(dashboard.insights.map((i) => i.kind))
    expect([...kinds].every((k) => k === 'business' || k === 'data')).toBe(true)
    if (dashboard.insights.some((i) => i.kind === 'data'))
      expect(dashboard.dataState.ok).toBe(false)
  })
})

describe('platform admin authority', () => {
  it('does not grant admin to a linked user when an old bootstrap code is presented', async () => {
    const before = await api.telegramStore!.getAccount('4242')
    expect(before?.isPlatformAdmin).toBe(false)
    const original = config.adminBootstrapCode
    config.adminBootstrapCode = 'legacy-claim-code'
    try {
      const reply = await webhook({
        update_id: 3191,
        message: {
          message_id: 3191,
          chat: { id: 4242, type: 'private' },
          from: { id: 4242, first_name: 'Анна' },
          text: '/claim legacy-claim-code',
        },
      })
      expect(reply.status).toBe(200)
      expect((await api.telegramStore!.getAccount('4242'))?.isPlatformAdmin).toBe(false)
      expect(
        sent.some((item) => String(item.payload['text']).includes('только администратору')),
      ).toBe(true)
      const admin = await api.app.request('/v1/telegram/api/admin', {
        headers: { 'x-telegram-init-data': initData() },
      })
      expect(admin.status).toBe(403)
    } finally {
      // An omitted bootstrap code is different from a configured empty value.
      if (original === undefined) delete config.adminBootstrapCode
      else config.adminBootstrapCode = original
    }
  })
  it('sends support-ticket PII only to linked active admins and excludes disabled users from broadcasts', async () => {
    const adminApi = await bootstrapDemoApi({
      telegram: { ...config, adminUserIds: ['4242', '9999'] },
    })
    const at = new Date().toISOString()
    const account = {
      workspaceId: DEMO_WORKSPACE_ID,
      username: null,
      firstName: 'Анна',
      lastName: null,
      notificationsEnabled: true,
      digestEnabled: true,
      criticalAlertsEnabled: true,
      language: 'ru' as const,
      isPlatformAdmin: false,
      lastSeenAt: at,
    }
    await adminApi.telegramStore!.upsertAccount({
      ...account,
      telegramUserId: '4242',
      userId: DEMO_USER_ID,
    })
    await adminApi.auth.store.ensureUser({
      id: 'usr_disabled_broadcast',
      email: 'disabled-broadcast@aera.invalid',
      displayName: 'Disabled recipient',
      createdAt: at,
      emailVerifiedAt: at,
      disabledAt: at,
    })
    await adminApi.runtime.store.addMembership({
      workspaceId: DEMO_WORKSPACE_ID,
      userId: 'usr_disabled_broadcast',
      role: 'member',
    })
    await adminApi.telegramStore!.upsertAccount({
      ...account,
      telegramUserId: '5151',
      userId: 'usr_disabled_broadcast',
    })

    sent = []
    const support = await adminApi.app.request('/v1/telegram/api/support', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-init-data': initData() },
      body: JSON.stringify({
        subject: 'Confidential subject',
        message: 'Confidential ticket text',
      }),
    })
    expect(support.status).toBe(200)
    const piiRecipients = sent
      .filter(
        (item) =>
          item.method === 'sendMessage' &&
          String(item.payload['text']).includes('Confidential ticket text'),
      )
      .map((item) => String(item.payload['chat_id']))
    expect(piiRecipients).toEqual(['4242']) // '9999' is allowlisted but NOT linked.

    sent = []
    const broadcast = await adminApi.app.request('/v1/telegram/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-telegram-bot-api-secret-token': config.webhookSecret,
      },
      body: JSON.stringify({
        update_id: 91002,
        message: {
          message_id: 91002,
          chat: { id: 4242, type: 'private' },
          from: { id: 4242, first_name: 'Анна' },
          text: '/broadcast Private operational message',
        },
      }),
    })
    expect(broadcast.status).toBe(200)
    const broadcastRecipients = sent
      .filter(
        (item) =>
          item.method === 'sendMessage' &&
          String(item.payload['text']).includes('Private operational message'),
      )
      .map((item) => String(item.payload['chat_id']))
    expect(broadcastRecipients).toEqual(['4242'])
  })
})

describe('chat menu', () => {
  it('leaves buttons it does not own to the main handler', async () => {
    await webhook({
      update_id: 1,
      callback_query: {
        id: 'q1',
        data: 'summary',
        from: { id: 4242, first_name: 'Анна' },
        message: { message_id: 50, chat: { id: 4242, type: 'private' } },
      },
    })
    expect(sent.filter((s) => s.method === 'deleteMessage')).toEqual([])
    expect(sent.filter((s) => s.method === 'answerCallbackQuery')).toHaveLength(1)
    expect(sent.some((s) => s.method === 'sendMessage')).toBe(true)
  })

  it('greets with a compact keyboard and opens app sections in one tap', async () => {
    await webhook({
      update_id: 2,
      message: {
        message_id: 7,
        chat: { id: 4242, type: 'private' },
        from: { id: 4242, first_name: 'Анна' },
        text: '/start',
      },
    })
    const markups = sent
      .filter((s) => s.method === 'sendMessage')
      .map(
        (s) =>
          s.payload['reply_markup'] as Record<
            string,
            Array<Array<{ text: string; web_app?: unknown; callback_data?: string }>>
          >,
      )
    const reply = markups.find((m) => m && 'keyboard' in m)
    expect(reply).toBeDefined()
    expect(reply!['keyboard']!.flat().length).toBeLessThanOrEqual(4)
    const inline = markups.find((m) => m && 'inline_keyboard' in m)
    for (const button of inline?.['inline_keyboard']?.flat() ?? []) {
      expect(button.web_app ?? button.callback_data).toBeDefined()
      if (button.callback_data) expect(button.callback_data).not.toMatch(/^experience:open:/)
    }
    const texts = sent.map((s) => String(s.payload['text'] ?? '')).join('\n')
    expect(texts).not.toMatch(/на связи/)
  })

  it('escapes the user name in the welcome message', async () => {
    await webhook({
      update_id: 4,
      message: {
        message_id: 9,
        chat: { id: 4242, type: 'private' },
        from: { id: 4242, first_name: 'A<B&C' },
        text: '/start',
      },
    })
    const text = sent
      .filter((s) => s.method === 'sendMessage')
      .map((s) => String(s.payload['text']))
      .join('\n')
    expect(text).toContain('A&lt;B&amp;C')
  })

  it('answers the "Сводка" keyboard button with the summary', async () => {
    await webhook({
      update_id: 3,
      message: {
        message_id: 8,
        chat: { id: 4242, type: 'private' },
        from: { id: 4242, first_name: 'Анна' },
        text: 'Сводка',
      },
    })
    const text = sent
      .filter((s) => s.method === 'sendMessage')
      .map((s) => String(s.payload['text']))
      .join('\n')
    expect(text).toContain('за 7 дней')
  })
})

describe('AI request quota', () => {
  const ask = async (update_id: number) => {
    sent = []
    await webhook({
      update_id,
      message: {
        message_id: 100 + update_id,
        chat: { id: 4242, type: 'private' },
        from: { id: 4242, first_name: 'Анна' },
        text: 'сколько сделок за месяц',
      },
    })
    return sent
      .filter((s) => s.method === 'sendMessage')
      .map((s) => String(s.payload['text']))
      .join('\n')
  }

  afterEach(() => {
    aiAllowed = true
  })

  it('spends one AI request per answered question', async () => {
    aiRequests.consume.mockClear()
    const text = await ask(40)
    expect(aiRequests.consume).toHaveBeenCalledTimes(1)
    expect(text).not.toContain('закончились')
  })

  it('stops answering and offers a pack once the period quota is spent', async () => {
    aiAllowed = false
    const text = await ask(41)
    expect(text).toContain('Запросы к ИИ на этот период закончились')
    expect(text).toContain('Использовано 500 из 500')
    expect(text).toContain('1 ноября')
    expect(text).toContain('349 ₽')
  })
})

describe('plain wording', () => {
  // The owner asked for plain Russian: no "morning" framing and no analytics jargon.
  const JARGON = /утр|KPI|инсайт|дайджест|Mini App|воркспейс|workspace/i

  it('keeps the bot profile texts plain and within Telegram limits', () => {
    expect(DESCRIPTION.length).toBeLessThanOrEqual(512)
    expect(SHORT_DESCRIPTION.length).toBeLessThanOrEqual(120)
    expect(`${DESCRIPTION}\n${SHORT_DESCRIPTION}`).not.toMatch(JARGON)
  })

  it('greets without jargon', async () => {
    await webhook({
      update_id: 5,
      message: {
        message_id: 10,
        chat: { id: 4242, type: 'private' },
        from: { id: 4242, first_name: 'Анна' },
        text: '/start',
      },
    })
    const text = sent.map((s) => String(s.payload['text'] ?? '')).join('\n')
    expect(text).toContain('Здравствуйте, Анна.')
    expect(text).not.toMatch(JARGON)
  })

  it('explains why the Mini App sign-in failed and links to registration', async () => {
    const html = await (await api.app.request('/v1/telegram/app')).text()
    expect(html).toContain('EMAIL_NOT_VERIFIED:')
    expect(html).toContain('WORKSPACE_NOT_FOUND:')
    expect(html).toContain('/register')
    expect(html).toContain('role="switch"')
    expect(html).not.toMatch(/Утренняя/)
  })
})

describe('language', () => {
  const CYRILLIC = /[а-яё]/i
  const texts = () =>
    sent.filter((s) => s.method === 'sendMessage').map((s) => String(s.payload['text']))
  let nextUpdateId = 100
  const message = (text: string, from: Record<string, unknown> = {}) =>
    webhook({
      update_id: nextUpdateId++,
      message: {
        message_id: nextUpdateId,
        chat: { id: Number(from['id'] ?? 4242), type: 'private' },
        from: { id: 4242, first_name: 'Анна', ...from },
        text,
      },
    })
  const choose = (lang: string) =>
    webhook({
      update_id: nextUpdateId++,
      callback_query: {
        id: `q-${lang}`,
        data: `language:${lang}`,
        from: { id: 4242, first_name: 'Анна', language_code: 'ru' },
        message: { message_id: 51, chat: { id: 4242, type: 'private' } },
      },
    })
  async function appState() {
    const res = await api.app.request('/v1/telegram/api/state', {
      headers: { 'x-telegram-init-data': initData() },
    })
    return (await res.json()) as {
      language: string
      preferences: { language: string }
      workspaces: Array<{ name: string }>
      dashboard: {
        period: { label: string }
        kpis: Array<{
          label: string
          formatted: string
          changeText: string | null
          note: string | null
        }>
        insights: Array<{ text: string; severityLabel: string; detail: string | null }>
        connections: Array<{ displayName: string; statusLabel: string }>
        dataState: { title: string; text: string; items: string[] }
      }
    }
  }

  afterEach(async () => {
    // Every test starts from Russian, the language the account was linked with.
    await choose('ru')
    sent = []
  })

  it('offers «Русский» / «English» with /language', async () => {
    await message('/language')
    const markup = sent.find((s) => s.method === 'sendMessage')!.payload['reply_markup'] as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>
    }
    const buttons = markup.inline_keyboard.flat()
    expect(buttons.map((b) => b.callback_data)).toEqual(['language:ru', 'language:en'])
    expect(buttons.map((b) => b.text.replace('✓ ', ''))).toEqual(['Русский', 'English'])
  })

  it('switches the chat, the reply keyboard and the Mini App to English and back', async () => {
    await choose('en')
    const confirm = sent.find((s) => s.method === 'sendMessage')!
    expect(confirm.payload['text']).toBe('Done: the bot and the app are now in English.')
    const keyboard = (
      confirm.payload['reply_markup'] as { keyboard: Array<Array<{ text: string }>> }
    ).keyboard
      .flat()
      .map((b) => b.text)
    expect(keyboard).toEqual(['Summary', 'What changed', 'Open AERA', 'Support'])

    const state = await appState()
    expect(state.language).toBe('en')
    expect(state.preferences.language).toBe('en')
    const names = [
      ...state.workspaces.map((w) => w.name),
      ...state.dashboard.connections.map((c) => c.displayName),
    ]
    const strip = (text: string) =>
      names.reduce((out, n) => out.replaceAll(n, ''), text).replace(/“[^”]*”/g, '')
    const { dashboard } = state
    const shown = [
      dashboard.period.label,
      dashboard.dataState.title,
      dashboard.dataState.text,
      ...dashboard.dataState.items,
      ...dashboard.kpis.flatMap((k) => [k.label, k.formatted, k.changeText ?? '', k.note ?? '']),
      ...dashboard.insights.flatMap((i) => [i.text, i.severityLabel, i.detail ?? '']),
      ...dashboard.connections.map((c) => c.statusLabel),
    ]
    for (const text of shown) {
      expect(text).not.toMatch(RAW)
      expect(strip(text)).not.toMatch(CYRILLIC)
    }
    expect(dashboard.period.label).toBe('in the last 7 days')

    sent = []
    await message('Summary')
    expect(texts().join('\n')).toContain('in the last 7 days')
    sent = []
    // The Russian button of an older keyboard still works and answers in English.
    await message('Что изменилось')
    expect(texts().join('\n')).toContain('What changed in the last 7 days')
    sent = []
    await message('how many deals this month?')
    expect(texts().join('\n')).toContain('Completed deals in the last 30 days')
    sent = []
    await message('/start')
    const welcome = texts().join('\n')
    expect(welcome).toContain('Hello, Анна.')
    expect(welcome.replace('Анна', '')).not.toMatch(CYRILLIC)
    sent = []
    await message('/payment')
    const plans = texts().join('\n')
    expect(plans).toContain('START — <b>$29/month</b>')
    expect(plans).toContain('BUSINESS — <b>$69/month</b>')
    expect(plans).toContain('PRO — <b>$149/month</b>')
    expect(plans).not.toContain('₽')

    await choose('ru')
    expect((await appState()).language).toBe('ru')
    sent = []
    await message('Сводка')
    expect(texts().join('\n')).toContain('за 7 дней')
  })

  it('switches the language from the Mini App settings and validates it', async () => {
    const patch = (body: unknown) =>
      api.app.request('/v1/telegram/api/preferences', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'x-telegram-init-data': initData() },
        body: JSON.stringify(body),
      })
    expect((await patch({ language: 'de' })).status).toBe(400)
    expect((await patch({ language: 'en' })).status).toBe(200)
    expect((await appState()).language).toBe('en')
    // The chat keyboard follows the new language.
    const keyboard = sent.find((s) => s.method === 'sendMessage')?.payload['reply_markup'] as
      { keyboard: Array<Array<{ text: string }>> } | undefined
    expect(keyboard?.keyboard[0]?.[0]?.text).toBe('Summary')
    expect((await patch({ language: 'ru' })).status).toBe(200)
    expect((await appState()).language).toBe('ru')
  })

  it('follows Telegram language_code until the account is linked', async () => {
    await message('/start', { id: 777, first_name: 'Bob', language_code: 'en-US' })
    const en = texts().join('\n')
    expect(en).toContain('Hello, Bob.')
    expect(en).not.toMatch(CYRILLIC)
    sent = []
    await message('/start', { id: 777, first_name: 'Bob', language_code: 'uk' })
    expect(texts().join('\n')).toContain('Здравствуйте, Bob.')
    sent = []
    await message('how many deals?', { id: 777, first_name: 'Bob', language_code: 'de' })
    expect(texts().join('\n')).toContain('First open AERA and sign in')
    sent = []
    await message('/language', { id: 777, first_name: 'Bob', language_code: 'en' })
    expect(texts().join('\n')).toContain('then your language choice will be saved')

    const res = await api.app.request('/v1/telegram/api/state', {
      headers: {
        'x-telegram-init-data': initData({ id: 777, first_name: 'Bob', language_code: 'en' }),
      },
    })
    expect(((await res.json()) as { linked: boolean; language: string }).language).toBe('en')
  })

  it('ships both dictionaries and the language switch in the Mini App', async () => {
    const html = await (await api.app.request('/v1/telegram/app')).text()
    expect(html).toContain("tab_settings:'Уведомления'")
    expect(html).toContain("tab_settings:'Notifications'")
    expect(html).toContain('data-lang')
    expect(html).toContain("'English'")
    expect(html).toContain('state.language')
    // The embedded script is ES5 concatenation inside a template literal.
    const script = html.split('<script>')[1]!.split('</script>')[0]!
    expect(script).not.toContain('`')
    expect(() => new Function(script)).not.toThrow()
  })

  it('configures the bot profile for ru, en and the default language', async () => {
    const calls: Array<{ method: string; payload: Record<string, unknown> }> = []
    await configureTelegramExperience(config, async (method, payload) => {
      calls.push({ method, payload })
    })
    for (const method of [
      'setMyName',
      'setMyDescription',
      'setMyShortDescription',
      'setMyCommands',
    ])
      expect(
        calls.filter((c) => c.method === method).map((c) => c.payload['language_code'] ?? null),
      ).toEqual(['ru', 'en', null])
    const commands = (code: string | null) =>
      calls.find(
        (c) => c.method === 'setMyCommands' && (c.payload['language_code'] ?? null) === code,
      )!.payload['commands'] as Array<{ command: string; description: string }>
    expect(commands('ru').map((c) => c.command)).toContain('language')
    expect(commands(null).map((c) => c.command)).toContain('language')
    expect(commands('ru')).toEqual(BOT_PROFILE.ru.commands)
    for (const c of commands(null)) expect(c.description.replace('Язык', '')).not.toMatch(CYRILLIC)
    const defaultDescription = calls.find(
      (c) => c.method === 'setMyDescription' && !c.payload['language_code'],
    )!.payload['description']
    expect(defaultDescription).toBe(DESCRIPTION_EN)
    expect(DESCRIPTION_EN.length).toBeLessThanOrEqual(512)
    expect(SHORT_DESCRIPTION_EN.length).toBeLessThanOrEqual(120)
    expect(`${DESCRIPTION_EN}${SHORT_DESCRIPTION_EN}`).not.toMatch(CYRILLIC)
  })
})

describe('billing text', () => {
  it('shows USD prices in English and rouble prices in Russian', () => {
    const en = billingText('en')
    expect(en).toContain('START — <b>$29/month</b>')
    expect(en).toContain('BUSINESS — <b>$69/month</b>')
    expect(en).toContain('PRO — <b>$149/month</b>')
    expect(en).not.toContain('₽')
    const ru = billingText('ru')
    expect(ru).toContain('START — <b>1 490 ₽/мес</b>')
    expect(ru).toContain('BUSINESS — <b>4 990 ₽/мес</b>')
    expect(ru).toContain('PRO — <b>11 990 ₽/мес</b>')
    expect(ru).not.toContain('$')
  })
})
