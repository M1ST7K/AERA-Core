import type { AuthError } from '@aera/auth'
import { AuthService, PasswordIdentityProvider } from '@aera/auth'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DrizzleAuthStore } from './auth-store'
import { createPgliteDb, type PgliteDb } from './index'

const FAST = { N: 2 ** 10, r: 8, p: 1 }
let pg: { db: PgliteDb; close: () => Promise<void> }

beforeAll(async () => {
  pg = await createPgliteDb()
}, 60_000)

afterAll(async () => {
  await pg.close()
})

const serviceOver = (store: DrizzleAuthStore) =>
  new AuthService(new PasswordIdentityProvider(store, { scrypt: FAST }), store, {
    registrationOpen: true,
  })

describe('PostgreSQL auth store', () => {
  it('registers, logs in and restores a session after an API restart', async () => {
    const first = serviceOver(new DrizzleAuthStore(pg.db))
    const { user, session } = await first.register(
      { email: 'pg-owner@example.com', password: 'long enough password', displayName: 'PG' },
      'desktop',
    )
    expect(user.platformRole).toBe('USER')
    const restarted = serviceOver(new DrizzleAuthStore(pg.db))
    const login = await restarted.login(
      { email: 'pg-owner@example.com', password: 'long enough password' },
      'desktop',
    )
    expect(login.user.id).toBe(user.id)
    expect(login.user.platformRole).toBe('USER')
    const restored = await restarted.refresh(session.refreshToken)
    expect((await restarted.resolveAccess(restored.accessToken)).userId).toBe(user.id)
  })

  it('enforces unique emails and keeps no plaintext secrets in the database', async () => {
    const auth = serviceOver(new DrizzleAuthStore(pg.db))
    const password = 'another long password'
    const { session } = await auth.register(
      { email: 'unique@example.com', password, displayName: 'U' },
      'desktop',
    )
    const dup = await auth
      .register({ email: 'UNIQUE@example.com', password, displayName: 'U2' }, 'desktop')
      .catch((e: unknown) => e)
    expect((dup as AuthError).code).toBe('EMAIL_TAKEN')
    const dump = JSON.stringify(
      await pg.db.execute(
        sql`select s.*, p.password_hash from auth_sessions s join password_credentials p using (user_id)`,
      ),
    )
    for (const secret of [password, session.accessToken, session.refreshToken])
      expect(dump).not.toContain(secret)
  })

  it('rotation is compare-and-swap and revocation is immediate', async () => {
    const store = new DrizzleAuthStore(pg.db)
    const auth = serviceOver(store)
    const { session } = await auth.register(
      { email: 'cas@example.com', password: 'cas password long', displayName: 'C' },
      'desktop',
    )
    const results = await Promise.allSettled([
      auth.refresh(session.refreshToken),
      auth.refresh(session.refreshToken),
    ])
    const winners = results.filter((r) => r.status === 'fulfilled')
    expect(winners).toHaveLength(1)
    const next = (winners[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof auth.refresh>>>)
      .value
    await auth.logout({ refreshToken: next.refreshToken })
    const error = await auth.resolveAccess(next.accessToken).catch((e: unknown) => e)
    expect((error as AuthError).code).toBe('SESSION_REVOKED')
  })

  it('treats LIKE wildcard characters literally in support user search', async () => {
    const store = new DrizzleAuthStore(pg.db)
    expect(await store.listUsers('%example', 25)).toEqual([])
    expect(await store.listUsers('_example', 25)).toEqual([])
    expect(await store.listUsers('unique@example', 25)).toEqual(
      expect.arrayContaining([expect.objectContaining({ email: 'unique@example.com' })]),
    )
  })

})
