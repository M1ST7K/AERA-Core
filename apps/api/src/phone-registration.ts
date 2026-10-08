import { AuthError, normalizeEmail, normalizePhone, type AuthService } from '@aera/auth'
import type { Hono } from 'hono'
import { clientLabel, HttpError, jsonObject, stringField, type Env } from './http'
import { RateLimiter } from './rate-limit'

export function registerPhoneRegistrationRoutes(
  app: Hono<Env>,
  options: { auth: AuthService; now?: () => Date },
): void {
  const now = options.now ?? (() => new Date())
  const registrationByEmail = new RateLimiter(now, 5, 15 * 60_000)
  const registrationByPhone = new RateLimiter(now, 5, 15 * 60_000)
  const registrationGlobal = new RateLimiter(now, 30, 5 * 60_000, 1)
  const resendByEmail = new RateLimiter(now, 4, 15 * 60_000)
  const resendGlobal = new RateLimiter(now, 80, 5 * 60_000, 1)
  const verifyByEmail = new RateLimiter(now, 10, 15 * 60_000)
  const verifyGlobal = new RateLimiter(now, 300, 5 * 60_000, 1)

  app.post('/auth/phone-registration/register', async (c) => {
    const body = await jsonObject(c)
    const email = stringField(body, 'email', { max: 254 })!
    const phone = stringField(body, 'phone', { max: 16 })!
    const phoneKey = normalizePhone(phone)
    if (
      !registrationGlobal.allow('all') ||
      !registrationByEmail.allow(normalizeEmail(email)) ||
      !registrationByPhone.allow(phoneKey)
    )
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')

    let registration: Awaited<ReturnType<AuthService['registerPhone']>>
    try {
      registration = await options.auth.registerPhone(
        {
          email,
          phone: phoneKey,
          password: stringField(body, 'password', { max: 256 })!,
          displayName: stringField(body, 'displayName', { max: 120 })!,
        },
        clientLabel(c),
      )
    } catch (error) {
      // A public registration endpoint must not reveal that the email belongs to a pending
      // phone account just because the recovery password was wrong.
      if (error instanceof AuthError && error.code === 'INVALID_CREDENTIALS')
        throw new HttpError(400, 'REGISTRATION_FAILED', 'errors.auth.REGISTRATION_FAILED')
      throw error
    }

    const { user, session } = registration
    await options.auth.logout({
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
    })
    return c.json(
      {
        user: { id: user.id, email: user.email, displayName: user.displayName },
        verificationRequired: true as const,
      },
      201,
    )
  })

  app.post('/auth/phone-registration/verify', async (c) => {
    const body = await jsonObject(c)
    const email = stringField(body, 'email', { max: 254 })!
    const code = stringField(body, 'code', { max: 8 })!
    const key = normalizeEmail(email)
    if (!verifyGlobal.allow('all') || !verifyByEmail.allow(key))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const user = await options.auth.verifyPhone(email, code)
    return c.json({ verified: true as const, email: user.email })
  })

  app.post('/auth/phone-registration/resend', async (c) => {
    const body = await jsonObject(c)
    const email = stringField(body, 'email', { max: 254 })!
    const key = normalizeEmail(email)
    if (!resendGlobal.allow('all') || !resendByEmail.allow(key))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')

    try {
      await options.auth.resendPhoneVerification(email)
    } catch (error) {
      // Keep resend enumeration-safe. Registration itself still reports an initial delivery error.
      if (
        error instanceof AuthError &&
        (error.code === 'PHONE_DELIVERY_FAILED' || error.code === 'PHONE_VERIFICATION_UNAVAILABLE')
      ) {
        console.error('[api] phone verification resend delivery failed')
      } else {
        throw error
      }
    }
    return c.json({ accepted: true as const }, 202)
  })
}
