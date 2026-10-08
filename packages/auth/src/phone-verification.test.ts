import { describe, expect, it } from 'vitest'
import { MemoryAuthStore } from './memory'
import {
  AuthService,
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
