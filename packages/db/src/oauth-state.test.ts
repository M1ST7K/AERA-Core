import { MVP_ENTITLEMENTS } from '@aera/domain'
import { MemoryTenantStore, type OAuthStateConsumption, type TenantStore } from '@aera/ingestion'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPgliteDb, DrizzleTenantStore, oauthStateConsumptions, users } from './index'

const AT = '2026-10-23T00:00:00.000Z'
const EXPIRES = '2026-10-23T00:10:00.000Z'
let database: Awaited<ReturnType<typeof createPgliteDb>>
let memory: MemoryTenantStore
let sqlStore: DrizzleTenantStore

beforeAll(async () => {
  database = await createPgliteDb()
  await database.db
    .insert(users)
    .values({ id: 'oauth-owner', email: 'owner@oauth.example', displayName: 'Owner' })
  memory = new MemoryTenantStore()
  sqlStore = new DrizzleTenantStore(database.db)
  for (const store of [memory, sqlStore])
    for (const id of ['oauth-a', 'oauth-b'])
      await store.createWorkspace({
        id,
        name: id,
        baseCurrency: 'USD',
        timezone: 'UTC',
        locale: 'en',
        isDemo: false,
        entitlements: MVP_ENTITLEMENTS,
      })
}, 60_000)
afterAll(async () => {
  await database?.close()
})

const claim = (digit: string): OAuthStateConsumption => ({
  nonceHash: digit.repeat(64),
  userId: 'oauth-owner',
  provider: 'oauth-provider',
  expiresAt: EXPIRES,
  consumedAt: AT,
})

describe.each(['memory', 'sql'] as const)('OAuth state consumption: %s store', (kind) => {
  const store = (): TenantStore => (kind === 'memory' ? memory : sqlStore)
  it('accepts one callback across competing repository instances', async () => {
    const first = await store().forWorkspace('oauth-a')
    const second = await store().forWorkspace('oauth-a')
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        (index % 2 ? first : second).consumeOAuthState(claim('a')),
      ),
    )
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(
      await first.consumeOAuthState({
        ...claim('a'),
        userId: 'other-user',
        provider: 'other-provider',
      }),
    ).toBe(false)
  })
  it('rejects expired and malformed input before writing', async () => {
    const repo = await store().forWorkspace('oauth-a')
    expect(await repo.consumeOAuthState({ ...claim('b'), expiresAt: AT })).toBe(false)
    expect(await repo.consumeOAuthState({ ...claim('b'), nonceHash: 'raw-nonce' })).toBe(false)
    expect(await repo.consumeOAuthState(claim('b'))).toBe(true)
  })
  it('scopes consumption and expiry cleanup to the bound workspace', async () => {
    const a = await store().forWorkspace('oauth-a')
    const b = await store().forWorkspace('oauth-b')
    expect(await a.consumeOAuthState(claim('c'))).toBe(true)
    expect(await b.consumeOAuthState(claim('c'))).toBe(true)
    expect(
      await a.consumeOAuthState({
        ...claim('d'),
        consumedAt: EXPIRES,
        expiresAt: '2026-10-23T00:20:00.000Z',
      }),
    ).toBe(true)
    expect(await b.consumeOAuthState(claim('c'))).toBe(false)
  })
})

it('survives database adapter reconstruction and ignores injected workspace overrides', async () => {
  const repo = await sqlStore.forWorkspace('oauth-a')
  const tampered = { ...claim('e'), workspaceId: 'oauth-b' }
  expect(await repo.consumeOAuthState(tampered)).toBe(true)
  const restarted = new DrizzleTenantStore(database.db)
  expect(await (await restarted.forWorkspace('oauth-a')).consumeOAuthState(claim('e'))).toBe(false)
  const [stored] = await database.db
    .select()
    .from(oauthStateConsumptions)
    .where(eq(oauthStateConsumptions.nonceHash, claim('e').nonceHash))
  expect(stored?.workspaceId).toBe('oauth-a')
  expect(Object.keys(stored ?? {}).sort()).toEqual([
    'consumedAt',
    'expiresAt',
    'nonceHash',
    'provider',
    'userId',
    'workspaceId',
  ])
})
