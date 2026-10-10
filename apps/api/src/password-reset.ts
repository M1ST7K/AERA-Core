import {
  confirmPasswordReset,
  normalizeEmail,
  requestPasswordReset,
  type AuthService,
  type PasswordResetMailer,
} from '@aera/auth'
import type { Hono } from 'hono'
import { HttpError, jsonObject, stringField, type Env } from './http'
import { RateLimiter } from './rate-limit'

/** Enumeration-safe public password recovery endpoints. */
export function registerPasswordResetRoutes(
  app: Hono<Env>,
  options: { auth: AuthService; mailer?: PasswordResetMailer; now?: () => Date },
): void {
  const now = options.now ?? (() => new Date())
  const requestByEmail = new RateLimiter(now, 4, 30 * 60_000)
  const requestGlobal = new RateLimiter(now, 80, 5 * 60_000, 1)
  const confirmByToken = new RateLimiter(now, 8, 15 * 60_000)
  const confirmGlobal = new RateLimiter(now, 200, 5 * 60_000, 1)

  app.post('/auth/password-reset/request', async (c) => {
    const body = await jsonObject(c)
    const email = stringField(body, 'email', { max: 254 })!
    const key = normalizeEmail(email)
    // Rate limiting is intentionally the same for known and unknown accounts.
    if (!requestGlobal.allow('all') || !requestByEmail.allow(key))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    await requestPasswordReset(options.auth.store, email, {
      now,
      ...(options.mailer ? { mailer: options.mailer } : {}),
    })
    return c.json({ accepted: true as const }, 202)
  })

  app.post('/auth/password-reset/confirm', async (c) => {
    if (!confirmGlobal.allow('all')) throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const body = await jsonObject(c)
    const token = stringField(body, 'token', { max: 128 })!
    const password = stringField(body, 'password', { max: 256 })!
    if (!confirmByToken.allow(token)) throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    await confirmPasswordReset(options.auth.store, { token, password }, { now })
    return c.body(null, 204)
  })
}
