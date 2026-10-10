import { createHash } from 'node:crypto'
import type { AuthSessionDto } from '@aera/contracts'
import { describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

const NOW = new Date('2026-10-05T11:00:00.000Z')
const VERIFIER = 'v'.repeat(43)
const CHALLENGE = createHash('sha256').update(VERIFIER, 'ascii').digest('base64url')
const STATE = 's'.repeat(32)
const REDIRECT = 'http://127.0.0.1:49152/callback'

async function fixture() {
  const boot = await bootstrapDemoApi({
    now: () => NOW,
    corsOrigins: [],
    scrypt: { N: 2 ** 10, r: 8, p: 1 },
  })
  const user = await boot.auth.identity.register({
    email: 'desktop-browser@example.com',
    password: 'correct horse battery staple',
    firstName: 'Desktop',
  })
  return { boot, user }
}

describe('Desktop browser PKCE API', () => {
  it('returns only a one-time code to loopback and exchanges it for the Desktop session', async () => {
    const { boot, user } = await fixture()
    const query = new URLSearchParams({
      code_challenge: CHALLENGE,
      redirect_uri: REDIRECT,
      state: STATE,
    })
    const page = await boot.app.request(`/v1/auth/desktop/authorize?${query}`)
    expect(page.status).toBe(200)
    expect(page.headers.get('cache-control')).toContain('no-store')
    expect(page.headers.get('content-security-policy')).toContain("form-action 'self'")
    expect(await page.text()).toContain('Пароль не передаётся Desktop-клиенту')

    const form = new URLSearchParams({
      email: user.email,
      password: 'correct horse battery staple',
      code_challenge: CHALLENGE,
      redirect_uri: REDIRECT,
      state: STATE,
    })
    const authorization = await boot.app.request('/v1/auth/desktop/authorize', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-real-ip': '203.0.113.10',
      },
      body: form.toString(),
    })
    expect(authorization.status).toBe(303)
    expect(authorization.headers.get('set-cookie')).toBeNull()

    const location = authorization.headers.get('location')
    expect(location).toBeTruthy()
    const callback = new URL(location!)
    expect(`${callback.origin}${callback.pathname}`).toBe(REDIRECT)
    expect(callback.searchParams.get('state')).toBe(STATE)
    const code = callback.searchParams.get('code')
    expect(code).toMatch(/^dac_[A-Za-z0-9_-]+$/)

    const exchanged = await boot.app.request('/v1/auth/desktop/exchange', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-aera-client': 'desktop/test',
        'x-aera-device-id': 'desktop_device_test',
      },
      body: JSON.stringify({ code, codeVerifier: VERIFIER, redirectUri: REDIRECT }),
    })
    expect(exchanged.status).toBe(200)
    const session = (await exchanged.json()) as AuthSessionDto
    expect(session.user.id).toBe(user.id)
    expect(session.refreshToken).toMatch(/^art_/)

    const replay = await boot.app.request('/v1/auth/desktop/exchange', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-aera-client': 'desktop/test',
        'x-aera-device-id': 'desktop_device_test',
      },
      body: JSON.stringify({ code, codeVerifier: VERIFIER, redirectUri: REDIRECT }),
    })
    expect(replay.status).toBe(400)
  })

  it('never accepts a non-loopback redirect URI', async () => {
    const { boot } = await fixture()
    const query = new URLSearchParams({
      code_challenge: CHALLENGE,
      redirect_uri: 'https://attacker.example/callback',
      state: STATE,
    })
    const response = await boot.app.request(`/v1/auth/desktop/authorize?${query}`)
    expect(response.status).toBe(400)
  })
})
