import { EntitlementService, ManualEntitlementReductionError } from '@aera/entitlements'
import { MVP_ENTITLEMENTS, type EntitlementGrant } from '@aera/domain'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DrizzleEntitlementRepository } from './entitlement-store'
import { createPgliteDb, type PgliteDb } from './index'
import { auditLog, users } from './schema'
import { DrizzleTenantStore } from './store'

let pg: { db: PgliteDb; close: () => Promise<void> }
let repo: DrizzleEntitlementRepository
let service: EntitlementService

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

const grant = (patch: Partial<EntitlementGrant> = {}): EntitlementGrant => ({
  id: 'ent_grant_1',
  workspaceId: 'ent_ws_1',
  key: 'crm.integrations.max',
  value: 5,
  sourceType: 'MANUAL',
  sourceId: 'support_case_1',
  startsAt: '2026-09-29T00:00:00.000Z',
  endsAt: null,
  createdAt: '2026-09-29T00:00:00.000Z',
  ...patch,
})

beforeAll(async () => {
  pg = await createPgliteDb()
  repo = new DrizzleEntitlementRepository(pg.db)
  service = new EntitlementService(repo)
  await pg.db.insert(users).values([
    {
      id: 'ent_user_1',
      email: 'ent-1@example.com',
      displayName: 'Ent One',
      firstName: 'Ent',
      lastName: 'One',
      emailVerifiedAt: '2026-09-29T00:00:00.000Z',
      status: 'ACTIVE',
    },
    {
      id: 'ent_user_2',
      email: 'ent-2@example.com',
      displayName: 'Ent Two',
      firstName: 'Ent',
      lastName: 'Two',
      emailVerifiedAt: '2026-09-29T00:00:00.000Z',
      status: 'ACTIVE',
    },
  ])
  const tenants = new DrizzleTenantStore(pg.db)
  await tenants.createOwnedWorkspace(workspace('ent_ws_1'), 'ent_user_1')
  await tenants.createOwnedWorkspace(workspace('ent_ws_2'), 'ent_user_2')
}, 60_000)

afterAll(async () => {
  await pg.close()
})

