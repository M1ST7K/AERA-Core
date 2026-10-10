import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { MemoryAuthStore } from './memory'
import { PasswordIdentityProvider, AuthService } from './service'
import {
  DesktopAuthorizationError,
  DesktopAuthorizationService,
  MemoryDesktopAuthorizationRepository,
  validateDesktopRedirectUri,
} from './desktop-pkce'

const NOW = new Date('2026-10-05T10:00:00.000Z')
const FAST_SCRYPT = { N: 2 ** 10, r: 8, p: 1 }
const VERIFIER = 'v'.repeat(43)
const OTHER_VERIFIER = 'x'.repeat(43)
const CHALLENGE = createHash('sha256').update(VERIFIER, 'ascii').digest('base64url')
const STATE = 's'.repeat(32)
const REDIRECT = 'http://127.0.0.1:49152/callback'

async function fixture() {
  const store = new MemoryAuthStore()
  const identity = new PasswordIdentityProvider(store, {
    now: () => NOW,
    scrypt: FAST_SCRYPT,
  })
  const user = await identity.register({
    email: 'desktop@example.com',
    password: 'correct horse battery staple',
    firstName: 'Desktop',
  })
  const auth = new AuthService(identity, store, {
    now: () => NOW,
    registrationOpen: true,
    accessTtlMs: 60_000,
    refreshTtlMs: 3_600_000,
    absoluteTtlMs: 3_600_000,
  })
  const service = new DesktopAuthorizationService(
    auth,
    new MemoryDesktopAuthorizationRepository(),
    { now: () => NOW },
  )
  return { service, store, user }
}

const browserContext = {
  client: 'browser/desktop-auth',
  ipHash: 'ip_hash',
  userAgent: 'test-browser',
  requestId: 'req_browser',
}

const desktopContext = {
  client: 'desktop/test',
  deviceId: 'device_test',
  ipHash: 'desktop_ip_hash',
  userAgent: 'AERA Desktop Test',
  requestId: 'req_desktop',
}

describe('Desktop PKCE authorization', () => {
  it('never lets a wrong verifier consume a valid one-time authorization code', async () => {
    const { service, user } = await fixture()
    const granted = await service.authorizePassword(
      {
        email: user.email,
        password: 'correct horse battery staple',
        codeChallenge: CHALLENGE,
        redirectUri: REDIRECT,
        state: STATE,
      },
      browserContext,
    )

    await expect(
      service.exchange(
        { code: granted.code, codeVerifier: OTHER_VERIFIER, redirectUri: REDIRECT },
        desktopContext,
      ),
    ).rejects.toMatchObject({ code: 'AUTHORIZATION_CODE_INVALID' })

    const session = await service.exchange(
      { code: granted.code, codeVerifier: VERIFIER, redirectUri: REDIRECT },
      desktopContext,
    )
    expect(session.userId).toBe(user.id)

    await expect(
      service.exchange(
        { code: granted.code, codeVerifier: VERIFIER, redirectUri: REDIRECT },
        desktopContext,
      ),
    ).rejects.toMatchObject({ code: 'AUTHORIZATION_CODE_INVALID' })
  })

  it('binds the code to the exact loopback redirect URI', async () => {
    const { service, user } = await fixture()
    const granted = await service.authorizePassword(
      {
        email: user.email,
        password: 'correct horse battery staple',
        codeChallenge: CHALLENGE,
        redirectUri: REDIRECT,
        state: STATE,
      },
      browserContext,
    )

    await expect(
      service.exchange(
        {
          code: granted.code,
          codeVerifier: VERIFIER,
          redirectUri: 'http://127.0.0.1:49153/callback',
        },
        desktopContext,
      ),
    ).rejects.toBeInstanceOf(DesktopAuthorizationError)

    expect(
      (
        await service.exchange(
          { code: granted.code, codeVerifier: VERIFIER, redirectUri: REDIRECT },
          desktopContext,
        )
      ).userId,
    ).toBe(user.id)
  })

  it('rejects non-loopback, privileged-port and decorated redirect URIs', () => {
    for (const value of [
      'https://attacker.example/callback',
      'http://localhost:49152/callback',
      'http://127.0.0.1:80/callback',
      'http://127.0.0.1:49152/callback?next=https://evil.example',
      'http://user@127.0.0.1:49152/callback',
    ]) {
      expect(() => validateDesktopRedirectUri(value), value).toThrow(DesktopAuthorizationError)
    }
  })

  it('audits failed authorization without storing the raw email address', async () => {
    const { service, store } = await fixture()
    await expect(
      service.authorizePassword(
        {
          email: 'desktop@example.com',
          password: 'wrong password',
          codeChallenge: CHALLENGE,
          redirectUri: REDIRECT,
          state: STATE,
        },
        browserContext,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' })

    const events = await store.listAuthAudit()
    expect(events).toHaveLength(1)
    expect(events[0]?.action).toBe('DESKTOP_AUTHORIZATION_FAILED')
    expect(events[0]?.targetType).toBe('email_hash')
    expect(events[0]?.targetId).not.toContain('desktop@example.com')
  })
})
