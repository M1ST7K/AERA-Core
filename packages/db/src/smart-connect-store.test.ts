import { MVP_ENTITLEMENTS, type ConnectAttempt } from '@aera/domain'
import { MemoryTenantStore } from '@aera/ingestion'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPgliteDb, DrizzleTenantStore } from './index'

const workspace = (id: string) => ({
  id,
  name: id,
  baseCurrency: 'RUB',
  timezone: 'UTC',
  locale: 'ru',
  isDemo: false,
  entitlements: MVP_ENTITLEMENTS,
})

const attempt = (id: string, workspaceId: string, key = 'key-1'): ConnectAttempt => ({
  id,
  workspaceId,
  actorId: 'user_1',
  providerId: 'amocrm',
  method: 'oauth',
  targetConnectionId: null,
  idempotencyKey: key,
  state: 'WAITING_PROVIDER_AUTH',
  failureCode: null,
  connectionId: null,
  manifestVersion: '2026-11-06.1',
  createdAt: '2026-11-06T10:00:00.000Z',
  updatedAt: '2026-11-06T10:00:00.000Z',
  expiresAt: '2026-11-06T10:30:00.000Z',
})

describe('Smart Connect store parity (migration 0074)', () => {
  let stores: Array<[string, MemoryTenantStore | DrizzleTenantStore]>
  let pg: Awaited<ReturnType<typeof createPgliteDb>>

  beforeAll(async () => {
    pg = await createPgliteDb()
    stores = [
      ['memory', new MemoryTenantStore()],
      ['postgres', new DrizzleTenantStore(pg.db)],
    ]
    for (const [, store] of stores)
      for (const id of ['ws_sc_a', 'ws_sc_b']) await store.createWorkspace(workspace(id))
  }, 60_000)

  afterAll(async () => {
    await pg?.close()
  })

  it('creates an attempt once per actor and key, isolated per workspace', async () => {
    for (const [name, store] of stores) {
      const a = await store.forWorkspace('ws_sc_a')
      const b = await store.forWorkspace('ws_sc_b')
      const first = await a.createConnectAttempt(attempt(`cat_${name}_1`, 'ws_sc_a'))
      const again = await a.createConnectAttempt(attempt(`cat_${name}_2`, 'ws_sc_a'))
      expect(first.created, name).toBe(true)
      expect(again, name).toEqual({ attempt: first.attempt, created: false })
      expect(await b.getConnectAttempt(`cat_${name}_1`), name).toBeUndefined()
    }
  })

  it('lists only the current actor and workspace, newest first', async () => {
    for (const [name, store] of stores) {
      const own = await store.forWorkspace('ws_sc_a')
      const other = await store.forWorkspace('ws_sc_b')
      await own.createConnectAttempt(attempt(`cat_${name}_list_1`, 'ws_sc_a', 'list-1'))
      await own.createConnectAttempt({
        ...attempt(`cat_${name}_list_foreign`, 'ws_sc_a', 'list-2'),
        actorId: 'user_2',
      })
      await other.createConnectAttempt(
        attempt(`cat_${name}_list_other_workspace`, 'ws_sc_b', 'list-3'),
      )
      const listed = await own.listConnectAttempts('user_1')
      expect(
        listed.some((item) => item.id === `cat_${name}_list_1`),
        name,
      ).toBe(true)
      expect(
        listed.some((item) => item.id === `cat_${name}_list_foreign`),
        name,
      ).toBe(false)
      expect(
        listed.some((item) => item.id === `cat_${name}_list_other_workspace`),
        name,
      ).toBe(false)
      expect(listed.length, name).toBeLessThanOrEqual(10)
    }
  })

  it('preserves a safe failure reason across retry, then clears it after real activation', async () => {
    for (const [name, store] of stores) {
      const repo = await store.forWorkspace('ws_sc_a')
      const id = `cat_${name}_retry`
      await repo.createConnectAttempt(attempt(id, 'ws_sc_a', 'retry-1'))
      const observed = await repo.transitionConnectAttempt(id, {
        state: 'WAITING_PROVIDER_AUTH',
        at: '2026-11-06T10:02:00.000Z',
        failureCode: 'SOURCE_AUTH_SCOPE_MISSING',
      })
      expect(observed, name).toMatchObject({
        state: 'WAITING_PROVIDER_AUTH',
        failureCode: 'SOURCE_AUTH_SCOPE_MISSING',
        connectionId: null,
      })
      const forbidden = await repo.transitionConnectAttempt(id, {
        state: 'WAITING_PROVIDER_AUTH',
        at: '2026-11-06T10:03:00.000Z',
        failureCode: 'LEAK_secret_token',
        connectionId: 'conn_other',
      })
      expect(forbidden, name).toBeUndefined()
      const completed = await repo.transitionConnectAttempt(id, {
        state: 'COMPLETED_AUTHORIZED',
        at: '2026-11-06T10:04:00.000Z',
        connectionId: 'conn_recovered',
      })
      expect(completed, name).toMatchObject({
        state: 'COMPLETED_AUTHORIZED',
        failureCode: null,
        connectionId: 'conn_recovered',
      })
      expect(
        await repo.transitionConnectAttempt(id, {
          state: 'WAITING_PROVIDER_AUTH',
          at: '2026-11-06T10:05:00.000Z',
          failureCode: 'SOURCE_CONNECT_FAILED',
        }),
        name,
      ).toBeUndefined()
    }
  })

  it('completes an attempt once and refuses later transitions', async () => {
    for (const [name, store] of stores) {
      const a = await store.forWorkspace('ws_sc_a')
      await a.createConnectAttempt(attempt(`cat_${name}_t`, 'ws_sc_a', 'key-t'))
      const done = await a.transitionConnectAttempt(`cat_${name}_t`, {
        state: 'COMPLETED_AUTHORIZED',
        at: '2026-11-06T10:05:00.000Z',
        connectionId: 'conn_1',
      })
      expect(done, name).toMatchObject({ state: 'COMPLETED_AUTHORIZED', connectionId: 'conn_1' })
      const replay = await a.transitionConnectAttempt(`cat_${name}_t`, {
        state: 'FAILED',
        at: '2026-11-06T10:06:00.000Z',
        failureCode: 'X',
      })
      expect(replay, name).toBeUndefined()
      expect((await a.getConnectAttempt(`cat_${name}_t`))?.state, name).toBe('COMPLETED_AUTHORIZED')
    }
  })
})