describe('PostgreSQL entitlement grants', () => {
  it('persists typed grants and resolves them over migration fallback', async () => {
    await repo.saveGrant(grant())
    await repo.saveGrant(
      grant({
        id: 'ent_grant_export',
        key: 'exports.enabled',
        value: true,
        sourceId: 'support_case_2',
      }),
    )

    const resolved = await service.resolve({
      workspace: workspace('ent_ws_1'),
      trialStatus: 'TRIALING',
      subscriptionStatus: 'TRIALING',
      at: new Date('2026-09-29T12:00:00.000Z'),
    })

    expect(resolved.accessMode).toBe('FULL')
    expect(resolved.values['crm.integrations.max']).toBe(5)
    expect(resolved.values['exports.enabled']).toBe(true)
    expect(resolved.values['history.days']).toBe(90)
  })

  it('upserts a replayed source grant without creating duplicates', async () => {
    await repo.saveGrant(
      grant({
        id: 'ent_grant_replay_a',
        key: 'team.maxMembers',
        value: 5,
        sourceType: 'PLAN',
        sourceId: 'subscription_1',
      }),
    )
    await repo.saveGrant(
      grant({
        id: 'ent_grant_replay_b',
        key: 'team.maxMembers',
        value: 8,
        sourceType: 'PLAN',
        sourceId: 'subscription_1',
      }),
    )

    const matching = (await repo.listGrants('ent_ws_1')).filter(
      (candidate) =>
        candidate.key === 'team.maxMembers' &&
        candidate.sourceType === 'PLAN' &&
        candidate.sourceId === 'subscription_1',
    )
    expect(matching).toHaveLength(1)
    expect(matching[0]?.value).toBe(8)
  })

  it('keeps grant identity tenant-scoped', async () => {
    await expect(
      repo.saveGrant(
        grant({
          workspaceId: 'ent_ws_2',
          value: 9,
        }),
      ),
    ).rejects.toThrow(/identity mutation/)
  })

  it('rejects a lower overlapping manual grant after a higher one', async () => {
    await repo.saveGrant(
      grant({
        id: 'ent_manual_high',
        key: 'history.days',
        value: 365,
        sourceId: 'support_high',
        startsAt: '2026-09-29T12:00:00.001Z',
      }),
    )

    await expect(
      repo.saveGrant(
        grant({
          id: 'ent_manual_lower',
          key: 'history.days',
          value: 180,
          sourceId: 'support_lower',
          startsAt: '2026-09-29T12:00:00.002Z',
        }),
      ),
    ).rejects.toBeInstanceOf(ManualEntitlementReductionError)
  })

  it('serializes concurrent manual authority and rejects the stale writer', async () => {
    const concurrentRepo = new DrizzleEntitlementRepository(pg.db)
    const results = await Promise.allSettled([
      repo.saveGrant(
        grant({
          id: 'ent_manual_race_high',
          key: 'team.maxMembers',
          value: 100,
          sourceId: 'support_race_high',
          startsAt: '2026-09-29T13:00:00.001Z',
        }),
      ),
      concurrentRepo.saveGrant(
        grant({
          id: 'ent_manual_race_low',
          key: 'team.maxMembers',
          value: 50,
          sourceId: 'support_race_low',
          startsAt: '2026-09-29T13:00:00.002Z',
        }),
      ),
    ])

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    const rejected = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    )
    expect(rejected?.reason).toBeInstanceOf(ManualEntitlementReductionError)

    const persisted = (await repo.listGrants('ent_ws_1')).filter(
      (candidate) =>
        candidate.key === 'team.maxMembers' &&
        candidate.sourceType === 'MANUAL' &&
        candidate.sourceId.startsWith('support_race_'),
    )
    expect(persisted).toHaveLength(1)
  })

  it('ignores an expired grant and falls back safely', async () => {
    await repo.saveGrant(
      grant({
        id: 'ent_grant_expired',
        key: 'history.days',
        value: 365,
        sourceId: 'promo_old',
        sourceType: 'PROMOTION',
        startsAt: '2026-08-01T00:00:00.000Z',
        endsAt: '2026-09-01T00:00:00.000Z',
      }),
    )
    const resolved = await service.resolve({
      workspace: workspace('ent_ws_1'),
      trialStatus: 'TRIALING',
      subscriptionStatus: 'TRIALING',
      at: new Date('2026-09-29T12:00:00.000Z'),
    })
    expect(resolved.values['history.days']).toBe(90)
  })

  it('persists ENTITLEMENTS_CHANGED atomically and skips idempotent replays', async () => {
    const eventRepo = new DrizzleEntitlementRepository(
      pg.db,
      () => new Date('2026-10-05T16:15:00.000Z'),
    )
    const eventService = new EntitlementService(eventRepo)
    const eventGrant = grant({
      id: 'ent_event_grant',
      value: 2,
      sourceType: 'PLAN',
      sourceId: 'subscription_event',
      startsAt: '2026-10-05T00:00:00.000Z',
    })

    await eventRepo.saveGrant(eventGrant)
    await eventRepo.saveGrant(eventGrant)
    let events = await pg.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.targetId, eventGrant.id))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      workspaceId: 'ent_ws_1',
      actorId: 'system:entitlements',
      action: 'ENTITLEMENTS_CHANGED',
      targetType: 'entitlement_grant',
      targetId: 'ent_event_grant',
    })
    expect(events[0]?.details).toMatchObject({
      type: 'ENTITLEMENTS_CHANGED',
      mutation: 'UPSERT',
      key: 'crm.integrations.max',
      sourceType: 'PLAN',
      sourceId: 'subscription_event',
    })

    await eventRepo.saveGrant({ ...eventGrant, value: 4 })
    await eventRepo.expireGrant(
      eventGrant.id,
      eventGrant.workspaceId,
      '2026-10-06T00:00:00.000Z',
    )
    await eventRepo.expireGrant(
      eventGrant.id,
      eventGrant.workspaceId,
      '2026-10-06T00:00:00.000Z',
    )
    events = await pg.db.select().from(auditLog).where(eq(auditLog.targetId, eventGrant.id))
    expect(events).toHaveLength(3)
    expect(
      events.map((event) => (event.details as { mutation?: string }).mutation).sort(),
    ).toEqual(['EXPIRE', 'UPSERT', 'UPSERT'])

    const beforeExpiry = await eventService.resolve({
      workspace: workspace('ent_ws_1'),
      trialStatus: 'TRIALING',
      subscriptionStatus: 'TRIALING',
      at: new Date('2026-10-05T23:59:59.999Z'),
    })
    const afterExpiry = await eventService.resolve({
      workspace: workspace('ent_ws_1'),
      trialStatus: 'TRIALING',
      subscriptionStatus: 'TRIALING',
      at: new Date('2026-10-06T00:00:00.000Z'),
    })
    expect(beforeExpiry.values['crm.integrations.max']).toBe(4)
    expect(afterExpiry.values['crm.integrations.max']).toBe(3)
  })
})
