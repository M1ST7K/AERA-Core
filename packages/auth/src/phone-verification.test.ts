import { describe, expect, it } from 'vitest'
import { MemoryAuthStore } from './memory'
import {
  AuthService,
  hashToken,
  PasswordIdentityProvider,
  type PhoneVerificationProvider,
  type VerificationEmail,
} from './service'
import { AuthError } from './types'

const FAST = { N: 2 ** 10, r: 8, p: 1 }

async function expectAuthError(promise: Promise<unknown>, code: string) {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  )
  expect(error).toBeInstanceOf(AuthError)
  expect((error as AuthError).code).toBe(code)
}

describe('phone verification', () => {
  it('keeps a phone registration blocked until the provider validates the Telegram code', async () => {
    const store = new MemoryAuthStore()
    let lastRequestId = ''
    const provider: PhoneVerificationProvider = {
      async sendVerification({ phoneNumber, codeLength }) {
        expect(phoneNumber).toBe('+79991234567')
        expect(codeLength).toBe(6)
        lastRequestId = 'gateway-request-1'
        return { requestId: lastRequestId }
      },
      async checkVerification({ requestId, code }) {
        expect(requestId).toBe(lastRequestId)
        return code === '123456' ? 'valid' : 'invalid'
      },
    }
    const auth = new AuthService(
      new PasswordIdentityProvider(store, { scrypt: FAST }),
      store,
      { registrationOpen: true, phoneVerificationProvider: provider },
    )

    // `/auth/config` uses this getter for the legacy desktop/email form. Phone-only production
    // must not advertise that form even though the dedicated phone registration route can work.
    expect(auth.registrationOpen).toBe(false)

    const { user, session } = await auth.register(
      {
        email: 'phone@example.com',
        phone: '+79991234567',
        password: 'correct horse battery',
        displayName: 'Phone User',
      },
      'website',
    )

    expect(user.phone).toBe('+79991234567')
    expect(user.phoneVerifiedAt).toBeNull()
    expect((await store.getPhoneVerificationChallenge(user.id))?.requestId).toBe(lastRequestId)
    await expectAuthError(auth.resolveAccess(session.accessToken), 'VERIFICATION_REQUIRED')
    await expectAuthError(
      auth.login({ email: user.email, password: 'correct horse battery' }, 'website'),
      'VERIFICATION_REQUIRED',
    )
    await expectAuthError(auth.verifyPhone(user.email, '000000'), 'INVALID_PHONE_CODE')

    const verified = await auth.verifyPhone(user.email, '123456')
    expect(verified.phoneVerifiedAt).toBeTruthy()
    expect(await store.getPhoneVerificationChallenge(user.id)).toBeUndefined()
    await expectAuthError(auth.verifyPhone(user.email, '123456'), 'INVALID_PHONE_CODE')
    expect(
      (await auth.login({ email: user.email, password: 'correct horse battery' }, 'website')).user.id,
    ).toBe(user.id)
  })

  it('does not let email verification bypass a required phone challenge', async () => {
    const store = new MemoryAuthStore()
    let emailSends = 0
    const provider: PhoneVerificationProvider = {
      async sendVerification() {
        return { requestId: 'phone-required' }
      },
      async checkVerification() {
        return 'invalid'
      },
    }
    const auth = new AuthService(
      new PasswordIdentityProvider(store, { scrypt: FAST }),
      store,
      {
        registrationOpen: true,
        phoneVerificationProvider: provider,
        verificationMailer: {
          async sendVerification() {
            emailSends += 1
          },
        },
      },
    )

    const { user } = await auth.register(
      {
        email: 'phone-channel@example.com',
        phone: '+79991234569',
        password: 'correct horse battery',
        displayName: 'Phone Channel',
      },
      'website',
    )
    await auth.resendVerification(user.email)
    expect(emailSends).toBe(0)

    // Even a stale/legacy email token must never satisfy an account that selected phone proof.
    const token = 'legacy-email-token'
    const now = new Date()
    await store.putEmailVerificationChallenge({
      userId: user.id,
      tokenHash: hashToken(token),
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60_000).toISOString(),
    })
    await auth.verifyEmail(token)
    await expectAuthError(
      auth.login({ email: user.email, password: 'correct horse battery' }, 'website'),
      'VERIFICATION_REQUIRED',
    )
  })

  it('does not reserve an unverified phone forever and grants verified ownership once', async () => {
    const store = new MemoryAuthStore()
    let sends = 0
    const codes = new Map<string, string>()
    const provider: PhoneVerificationProvider = {
      async sendVerification() {
        sends += 1
        const requestId = `same-phone-${sends}`
        codes.set(requestId, sends === 1 ? '111111' : '222222')
        return { requestId }
      },
      async checkVerification({ requestId, code }) {
        return codes.get(requestId) === code ? 'valid' : 'invalid'
      },
    }
    const auth = new AuthService(
      new PasswordIdentityProvider(store, { scrypt: FAST }),
      store,
      { registrationOpen: true, phoneVerificationProvider: provider },
    )

    const first = await auth.register(
      {
        email: 'first-phone@example.com',
        phone: '+79991234570',
        password: 'correct horse battery',
        displayName: 'First Phone',
      },
      'website',
    )
    const second = await auth.register(
      {
        email: 'second-phone@example.com',
        phone: '+79991234570',
        password: 'correct horse battery',
        displayName: 'Second Phone',
      },
      'website',
    )

    expect(sends).toBe(2)
    expect((await auth.verifyPhone(first.user.email, '111111')).phoneVerifiedAt).toBeTruthy()
    await expectAuthError(auth.verifyPhone(second.user.email, '222222'), 'INVALID_PHONE_CODE')
  })

  it('atomically serializes concurrent resends before contacting the provider', async () => {
    let now = new Date('2026-10-08T10:00:00.000Z')
    const store = new MemoryAuthStore()
    let sends = 0
    let releaseResend!: () => void
    let signalResendStarted!: () => void
    const resendGate = new Promise<void>((resolve) => {
      releaseResend = resolve
    })
    const resendStarted = new Promise<void>((resolve) => {
      signalResendStarted = resolve
    })
    const provider: PhoneVerificationProvider = {
      async sendVerification() {
        sends += 1
        if (sends === 2) {
          signalResendStarted()
          await resendGate
        }
        return { requestId: `gateway-request-${sends}` }
      },
      async checkVerification() {
        return 'invalid'
      },
    }
    const auth = new AuthService(
      new PasswordIdentityProvider(store, { now: () => now, scrypt: FAST }),
      store,
      { now: () => now, registrationOpen: true, phoneVerificationProvider: provider },
    )

    const { user } = await auth.register(
      {
        email: 'race@example.com',
        phone: '+79991234568',
        password: 'correct horse battery',
        displayName: 'Race User',
      },
      'website',
    )
    expect(sends).toBe(1)

    now = new Date(now.getTime() + 60_001)
    const first = auth.resendPhoneVerification(user.email)
    await resendStarted
    const second = auth.resendPhoneVerification(user.email)
    await second
    expect(sends).toBe(2)
    releaseResend()
    await first

    expect(sends).toBe(2)
    expect((await store.getPhoneVerificationChallenge(user.id))?.requestId).toBe('gateway-request-2')
  })

  it('does not restore challenge state when verification wins an in-flight resend race', async () => {
    let now = new Date('2026-10-08T12:00:00.000Z')
    const store = new MemoryAuthStore()
    let sends = 0
    let releaseResend!: () => void
    let signalResendStarted!: () => void
    const resendGate = new Promise<void>((resolve) => {
      releaseResend = resolve
    })
    const resendStarted = new Promise<void>((resolve) => {
      signalResendStarted = resolve
    })
    const provider: PhoneVerificationProvider = {
      async sendVerification() {
        sends += 1
        if (sends === 2) {
          signalResendStarted()
          await resendGate
          return { requestId: 'replacement-after-verify' }
        }
        return { requestId: 'original-before-verify' }
      },
      async checkVerification({ requestId, code }) {
        return requestId === 'original-before-verify' && code === '123456' ? 'valid' : 'invalid'
      },
    }
    const auth = new AuthService(
      new PasswordIdentityProvider(store, { now: () => now, scrypt: FAST }),
      store,
      { now: () => now, registrationOpen: true, phoneVerificationProvider: provider },
    )

    const { user } = await auth.register(
      {
        email: 'verify-wins@example.com',
        phone: '+79991234571',
        password: 'correct horse battery',
        displayName: 'Verify Wins',
      },
      'website',
    )
    now = new Date(now.getTime() + 60_001)

    const resend = auth.resendPhoneVerification(user.email)
    await resendStarted
    const verified = await auth.verifyPhone(user.email, '123456')
    expect(verified.phoneVerifiedAt).toBeTruthy()
    expect(await store.getPhoneVerificationChallenge(user.id)).toBeUndefined()

    releaseResend()
    await resend
    expect(sends).toBe(2)
    expect((await store.getUser(user.id))?.phoneVerifiedAt).toBeTruthy()
    expect(await store.getPhoneVerificationChallenge(user.id)).toBeUndefined()
  })

  it('keeps legacy email registration on email verification when no phone is supplied', async () => {
    const store = new MemoryAuthStore()
    let phoneSends = 0
    let email: VerificationEmail | undefined
    const provider: PhoneVerificationProvider = {
      async sendVerification() {
        phoneSends += 1
        return { requestId: 'unused' }
      },
      async checkVerification() {
        return 'invalid'
      },
    }
    const auth = new AuthService(
      new PasswordIdentityProvider(store, { scrypt: FAST }),
      store,
      {
        registrationOpen: true,
        phoneVerificationProvider: provider,
        verificationMailer: {
          async sendVerification(input) {
            email = input
          },
        },
      },
    )

    expect(auth.registrationOpen).toBe(true)
    const { user, session } = await auth.register(
      {
        email: 'legacy@example.com',
        password: 'correct horse battery',
        displayName: 'Legacy User',
      },
      'desktop',
    )

    expect(phoneSends).toBe(0)
    expect(email?.email).toBe('legacy@example.com')
    await expectAuthError(auth.resolveAccess(session.accessToken), 'EMAIL_NOT_VERIFIED')
  })
})
