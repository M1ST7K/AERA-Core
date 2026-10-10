import { describe, expect, it } from 'vitest'
import {
  AuthService,
  MemoryAuthStore,
  PasswordIdentityProvider,
  type VerificationEmail,
} from './index'

const FAST = { N: 2 ** 10, r: 8, p: 1 }

function setup() {
  const now = () => new Date('2026-10-10T12:00:00.000Z')
  const store = new MemoryAuthStore()
  const identity = new PasswordIdentityProvider(store, { now, scrypt: FAST })
  const verificationMailer = { sendVerification: async (_input: VerificationEmail) => undefined }
  const auth = new AuthService(identity, store, {
    now,
    registrationOpen: true,
    verificationMailer,
  })
  return { auth, store }
}

describe('website registration legal evidence', () => {
  it('persists mandatory document versions and a declined marketing choice', async () => {
    const { auth, store } = setup()
    const { user } = await auth.register(
      { email: 'legal@example.com', password: 'correct horse battery', displayName: 'Legal' },
      'website/legal/1.0/1.0/1.0/none/2026-10-10',
    )

    const [consent] = await store.listLegalConsents(user.id)
    expect(consent).toMatchObject({
      userId: user.id,
      termsVersion: '1.0',
      privacyVersion: '1.0',
      personalDataConsentVersion: '1.0',
      marketingAccepted: false,
      marketingConsentVersion: null,
      effectiveDate: '2026-10-10',
      source: 'website_registration',
      client: 'website/legal/1.0/1.0/1.0/none/2026-10-10',
      acceptedAt: '2026-10-10T12:00:00.000Z',
    })
    expect(consent?.emailHash).toMatch(/^[a-f0-9]{64}$/)
    expect(JSON.stringify(consent)).not.toContain('legal@example.com')
  })

  it('persists the marketing-consent version only when marketing is accepted', async () => {
    const { auth, store } = setup()
    const { user } = await auth.register(
      {
        email: 'marketing@example.com',
        password: 'correct horse battery',
        displayName: 'Marketing',
      },
      'website/legal/1.0/1.0/1.0/1.0/2026-10-10',
    )

    const [consent] = await store.listLegalConsents(user.id)
    expect(consent?.marketingAccepted).toBe(true)
    expect(consent?.marketingConsentVersion).toBe('1.0')
  })

  it('does not manufacture legal evidence for non-website legacy clients', async () => {
    const { auth, store } = setup()
    const { user } = await auth.register(
      { email: 'desktop@example.com', password: 'correct horse battery', displayName: 'Desktop' },
      'desktop/0.1.0',
    )

    expect(await store.listLegalConsents(user.id)).toEqual([])
  })
})
