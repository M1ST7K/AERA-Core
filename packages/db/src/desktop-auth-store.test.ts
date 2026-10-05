import { AuthService, PasswordIdentityProvider, hashToken } from '@aera/auth'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DrizzleAuthStore } from './auth-store'
import { DrizzleDesktopAuthorizationCodeRepository } from './desktop-auth-store'
import { createPgliteDb, type PgliteDb } from './index'

const FAST = { N: 2 ** 10, r: 8, p: 1 }
const NOW = '2026-10-05T13:00:00.000Z'
let pg: { db: PgliteDb; close: () => Promise<void> }

beforeAll(async () => {
  pg = await createPgliteDb()
}, 60_000)

afterAll(async () => {
  await pg.close()
})

async function user() {
  const authStore = new DrizzleAuthStore(pg.db)
  const auth = new AuthService(new PasswordIdentityProvider(authStore, { scrypt: FAST }), authStore, {
    registrationOpen: true,
  })
  return (
    await auth.register(
      {
        email: `pkce-${crypto.randomUUID()}@example.com`,
        password: 'desktop pkce test password',
        firstName: 'PKCE',
      },
      'desktop-pkce-test',
    )
  ).user
}

describe('PostgreSQL desktop authorization code store', () => {
  it('allows exactly one winner when the same code is exchanged concurrently', async () => {
    const owner = await user()
    const repo = new DrizzleDesktopAuthorizationCodeRepository(pg.db)
    const code = `dac_${'a'.repeat(43)}`
    const record = {
      id: `dau_${crypto.randomUUID()}`,
      userId: owner.id,
      codeHash: hashToken(code),
      codeChallenge: 'c'.repeat(43),
      redirectUri: 'http://127.0.0.1:49152/callback',
      createdAt: NOW,
      expiresAt: '2026-10-05T13:02:00.000Z',
      usedAt: null,
    }
    await repo.create(record)

    const [first, second] = await Promise.all([
      repo.consume({
        codeHash: record.codeHash,
        codeChallenge: record.codeChallenge,
        redirectUri: record.redirectUri,
        at: '2026-10-05T13:00:30.000Z',
      }),
      repo.consume({
        codeHash: record.codeHash,
        codeChallenge: record.codeChallenge,
        redirectUri: record.redirectUri,
        at: '2026-10-05T13:00:30.000Z',
      }),
    ])

    expect([first, second].filter(Boolean)).toHaveLength(1)
    expect(first ?? second).toEqual({ userId: owner.id })
  })

  it('does not burn the code when challenge or redirect binding is wrong', async () => {
    const owner = await user()
    const repo = new DrizzleDesktopAuthorizationCodeRepository(pg.db)
    const record = {
      id: `dau_${crypto.randomUUID()}`,
      userId: owner.id,
      codeHash: hashToken(`dac_${'b'.repeat(43)}`),
      codeChallenge: 'd'.repeat(43),
      redirectUri: 'http://127.0.0.1:49153/callback',
      createdAt: NOW,
      expiresAt: '2026-10-05T13:02:00.000Z',
      usedAt: null,
    }
    await repo.create(record)

    expect(
      await repo.consume({
        codeHash: record.codeHash,
        codeChallenge: 'x'.repeat(43),
        redirectUri: record.redirectUri,
        at: '2026-10-05T13:00:30.000Z',
      }),
    ).toBeNull()
    expect(
      await repo.consume({
        codeHash: record.codeHash,
        codeChallenge: record.codeChallenge,
        redirectUri: 'http://127.0.0.1:49154/callback',
        at: '2026-10-05T13:00:30.000Z',
      }),
    ).toBeNull()
    expect(
      await repo.consume({
        codeHash: record.codeHash,
        codeChallenge: record.codeChallenge,
        redirectUri: record.redirectUri,
        at: '2026-10-05T13:00:30.000Z',
      }),
    ).toEqual({ userId: owner.id })
  })
})
