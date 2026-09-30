import { describe, expect, it } from 'vitest'
import { MemoryAuthDelivery, MemoryAuthStore } from './memory'
import { hashPassword, verifyPassword } from './password'
import { AuthService, hashToken, PasswordIdentityProvider } from './service'
import { AuthError, type AuthErrorCode } from './types'

const FAST = { N: 2 ** 10, r: 8, p: 1 }

function setup(options: { registrationOpen?: boolean } = {}) {
  let now = new Date('2026-09-24T10:00:00.000Z')
  const clock = { now: () => now, advance: (ms: number) => (now = new Date(now.getTime() + ms)) }
  const store = new MemoryAuthStore()
  const delivery = new MemoryAuthDelivery()
  const identity = new PasswordIdentityProvider(store, { now: clock.now, scrypt: FAST })
  const make = () =>
    new AuthService(identity, store, {
      now: clock.now,
      registrationOpen: options.registrationOpen ?? true,
      delivery,
    })
  return { store, delivery, clock, auth: make(), make }
}

async function expectAuthError(promise: Promise<unknown>, code: AuthErrorCode) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(AuthError)
  expect((error as AuthError).code).toBe(code)
}

const OWNER = {
  email: 'Owner@Example.com ',
  password: 'correct horse battery',
  displayName: 'Owner',
}

describe('password hashing', () => {
  it('stores a salted scrypt hash and verifies only the right password', async () => {
    const hash = await hashPassword('s3cret-password', FAST)
    expect(hash).toMatch(/^scrypt\$1024\$8\$1\$/)
    expect(hash).not.toContain('s3cret')
    expect(await verifyPassword('s3cret-password', hash)).toBe(true)
    expect(await verifyPassword('s3cret-passwort', hash)).toBe(false)
    expect(await hashPassword('s3cret-password', FAST)).not.toBe(hash)
  })
})

