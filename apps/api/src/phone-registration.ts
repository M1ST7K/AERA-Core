import { AuthError, normalizeEmail, normalizePhone, type AuthService } from '@aera/auth'
import type { Hono } from 'hono'
import { clientLabel, HttpError, jsonObject, stringField, type Env } from './http'
import { RateLimiter } from './rate-limit'

export type RegistrationLegalVersions = {
  termsVersion: string
  privacyPolicyVersion: string
}

function requiredVersion(body: Record<string, unknown>, key: string): string {
  const value = stringField(body, key, { max: 64 })!.trim()
  if (!value) throw new HttpError(400, 'INVALID_BODY', 'errors.invalidBody', { [key]: 'INVALID' })
  return value
}

export function registerPhoneRegistrationRoutes(
  app: Hono<Env>,
  options: {
    auth: AuthService
    now?: () => Date
    legalVersions?: RegistrationLegalVersions
  },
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
    if (!options.legalVersions)
      throw new HttpError(503, 'REGISTRATION_CLOSED', 'errors.auth.REGISTRATION_CLOSED')

    const email = stringField(body, 'email', { max: 254 })!
    const emailKey = normalizeEmail(email)
    const phone = stringField(body, 'phone', { max: 16 })!
    const phoneKey = normalizePhone(phone)
    if (
      !registrationGlobal.allow('all') ||
      !registrationByEmail.allow(emailKey) ||
      !registrationByPhone.allow(phoneKey)
    )
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')

    // Legal acceptance is recorded once, at first self-service account creation. A later
    // password-authenticated correction of the still-pending phone is recovery, not a new
    // agreement. This keeps the audit record honest and immutable instead of pretending that
    // correction implicitly accepted whatever document versions happen to be current later.
    const existing = await options.auth.store.findUserByEmail(emailKey)
    const hasExistingAcceptance = Boolean(existing?.registrationLegalAcceptance)

    if (!hasExistingAcceptance) {
      if (body['legalAccepted'] !== true)
        throw new HttpError(400, 'INVALID_BODY', 'errors.invalidBody', {
          legalAccepted: 'REQUIRED',
        })
      const requestedTermsVersion = requiredVersion(body, 'termsVersion')
      const requestedPrivacyPolicyVersion = requiredVersion(body, 'privacyPolicyVersion')
      if (
        requestedTermsVersion !== options.legalVersions.termsVersion ||
        requestedPrivacyPolicyVersion !== options.legalVersions.privacyPolicyVersion
      )
        throw new HttpError(400, 'INVALID_BODY', 'errors.invalidBody', {
          termsVersion: 'MISMATCH',
          privacyPolicyVersion: 'MISMATCH',
        })
    }

    const recordAcceptance = async (userId: string) => {
      if (hasExistingAcceptance) return
      const recorded = await options.auth.store.recordRegistrationLegalAcceptance(userId, {
        termsVersion: options.legalVersions!.termsVersion,
        privacyPolicyVersion: options.legalVersions!.privacyPolicyVersion,
        acceptedAt: now().toISOString(),
      })
      if (!recorded) throw new Error('Registration legal acceptance could not be persisted')
    }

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

      // A new user can be persisted before Gateway delivery fails. Record the accepted legal
      // versions before returning PHONE_DELIVERY_FAILED so an enumeration-safe resend can still
      // lead to a verifiable account. Existing recovery accounts already have immutable evidence.
      if (error instanceof AuthError && error.code === 'PHONE_DELIVERY_FAILED') {
        const pending = await options.auth.store.findUserByEmail(emailKey)
        if (pending?.phone === phoneKey && !pending.phoneVerifiedAt)
          await recordAcceptance(pending.id)
      }
      throw error
    }

    const { user, session } = registration
    await recordAcceptance(user.id)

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

    const pending = await options.auth.store.findUserByEmail(key)
    if (!pending?.registrationLegalAcceptance)
      throw new HttpError(400, 'INVALID_PHONE_CODE', 'errors.auth.INVALID_PHONE_CODE')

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
