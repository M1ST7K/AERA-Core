import { describe, expect, it } from 'vitest'
import { MemoryAuthStore } from './memory'
import { hashPassword, verifyPassword } from './password'
import { AuthService, hashToken, PasswordIdentityProvider, type VerificationEmail } from './service'
import { AuthError, type AuthErrorCode } from './types'

const FAST = { N: 2 ** 10, r: 8, p: 1 }

function setup(options: { registrationOpen?: boolean } = {}) {
  let now = new Date('2026-09-24T10:00:00.000Z')
  let latestVerification: VerificationEmail | null = null
  const clock = { now: () => now, advance: (ms: number) => (now = new Date(now.getTime() + ms)) }
  const store = new MemoryAuthStore()
  const identity = new PasswordIdentityProvider(store, { now: clock.now, scrypt: FAST })
  const verificationMailer = {
    sendVerification: async (input: VerificationEmail) => {
      latestVerification = input
    },
  }
  const make = () =>
    new AuthService(identity, store, {
      now: clock.now,
      registrationOpen: options.registrationOpen ?? true,
      verificationMailer,
    })
  const verifyLatest = async (auth: AuthService) => {
    if (!latestVerification) throw new Error('verification email was not sent')
    return auth.verifyEmail(latestVerification.token)
  }
  return {
    store,
    clock,
    auth: make(),
    make,
    verifyLatest,
    latestVerification: () => latestVerification,
  }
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

async function registerVerified(ctx: ReturnType<typeof setup>) {
  const registered = await ctx.auth.register(OWNER, 'desktop')
  await ctx.verifyLatest(ctx.auth)
  // Registration tokens are permanently revoked at verification; use password/2FA login.
  return ctx.auth.login({ email: OWNER.email, password: OWNER.password }, 'desktop')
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
  it('requires email verification before access, refresh or password login', async () => {
    const ctx = setup()
    const { user, session } = await ctx.auth.register(OWNER, 'desktop')
    expect(user.email).toBe('owner@example.com')
    expect(user.emailVerifiedAt).toBeNull()
    await expectAuthError(ctx.auth.resolveAccess(session.accessToken), 'EMAIL_NOT_VERIFIED')
    await expectAuthError(ctx.auth.refresh(session.refreshToken), 'EMAIL_NOT_VERIFIED')
    await expectAuthError(
      ctx.auth.login({ email: OWNER.email, password: OWNER.password }, 'desktop'),
      'EMAIL_NOT_VERIFIED',
    )

    const verified = await ctx.verifyLatest(ctx.auth)
    expect(verified.emailVerifiedAt).toBe(ctx.clock.now().toISOString())
    await expectAuthError(ctx.auth.resolveAccess(session.accessToken), 'SESSION_REVOKED')
    await expectAuthError(ctx.auth.refresh(session.refreshToken), 'SESSION_REVOKED')
    const login = await ctx.auth.login(
      { email: 'OWNER@example.com', password: OWNER.password },
      'desktop',
    )
    expect(login.user.id).toBe(user.id)
    expect((await ctx.auth.resolveAccess(login.session.accessToken)).userId).toBe(user.id)
  })

  it('an immediate verification callback cannot leave an active registration token', async () => {
    const store = new MemoryAuthStore()
    const identity = new PasswordIdentityProvider(store, { scrypt: FAST })
    let auth: AuthService
    auth = new AuthService(identity, store, {
      registrationOpen: true,
      verificationMailer: {
        sendVerification: async (mail) => { await auth.verifyEmail(mail.token) },
      },
    })
    const { session } = await auth.register(OWNER, 'website')
    await expectAuthError(auth.resolveAccess(session.accessToken), 'SESSION_REVOKED')
    await expectAuthError(auth.refresh(session.refreshToken), 'SESSION_REVOKED')
    const login = await auth.login({ email: OWNER.email, password: OWNER.password }, 'website')
    expect((await auth.resolveAccess(login.session.accessToken)).userId).toBe(login.user.id)
  })

  it('uses one-time expiring verification tokens and replaces them on resend', async () => {
    const ctx = setup()
    await ctx.auth.register(OWNER, 'desktop')
    const first = ctx.latestVerification()!
    ctx.clock.advance(60_001)
    await ctx.auth.resendVerification(OWNER.email)
    const second = ctx.latestVerification()!
    expect(second.token).not.toBe(first.token)
    await expectAuthError(ctx.auth.verifyEmail(first.token), 'INVALID_VERIFICATION_TOKEN')
    await ctx.verifyLatest(ctx.auth)
    await expectAuthError(ctx.auth.verifyEmail(second.token), 'INVALID_VERIFICATION_TOKEN')
  })

  it('rejects expired verification tokens', async () => {
    const ctx = setup()
    await ctx.auth.register(OWNER, 'desktop')
    const token = ctx.latestVerification()!.token
    ctx.clock.advance(86_400_001)
    await expectAuthError(ctx.auth.verifyEmail(token), 'INVALID_VERIFICATION_TOKEN')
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

  it('access tokens are short-lived; an expired one asks for a refresh', async () => {
    const ctx = setup()
    const { session } = await registerVerified(ctx)
    ctx.clock.advance(15 * 60_000)
    await expectAuthError(ctx.auth.resolveAccess(session.accessToken), 'ACCESS_TOKEN_EXPIRED')
    const refreshed = await ctx.auth.refresh(session.refreshToken)
    expect((await ctx.auth.resolveAccess(refreshed.accessToken)).sessionId).toBe(session.sessionId)
    await expectAuthError(ctx.auth.resolveAccess(session.accessToken), 'UNAUTHENTICATED')
  })

  it('an expired session needs a new login', async () => {
    const ctx = setup()
    const { session } = await registerVerified(ctx)
    ctx.clock.advance(31 * 86_400_000)
    await expectAuthError(ctx.auth.refresh(session.refreshToken), 'SESSION_EXPIRED')
    await expectAuthError(ctx.auth.resolveAccess(session.accessToken), 'SESSION_EXPIRED')
  })

  it('refreshing cannot extend a session past its absolute lifetime', async () => {
    const ctx = setup()
    let { session } = await registerVerified(ctx)
    for (let day = 0; day < 80; day += 20) {
      ctx.clock.advance(20 * 86_400_000)
      session = await ctx.auth.refresh(session.refreshToken)
    }
    expect(Date.parse(session.refreshExpiresAt)).toBeLessThanOrEqual(
      Date.parse('2026-09-24T10:00:00.000Z') + 90 * 86_400_000,
    )
    ctx.clock.advance(20 * 86_400_000)
    await expectAuthError(ctx.auth.refresh(session.refreshToken), 'SESSION_EXPIRED')
  })

  it('refresh tokens rotate; replaying an old one revokes the whole session', async () => {
    const ctx = setup()
    const { session } = await registerVerified(ctx)
    const next = await ctx.auth.refresh(session.refreshToken)
    expect(next.refreshToken).not.toBe(session.refreshToken)
    await expectAuthError(ctx.auth.refresh(session.refreshToken), 'REFRESH_TOKEN_REUSED')
    await expectAuthError(ctx.auth.resolveAccess(next.accessToken), 'SESSION_REVOKED')
    await expectAuthError(ctx.auth.refresh(next.refreshToken), 'SESSION_REVOKED')
  })

  it('logout revokes the session for both tokens', async () => {
    const ctx = setup()
    const { session } = await registerVerified(ctx)
    await ctx.auth.logout({ accessToken: session.accessToken })
    await expectAuthError(ctx.auth.resolveAccess(session.accessToken), 'SESSION_REVOKED')
    await expectAuthError(ctx.auth.refresh(session.refreshToken), 'SESSION_REVOKED')
    await ctx.auth.logout({ refreshToken: 'art_unknown' })
  })

  it('logout with pre-rotation tokens revokes the live rotated session', async () => {
    const ctx = setup()
    const { session } = await registerVerified(ctx)
    const rotated = await ctx.auth.refresh(session.refreshToken)
    // Unknown credentials remain harmless and do not revoke unrelated sessions.
    await ctx.auth.logout({ accessToken: 'aat_unknown', refreshToken: 'art_unknown' })
    expect((await ctx.auth.resolveAccess(rotated.accessToken)).sessionId).toBe(session.sessionId)
    // The browser sent logout concurrently with an already successful refresh.
    await ctx.auth.logout({ accessToken: session.accessToken, refreshToken: session.refreshToken })
    await expectAuthError(ctx.auth.resolveAccess(rotated.accessToken), 'SESSION_REVOKED')
    await expectAuthError(ctx.auth.refresh(rotated.refreshToken), 'SESSION_REVOKED')
  })

  it('a restarted service restores the session from the persisted refresh token', async () => {
    const ctx = setup()
    const { user, session } = await registerVerified(ctx)
    const restarted = ctx.make()
    const restored = await restarted.refresh(session.refreshToken)
    expect((await restarted.resolveAccess(restored.accessToken)).userId).toBe(user.id)
  })

  it('disabling an account revokes access, refresh and future password login', async () => {
    const ctx = setup()
    const { user, session } = await registerVerified(ctx)
    await ctx.auth.disableUser(user.id)
    expect((await ctx.store.getUser(user.id))?.disabledAt).toBeTruthy()
    await expectAuthError(ctx.auth.resolveAccess(session.accessToken), 'ACCOUNT_DISABLED')
    await expectAuthError(ctx.auth.refresh(session.refreshToken), 'ACCOUNT_DISABLED')
    await expectAuthError(
      ctx.auth.login({ email: OWNER.email, password: OWNER.password }, 'desktop'),
      'INVALID_CREDENTIALS',
    )
  })

  it('concurrent refreshes of one token let exactly one win', async () => {
    const ctx = setup()
    const { session } = await registerVerified(ctx)
    const results = await Promise.allSettled([
      ctx.auth.refresh(session.refreshToken),
      ctx.auth.refresh(session.refreshToken),
    ])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
  })

  it('persists only token hashes', async () => {
    const ctx = setup()
    const { session } = await ctx.auth.register(OWNER, 'desktop')
    const verification = ctx.latestVerification()!
    const challenge = await ctx.store.getEmailVerificationChallenge(session.userId)
    expect(challenge?.tokenHash).toBe(hashToken(verification.token))
    expect(JSON.stringify(challenge)).not.toContain(verification.token)
    const stored = JSON.stringify(
      await ctx.store.findSessionByAccessHash(hashToken(session.accessToken)),
    )
    expect(stored).toContain(session.sessionId)
    expect(stored).not.toContain(session.accessToken)
    expect(stored).not.toContain(session.refreshToken)
  })
})
