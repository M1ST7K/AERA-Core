import { describe, expect, it } from 'vitest'
import { MemoryAuthStore } from './memory'
import { AuthService, PasswordIdentityProvider, type PhoneVerificationProvider } from './service'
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

describe('pending phone correction', () => {
  it('requires the account password, clears the old challenge and verifies only the corrected number', async () => {
    const store = new MemoryAuthStore()
    const expectedCodes = new Map<string, string>()
    let sends = 0
    const provider: PhoneVerificationProvider = {
      async sendVerification({ phoneNumber }) {
        sends += 1
        const requestId = `request-${sends}`
        expectedCodes.set(requestId, phoneNumber === '+79990000002' ? '222222' : '111111')
        return { requestId }
      },
      async checkVerification({ requestId, code }) {
        return expectedCodes.get(requestId) === code ? 'valid' : 'invalid'
      },
    }
    const auth = new AuthService(
      new PasswordIdentityProvider(store, { scrypt: FAST }),
      store,
      { registrationOpen: true, phoneVerificationProvider: provider },
    )

    const first = await auth.registerPhone(
      {
        email: 'correct-phone@example.com',
        phone: '+79990000001',
        password: 'correct horse battery',
        displayName: 'Correction User',
      },
      'website',
    )
    expect(first.user.phone).toBe('+79990000001')
    expect((await store.getPhoneVerificationChallenge(first.user.id))?.requestId).toBe('request-1')

    await expectAuthError(
      auth.registerPhone(
        {
          email: first.user.email,
          phone: '+79990000002',
          password: 'wrong password here',
          displayName: first.user.displayName,
        },
        'website',
      ),
      'INVALID_CREDENTIALS',
    )
    expect((await store.getUser(first.user.id))?.phone).toBe('+79990000001')
    expect(sends).toBe(1)

    const unchanged = await auth.registerPhone(
      {
        email: first.user.email,
        phone: '+79990000001',
        password: 'correct horse battery',
        displayName: first.user.displayName,
      },
      'website',
    )
    expect(unchanged.user.id).toBe(first.user.id)
    expect((await store.getPhoneVerificationChallenge(first.user.id))?.requestId).toBe('request-1')
    expect(sends).toBe(1)

    const corrected = await auth.registerPhone(
      {
        email: first.user.email,
        phone: '+79990000002',
        password: 'correct horse battery',
        displayName: first.user.displayName,
      },
      'website',
    )
    expect(corrected.user.id).toBe(first.user.id)
    expect(corrected.user.phone).toBe('+79990000002')
    expect((await store.getPhoneVerificationChallenge(first.user.id))?.requestId).toBe('request-2')
    expect(sends).toBe(2)

    await expectAuthError(auth.verifyPhone(first.user.email, '111111'), 'INVALID_PHONE_CODE')
    const verified = await auth.verifyPhone(first.user.email, '222222')
    expect(verified.phone).toBe('+79990000002')
    expect(verified.phoneVerifiedAt).toBeTruthy()

    await expectAuthError(
      auth.registerPhone(
        {
          email: first.user.email,
          phone: '+79990000003',
          password: 'correct horse battery',
          displayName: first.user.displayName,
        },
        'website',
      ),
      'EMAIL_TAKEN',
    )
    expect((await store.getUser(first.user.id))?.phone).toBe('+79990000002')
    expect(sends).toBe(2)
  })
})
