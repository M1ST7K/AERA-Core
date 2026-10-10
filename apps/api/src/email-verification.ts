import { AuthError, normalizeEmail, type AuthService } from '@aera/auth'
import type { Hono } from 'hono'
import { bearer, HttpError, jsonObject, stringField, type Env } from './http'
import { RateLimiter } from './rate-limit'

export function registerEmailVerificationRoutes(
  app: Hono<Env>,
  options: { auth: AuthService; now?: () => Date },
): void {
  const now = options.now ?? (() => new Date())
  const resendByEmail = new RateLimiter(now, 4, 15 * 60_000)
  const resendGlobal = new RateLimiter(now, 80, 5 * 60_000, 1)
  const verifyByEmail = new RateLimiter(now, 8, 10 * 60_000)
  const verifyGlobal = new RateLimiter(now, 300, 5 * 60_000, 1)

  app.post('/auth/email-verification/verify', async (c) => {
    if (!verifyGlobal.allow('all')) throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const body = await jsonObject(c)

    if (typeof body.email === 'string' || typeof body.code === 'string') {
      const email = stringField(body, 'email', { max: 254 })!
      const code = stringField(body, 'code', { max: 6 })!
      const key = normalizeEmail(email)
      if (!/^\d{6}$/.test(code))
        throw new HttpError(
          400,
          'INVALID_VERIFICATION_TOKEN',
          'errors.auth.INVALID_VERIFICATION_TOKEN',
        )
      if (!verifyByEmail.allow(key)) throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
      const user = await options.auth.verifyEmailCode(email, code)
      return c.json({ verified: true as const, email: user.email })
    }

    // Compatibility path for one-time links issued before the six-digit code rollout.
    const token = stringField(body, 'token', { max: 512 })!
    const user = await options.auth.verifyEmail(token)
    return c.json({ verified: true as const, email: user.email })
  })

  app.post('/auth/email-verification/resend', async (c) => {
    const body = await jsonObject(c)
    const email = stringField(body, 'email', { max: 254 })!
    const key = normalizeEmail(email)
    if (!resendGlobal.allow('all') || !resendByEmail.allow(key))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')

    try {
      await options.auth.resendVerification(email)
    } catch (error) {
      // Do not turn mail-provider health into an account-enumeration oracle. Registration exposes
      // delivery failure directly; resend deliberately returns the same response for every email.
      if (error instanceof AuthError && error.code === 'EMAIL_DELIVERY_FAILED') {
        console.error('[api] verification resend delivery failed')
      } else {
        throw error
      }
    }
    return c.json({ accepted: true as const }, 202)
  })

  app.get('/auth/sessions', async (c) => {
    const resolved = await options.auth.resolveAccess(bearer(c.req.header('authorization')))
    const at = now().toISOString()
    const sessions = (await options.auth.store.listSessions(resolved.userId))
      .filter((session) => !session.revokedAt && session.refreshExpiresAt > at)
      .map((session) => ({
        id: session.id,
        client: session.client,
        deviceId: session.deviceId ?? null,
        userAgent: session.userAgent ?? null,
        createdAt: session.createdAt,
        lastUsedAt: session.lastUsedAt,
        expiresAt: session.refreshExpiresAt,
        current: session.id === resolved.sessionId,
      }))
    return c.json({ sessions })
  })

  app.delete('/auth/sessions/:sessionId', async (c) => {
    const resolved = await options.auth.resolveAccess(bearer(c.req.header('authorization')))
    const sessionId = c.req.param('sessionId')
    if (!sessionId || sessionId.length > 128) throw new AuthError('SESSION_NOT_FOUND')
    const target = await options.auth.store.getSession(sessionId)
    // Deliberately hide whether a session exists when it belongs to another account.
    if (!target || target.userId !== resolved.userId) throw new AuthError('SESSION_NOT_FOUND')
    await options.auth.store.revokeSession(sessionId, now().toISOString(), 'user_revoked')
    return c.body(null, 204)
  })
}
