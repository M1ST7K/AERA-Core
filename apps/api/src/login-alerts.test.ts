import { createPgliteDb, type PgliteDb } from '@aera/db'
import type { AuthSessionDto } from '@aera/contracts'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { bootstrapProductionApi, type ProductionApiConfig } from './bootstrap'
import { describeDevice, loginAlertEmail, type LoginAlertEmail } from './login-alerts'

const CONFIG: ProductionApiConfig = {
  databaseUrl: 'postgres://unused',
  credentialsKeyBase64: Buffer.alloc(32, 9).toString('base64'),
  corsOrigins: [],
  auth: { provider: 'password', registrationOpen: true },
  restEgress: { allowlist: [] },
}
const MAC_CHROME =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36'
const IPHONE_SAFARI =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1'

let pg: { db: PgliteDb; close: () => Promise<void> }
let api: Awaited<ReturnType<typeof bootstrapProductionApi>>
const sent: LoginAlertEmail[] = []
let failNext = false
// A plain function: the shared vitest config resets vi.fn() history between tests.
const transport = async (email: LoginAlertEmail) => {
  if (failNext) {
    failNext = false
    throw new Error('smtp down')
  }
  sent.push(email)
}

const request = async (
  path: string,
  init: { method?: string; token?: string; body?: unknown; ua?: string } = {},
) => {
  const response = await api.app.request(`/v1${path}`, {
    method: init.method ?? 'GET',
    headers: {
      ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      'x-aera-client': 'website',
      ...(init.ua ? { 'user-agent': init.ua } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}
const login = (ua = MAC_CHROME) =>
  request('/auth/login', {
    method: 'POST',
    ua,
    body: { email: 'alerts@example.com', password: 'long enough password' },
  })

beforeAll(async () => {
  pg = await createPgliteDb()
  api = await bootstrapProductionApi(CONFIG, {
    database: pg,
    scrypt: { N: 2 ** 10, r: 8, p: 1 },
    now: () => new Date('2026-10-17T11:05:00.000Z'),
    loginAlertTransport: transport,
  })
  await request('/auth/register', {
    method: 'POST',
    body: { email: 'alerts@example.com', password: 'long enough password', displayName: 'Мария' },
  })
})

afterAll(async () => {
  await pg.close()
})

describe('sign-in alerts', () => {
  it('names the device from the browser user agent and never invents one', () => {
    expect(describeDevice({ client: 'website', userAgent: MAC_CHROME })).toBe('Chrome · macOS')
    expect(describeDevice({ client: 'website', userAgent: IPHONE_SAFARI })).toBe('Safari · iPhone')
    expect(describeDevice({ client: 'desktop/0.1.0', userAgent: 'tauri' })).toBe(
      'Приложение AERA для компьютера',
    )
    expect(describeDevice({ client: 'website', userAgent: 'node' })).toBeNull()
  })

  it('emails the owner after a password sign-in with time and device, escaping user data', async () => {
    const response = await login()
    expect(response.status).toBe(200)
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    const email = sent.at(-1)!
    expect(email.to).toBe('alerts@example.com')
    expect(email.subject).toBe('Вход в аккаунт AERA')
    expect(email.text).toContain('17 октября 2026')
    expect(email.text).toContain('14:05')
    expect(email.text).toContain('Chrome · macOS')
    expect(email.html).toContain('https://aera-platform.ru/reset-password')
    expect(email.html).toContain('https://aera-platform.ru/account/security')

    const hostile = loginAlertEmail(
      {
        userId: 'u',
        email: 'x@example.com',
        displayName: '<script>alert(1)</script>',
        context: { client: 'website' },
        at: new Date('2026-10-17T11:05:00.000Z'),
      },
      'https://aera-platform.ru/verify-email',
    )
    expect(hostile.html).not.toContain('<script>')
    expect(hostile.text).toContain('Не удалось определить')
  })

  it('lets the owner turn alerts off and back on, and a failing mailbox never blocks sign-in', async () => {
    const session = (await login()).body as AuthSessionDto
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    const token = session.accessToken

    expect((await request('/me/security', { token })).body).toEqual({ loginAlerts: true })
    expect((await request('/me/security')).status).toBe(401)
    expect(
      (await request('/me/security', { method: 'PATCH', token, body: { loginAlerts: 'no' } }))
        .status,
    ).toBe(400)
    const off = await request('/me/security', {
      method: 'PATCH',
      token,
      body: { loginAlerts: false },
    })
    expect(off.body).toEqual({ loginAlerts: false })
    expect((await login()).status).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(sent).toHaveLength(2)

    await request('/me/security', { method: 'PATCH', token, body: { loginAlerts: true } })
    failNext = true
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await login(IPHONE_SAFARI)).status).toBe(200)
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith('[api] login alert delivery failed'))
    error.mockRestore()
  })

  it('records the browser user agent on the session so the session list shows real devices', async () => {
    const session = (await login(IPHONE_SAFARI)).body as AuthSessionDto
    const list = await request('/auth/sessions', { token: session.accessToken })
    const current = (list.body.sessions as { current: boolean; userAgent: string }[]).find(
      (item) => item.current,
    )
    expect(current?.userAgent).toBe(IPHONE_SAFARI)
  })
})
