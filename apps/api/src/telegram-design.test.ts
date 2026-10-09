import { createHmac } from 'node:crypto'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import type { TelegramRuntimeConfig } from './telegram'
import { DESCRIPTION, SHORT_DESCRIPTION } from './telegram-experience'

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

function initData() {
  const values: Record<string, string> = {
    auth_date: String(Math.floor(Date.now() / 1000)),
    query_id: 'AAdesign',
    user: JSON.stringify({ id: 4242, first_name: 'Анна', username: 'anna' }),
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
let api: Awaited<ReturnType<typeof bootstrapDemoApi>>
let sent: Sent[] = []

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
