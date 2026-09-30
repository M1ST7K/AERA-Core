import { MVP_ENTITLEMENTS } from '@aera/domain'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPgliteDb, type PgliteDb } from './index'
import { users } from './schema'
import { DrizzleTenantStore } from './store'

let pg: { db: PgliteDb; close: () => Promise<void> }
let store: DrizzleTenantStore

const workspace = (id: string) => ({
  id,
  name: id,
  status: 'active' as const,
  baseCurrency: 'RUB',
  timezone: 'Europe/Moscow',
  locale: 'ru-RU',
  isDemo: false,
  entitlements: MVP_ENTITLEMENTS,
  expectedBusinessSources: 1,
})

const claim = (id: string, userId: string, workspaceId: string) => ({
  id,
  userId,
  workspaceId,
  startedAt: '2026-09-29T10:00:00.000Z',
  endsAt: '2026-10-06T10:00:00.000Z',
  source: 'FIRST_INTEGRATION_ACTIVATED' as const,
  createdAt: '2026-09-29T10:00:00.000Z',
})

beforeAll(async () => {
  pg = await createPgliteDb()
  store = new DrizzleTenantStore(pg.db)
  await pg.db.insert(users).values([
    {
      id: 'trial_user_1',
      email: 'trial-1@example.com',
      displayName: 'Trial One',
      firstName: 'Trial',
      lastName: 'One',
      emailVerifiedAt: '2026-09-29T09:00:00.000Z',
      status: 'ACTIVE',
    },
    {
      id: 'trial_user_2',
      email: 'trial-2@example.com',
      displayName: 'Trial Two',
      firstName: 'Trial',
      lastName: 'Two',
      emailVerifiedAt: '2026-09-29T09:00:00.000Z',
      status: 'ACTIVE',
    },
  ])
  await store.createOwnedWorkspace(workspace('trial_ws_1'), 'trial_user_1')
  await store.createOwnedWorkspace(workspace('trial_ws_2'), 'trial_user_1')
  await store.createOwnedWorkspace(workspace('trial_ws_3'), 'trial_user_2')
}, 60_000)

afterAll(async () => {
  await pg.close()
})

describe('PostgreSQL trial grants', () => {
  it('persists one grant and returns it idempotently for the same workspace', async () => {
    const first = await store.claimTrialGrant(claim('trial_grant_1', 'trial_user_1', 'trial_ws_1'))
    const second = await store.claimTrialGrant(
      claim('trial_grant_duplicate', 'trial_user_1', 'trial_ws_1'),
    )

    expect(first.outcome).toBe('CREATED')
    expect(second.outcome).toBe('EXISTING_WORKSPACE')
    expect(second.grant.id).toBe(first.grant.id)
    expect((await store.getTrialGrantForWorkspace('trial_ws_1'))?.userId).toBe('trial_user_1')
  })

  it('keeps the longest concurrent admin extension', async () => {
    const results = await Promise.all([
      store.extendTrial('trial_ws_1', '2026-10-15T10:00:00.000Z'),
      store.extendTrial('trial_ws_1', '2026-10-20T10:00:00.000Z'),
    ])

    expect(results.filter(Boolean).length).toBeGreaterThanOrEqual(1)
    expect((await store.getTrialGrantForWorkspace('trial_ws_1'))?.endsAt).toBe(
      '2026-10-20T10:00:00.000Z',
    )
    expect(
      await store.extendTrial('trial_ws_1', '2026-10-18T10:00:00.000Z'),
    ).toBeUndefined()
    const sameEndsAtRetry = await store.extendTrial(
      'trial_ws_1',
      '2026-10-20T10:00:00.000Z',
    )
    expect(sameEndsAtRetry?.endsAt).toBe('2026-10-20T10:00:00.000Z')
  })

  it('enforces anti-abuse across another workspace owned by the same user', async () => {
    const result = await store.claimTrialGrant(
      claim('trial_grant_second_workspace', 'trial_user_1', 'trial_ws_2'),
    )

    expect(result.outcome).toBe('USER_ALREADY_USED')
    expect(result.grant.workspaceId).toBe('trial_ws_1')
    expect(await store.getTrialGrantForWorkspace('trial_ws_2')).toBeUndefined()
  })

  it('allows a different user to have an independent trial', async () => {
    const result = await store.claimTrialGrant(
      claim('trial_grant_user_2', 'trial_user_2', 'trial_ws_3'),
    )

    expect(result.outcome).toBe('CREATED')
    expect(result.grant.userId).toBe('trial_user_2')
  })

  it('marks trial expiry only once', async () => {
    expect(await store.markTrialEnded('trial_ws_3', '2026-10-06T10:00:00.000Z')).toBe(true)
    expect(await store.markTrialEnded('trial_ws_3', '2026-10-07T10:00:00.000Z')).toBe(false)
    expect((await store.getTrialGrantForWorkspace('trial_ws_3'))?.endedAt).toBe(
      '2026-10-06T10:00:00.000Z',
    )
  })
})