describe('auth service', () => {
  it('registers, then logs in with normalized email; wrong password fails', async () => {
    const { auth } = setup()
    const { user, session } = await auth.register(OWNER, 'desktop')
    expect(user.email).toBe('owner@example.com')
    expect(await auth.resolveAccess(session.accessToken)).toEqual({
      userId: user.id,
      sessionId: session.sessionId,
      emailVerified: false,
    })
    const login = await auth.login(
      { email: 'OWNER@example.com', password: OWNER.password },
      'desktop',
    )
    expect(login.user.id).toBe(user.id)
    await expectAuthError(
      auth.login({ email: OWNER.email, password: 'wrong password!' }, 'desktop'),
      'INVALID_CREDENTIALS',
    )
    await expectAuthError(
      auth.login({ email: 'nobody@example.com', password: OWNER.password }, 'desktop'),
      'INVALID_CREDENTIALS',
    )
  })

  it('rejects duplicate emails, weak passwords and closed registration', async () => {
    const { auth } = setup()
    await auth.register(OWNER, 'desktop')
    await expectAuthError(
      auth.register({ ...OWNER, email: 'owner@EXAMPLE.com' }, 'd'),
      'EMAIL_TAKEN',
    )
    await expectAuthError(
      auth.register({ ...OWNER, email: 'b@example.com', password: 'short' }, 'd'),
      'WEAK_PASSWORD',
    )
    await expectAuthError(auth.register({ ...OWNER, email: 'not-an-email' }, 'd'), 'INVALID_EMAIL')
    await expectAuthError(
      setup({ registrationOpen: false }).auth.register(OWNER, 'd'),
      'REGISTRATION_CLOSED',
    )
  })

  it('issues a one-time email verification token and audits the lifecycle', async () => {
    const { auth, store, delivery } = setup()
    const { user } = await auth.register(OWNER, 'web')
    expect(user.emailVerifiedAt).toBeNull()
    expect(delivery.verification).toHaveLength(1)

    const token = delivery.verification[0]!.token
    const verified = await auth.verifyEmail(token, 'web')
    expect(verified.emailVerifiedAt).toBeTruthy()
    await expectAuthError(auth.verifyEmail(token, 'web'), 'EMAIL_VERIFICATION_INVALID')

    expect(store.listAuthAudit().map((event) => event.action)).toEqual([
      'USER_REGISTERED',
      'EMAIL_VERIFICATION_REQUESTED',
      'EMAIL_VERIFIED',
    ])
  })

  it('updates profile preferences without changing login identity', async () => {
    const { auth } = setup()
    const { user } = await auth.register(OWNER, 'desktop')
    const updated = await auth.updateProfile(
      user.id,
      {
        firstName: 'Max',
        lastName: 'Banker',
        locale: 'ru-RU',
        timezone: 'Europe/Helsinki',
      },
      'desktop',
    )
    expect(updated).toMatchObject({
      email: 'owner@example.com',
      firstName: 'Max',
      lastName: 'Banker',
      displayName: 'Max Banker',
      locale: 'ru-RU',
      timezone: 'Europe/Helsinki',
    })
    expect(
      (
        await auth.login(
          { email: 'owner@example.com', password: OWNER.password },
          'desktop-2',
        )
      ).user.id,
    ).toBe(user.id)
  })

  it('changes email only after new-address verification and revokes old sessions', async () => {
    const { auth, delivery } = setup()
    const { user, session } = await auth.register(OWNER, 'desktop')
    await auth.verifyEmail(delivery.verification[0]!.token, 'web')

    expect(await auth.requestEmailChange(user.id, 'NEW@example.com', 'desktop')).toBe('sent')
    expect(delivery.emailChange).toHaveLength(1)
    expect(delivery.emailChange[0]?.email).toBe('new@example.com')

    await expectAuthError(
      auth.login({ email: 'new@example.com', password: OWNER.password }, 'desktop'),
      'INVALID_CREDENTIALS',
    )

    const changed = await auth.confirmEmailChange(delivery.emailChange[0]!.token, 'web')
    expect(changed.email).toBe('new@example.com')
    expect(changed.emailVerifiedAt).toBeTruthy()
    await expectAuthError(auth.resolveAccess(session.accessToken), 'SESSION_REVOKED')
    await expectAuthError(
      auth.login({ email: 'owner@example.com', password: OWNER.password }, 'desktop'),
      'INVALID_CREDENTIALS',
    )
    expect(
      (
        await auth.login(
          { email: 'new@example.com', password: OWNER.password },
          'desktop-new',
        )
      ).user.id,
    ).toBe(user.id)
  })

  it('changes password after verifying the current password and revokes only other sessions', async () => {
    const { auth } = setup()
    const { user, session: current } = await auth.register(OWNER, 'desktop-current')
    const other = await auth.login(
      { email: OWNER.email, password: OWNER.password },
      'desktop-other',
    )

    await expectAuthError(
      auth.changePassword(
        user.id,
        current.sessionId,
        'wrong current password',
        'a secure replacement password',
        'desktop-current',
      ),
      'INVALID_CREDENTIALS',
    )

    await auth.changePassword(
      user.id,
      current.sessionId,
      OWNER.password,
      'a secure replacement password',
      'desktop-current',
    )
    expect((await auth.resolveAccess(current.accessToken)).userId).toBe(user.id)
    await expectAuthError(auth.resolveAccess(other.session.accessToken), 'SESSION_REVOKED')
    await expectAuthError(
      auth.login({ email: user.email, password: OWNER.password }, 'desktop'),
      'INVALID_CREDENTIALS',
    )
    expect(
      (
        await auth.login(
          { email: user.email, password: 'a secure replacement password' },
          'desktop',
        )
      ).user.id,
    ).toBe(user.id)
  })

  it('password reset is one-time and revokes all existing sessions', async () => {
    const { auth, delivery } = setup()
    const { user, session: first } = await auth.register(OWNER, 'desktop-a')
    const second = await auth.login(
      { email: OWNER.email, password: OWNER.password },
      'desktop-b',
    )
    expect(await auth.requestPasswordReset(user.email, 'web')).toBe('sent')
    const token = delivery.passwordReset[0]!.token

    await auth.confirmPasswordReset(token, 'a brand new long password', 'web')
    await expectAuthError(auth.resolveAccess(first.accessToken), 'SESSION_REVOKED')
    await expectAuthError(auth.resolveAccess(second.session.accessToken), 'SESSION_REVOKED')
    await expectAuthError(
      auth.confirmPasswordReset(token, 'another long password', 'web'),
      'PASSWORD_RESET_INVALID',
    )

    await expectAuthError(
      auth.login({ email: user.email, password: OWNER.password }, 'desktop'),
      'INVALID_CREDENTIALS',
    )
    expect(
      (
        await auth.login(
          { email: user.email, password: 'a brand new long password' },
          'desktop',
        )
      ).user.id,
    ).toBe(user.id)
  })

  it('lists and selectively revokes device sessions without exposing token material', async () => {
    const { auth } = setup()
    const { user, session: first } = await auth.register(OWNER, {
      client: 'desktop/1',
      deviceId: 'device-windows',
      userAgent: 'AERA Desktop',
    })
    const second = await auth.login(
      { email: OWNER.email, password: OWNER.password },
      {
        client: 'web/safari',
        deviceId: 'device-iphone',
        userAgent: 'Mobile Safari',
      },
    )
    const sessions = await auth.listSessions(user.id)
    expect(sessions.map((item) => item.deviceId).sort()).toEqual([
      'device-iphone',
      'device-windows',
    ])
    expect(JSON.stringify(sessions)).not.toContain(first.refreshToken)
    await auth.revokeSession(user.id, second.session.sessionId, 'web')
    await expectAuthError(auth.resolveAccess(second.session.accessToken), 'SESSION_REVOKED')
    expect((await auth.resolveAccess(first.accessToken)).userId).toBe(user.id)
  })

  it('access tokens are short-lived; an expired one asks for a refresh', async () => {
    const { auth, clock } = setup()
    const { session } = await auth.register(OWNER, 'desktop')
    clock.advance(15 * 60_000)
    await expectAuthError(auth.resolveAccess(session.accessToken), 'ACCESS_TOKEN_EXPIRED')
    const refreshed = await auth.refresh(session.refreshToken)
    expect((await auth.resolveAccess(refreshed.accessToken)).sessionId).toBe(session.sessionId)
    await expectAuthError(auth.resolveAccess(session.accessToken), 'UNAUTHENTICATED')
  })

  it('an expired session needs a new login', async () => {
    const { auth, clock } = setup()
    const { session } = await auth.register(OWNER, 'desktop')
    clock.advance(31 * 86_400_000)
    await expectAuthError(auth.refresh(session.refreshToken), 'SESSION_EXPIRED')
    await expectAuthError(auth.resolveAccess(session.accessToken), 'SESSION_EXPIRED')
  })

  it('refreshing cannot extend a session past its absolute lifetime', async () => {
    const { auth, clock } = setup()
    let { session } = await auth.register(OWNER, 'desktop')
    for (let day = 0; day < 80; day += 20) {
      clock.advance(20 * 86_400_000)
      session = await auth.refresh(session.refreshToken)
    }
    expect(Date.parse(session.refreshExpiresAt)).toBeLessThanOrEqual(
      Date.parse('2026-09-24T10:00:00.000Z') + 90 * 86_400_000,
    )
    clock.advance(20 * 86_400_000)
    await expectAuthError(auth.refresh(session.refreshToken), 'SESSION_EXPIRED')
  })

  it('refresh tokens rotate; replaying an old one revokes the whole session', async () => {
    const { auth } = setup()
    const { session } = await auth.register(OWNER, 'desktop')
    const next = await auth.refresh(session.refreshToken)
    expect(next.refreshToken).not.toBe(session.refreshToken)
    await expectAuthError(auth.refresh(session.refreshToken), 'REFRESH_TOKEN_REUSED')
    await expectAuthError(auth.resolveAccess(next.accessToken), 'SESSION_REVOKED')
    await expectAuthError(auth.refresh(next.refreshToken), 'SESSION_REVOKED')
  })

  it('logout revokes the session for both tokens', async () => {
    const { auth } = setup()
    const { session } = await auth.register(OWNER, 'desktop')
    await auth.logout({ accessToken: session.accessToken })
    await expectAuthError(auth.resolveAccess(session.accessToken), 'SESSION_REVOKED')
    await expectAuthError(auth.refresh(session.refreshToken), 'SESSION_REVOKED')
    await auth.logout({ refreshToken: 'art_unknown' })
  })

  it('a restarted service restores the session from the persisted refresh token', async () => {
    const { auth, make } = setup()
    const { user, session } = await auth.register(OWNER, 'desktop')
    const restarted = make()
    const restored = await restarted.refresh(session.refreshToken)
    expect((await restarted.resolveAccess(restored.accessToken)).userId).toBe(user.id)
  })

  it('disabling an account revokes access, refresh and future password login', async () => {
    const { auth, store } = setup()
    const { user, session } = await auth.register(OWNER, 'desktop')
    await auth.disableUser(user.id)
    expect((await store.getUser(user.id))?.disabledAt).toBeTruthy()
    await expectAuthError(auth.resolveAccess(session.accessToken), 'ACCOUNT_DISABLED')
    await expectAuthError(auth.refresh(session.refreshToken), 'ACCOUNT_DISABLED')
    await expectAuthError(
      auth.login({ email: OWNER.email, password: OWNER.password }, 'desktop'),
      'INVALID_CREDENTIALS',
    )
  })

  it('concurrent refreshes of one token let exactly one win', async () => {
    const { auth } = setup()
    const { session } = await auth.register(OWNER, 'desktop')
    const results = await Promise.allSettled([
      auth.refresh(session.refreshToken),
      auth.refresh(session.refreshToken),
    ])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
  })

  it('persists only token hashes', async () => {
    const { auth, store } = setup()
    const { session } = await auth.register(OWNER, 'desktop')
    const stored = JSON.stringify(
      await store.findSessionByAccessHash(hashToken(session.accessToken)),
    )
    expect(stored).toContain(session.sessionId)
    expect(stored).not.toContain(session.accessToken)
    expect(stored).not.toContain(session.refreshToken)
  })
})
