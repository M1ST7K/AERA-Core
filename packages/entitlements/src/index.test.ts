import { legacyWorkspaceEntitlements, MVP_ENTITLEMENTS, type EntitlementGrant } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import {
  can,
  grantIsActive,
  ManualEntitlementReductionError,
  MemoryEntitlementRepository,
  limit,
  requireWithinLimit,
  resolveAccessMode,
  resolveEntitlements,
} from './index'

const grant = (patch: Partial<EntitlementGrant>): EntitlementGrant => ({
  id: 'grant_1',
  workspaceId: 'ws_1',
  key: 'crm.integrations.max',
  value: 1,
  sourceType: 'TRIAL',
  sourceId: 'trial_1',
  startsAt: '2026-09-29T00:00:00.000Z',
  endsAt: null,
  createdAt: '2026-09-29T00:00:00.000Z',
  ...patch,
})

describe('entitlements resolver', () => {
  it('uses half-open effective intervals', () => {
    const g = grant({ endsAt: '2026-10-01T00:00:00.000Z' })
    expect(grantIsActive(g, new Date('2026-09-30T23:59:59.999Z'))).toBe(true)
    expect(grantIsActive(g, new Date('2026-10-01T00:00:00.000Z'))).toBe(false)
  })

  it('uses a deterministic source precedence without checking plan names', () => {
    const resolved = resolveEntitlements(
      [
        grant({ id: 'trial', value: 1, sourceType: 'TRIAL' }),
        grant({ id: 'plan', value: 2, sourceType: 'PLAN', sourceId: 'sub_1' }),
        grant({ id: 'addon', value: 4, sourceType: 'ADDON', sourceId: 'item_1' }),
        grant({ id: 'manual', value: 7, sourceType: 'MANUAL', sourceId: 'support_1' }),
      ],
      new Date('2026-09-29T12:00:00.000Z'),
    )
    expect(limit(resolved.values, 'crm.integrations.max')).toBe(7)
    expect(resolved.winners['crm.integrations.max']?.id).toBe('manual')
  })

  it('keeps existing workspace limits as a migration fallback only', () => {
    const fallback = legacyWorkspaceEntitlements(MVP_ENTITLEMENTS)
    const resolved = resolveEntitlements([], new Date('2026-09-29T12:00:00.000Z'), fallback)
    expect(can(resolved.values, 'analytics.dashboard')).toBe(true)
    expect(limit(resolved.values, 'crm.integrations.max')).toBe(3)
    expect(limit(resolved.values, 'history.days')).toBe(90)
  })

  it('rejects operations that exceed a resolved limit', () => {
    const values = resolveEntitlements(
      [grant({ value: 2 })],
      new Date('2026-09-29T12:00:00.000Z'),
    ).values
    expect(() => requireWithinLimit(values, 'crm.integrations.max', 1)).not.toThrow()
    expect(() => requireWithinLimit(values, 'crm.integrations.max', 2)).toThrow(/LIMIT_EXCEEDED/)
  })

  it('fails closed on a grant with the wrong value type', () => {
    expect(() =>
      resolveEntitlements(
        [
          grant({
            key: 'analytics.dashboard',
            value: 1,
            sourceType: 'MANUAL',
            sourceId: 'bad_support_grant',
          }),
        ],
        new Date('2026-09-29T12:00:00.000Z'),
      ),
    ).toThrow(/requires a boolean value/)
  })

  it('keeps overlapping manual grants monotonic', async () => {
    const repo = new MemoryEntitlementRepository()
    await repo.saveGrant(
      grant({
        id: 'manual_high',
        value: 100,
        sourceType: 'MANUAL',
        sourceId: 'support_high',
        startsAt: '2026-09-29T12:00:00.001Z',
      }),
    )

    await expect(
      repo.saveGrant(
        grant({
          id: 'manual_lower',
          value: 50,
          sourceType: 'MANUAL',
          sourceId: 'support_lower',
          startsAt: '2026-09-29T12:00:00.002Z',
        }),
      ),
    ).rejects.toBeInstanceOf(ManualEntitlementReductionError)

    const resolved = resolveEntitlements(
      await repo.listGrants('ws_1'),
      new Date('2026-09-29T12:00:01.000Z'),
    )
    expect(limit(resolved.values, 'crm.integrations.max')).toBe(100)
  })

  it('rejects a backdated competing manual source', async () => {
    const repo = new MemoryEntitlementRepository()
    await repo.saveGrant(
      grant({
        id: 'manual_later',
        value: 50,
        sourceType: 'MANUAL',
        sourceId: 'support_later',
        startsAt: '2026-09-29T12:00:00.002Z',
      }),
    )

    await expect(
      repo.saveGrant(
        grant({
          id: 'manual_backdated',
          value: 100,
          sourceType: 'MANUAL',
          sourceId: 'support_backdated',
          startsAt: '2026-09-29T12:00:00.001Z',
        }),
      ),
    ).rejects.toBeInstanceOf(ManualEntitlementReductionError)
  })

  it('publishes ENTITLEMENTS_CHANGED only for effective grant mutations', async () => {
    const repo = new MemoryEntitlementRepository(() => new Date('2026-10-05T16:00:00.000Z'))
    const initial = grant({
      id: 'event_grant',
      sourceType: 'PLAN',
      sourceId: 'subscription_event',
      value: 2,
    })

    await repo.saveGrant(initial)
    await repo.saveGrant(initial)
    expect(repo.events).toEqual([
      {
        type: 'ENTITLEMENTS_CHANGED',
        workspaceId: 'ws_1',
        grantId: 'event_grant',
        key: 'crm.integrations.max',
        sourceType: 'PLAN',
        sourceId: 'subscription_event',
        mutation: 'UPSERT',
        at: '2026-10-05T16:00:00.000Z',
      },
    ])

    await repo.saveGrant({ ...initial, value: 4 })
    await repo.expireGrant('event_grant', 'ws_1', '2026-10-06T00:00:00.000Z')
    await repo.expireGrant('event_grant', 'ws_1', '2026-10-06T00:00:00.000Z')

    expect(repo.events.map((event) => event.mutation)).toEqual(['UPSERT', 'UPSERT', 'EXPIRE'])
    expect(
      resolveEntitlements(
        await repo.listGrants('ws_1'),
        new Date('2026-10-05T23:00:00.000Z'),
      ).values['crm.integrations.max'],
    ).toBe(4)
    expect(
      resolveEntitlements(
        await repo.listGrants('ws_1'),
        new Date('2026-10-06T00:00:00.000Z'),
      ).values['crm.integrations.max'],
    ).toBe(0)
  })

  it('keeps pre-trial access blocked unless the workspace is commercially exempt', () => {
    expect(
      resolveAccessMode({
        workspaceStatus: 'active',
        trialStatus: 'NOT_STARTED',
        subscriptionStatus: null,
      }),
    ).toBe('BLOCKED')
    expect(
      resolveAccessMode({
        workspaceStatus: 'active',
        trialStatus: 'NOT_STARTED',
        subscriptionStatus: null,
        commerciallyExempt: true,
      }),
    ).toBe('FULL')
  })

  it('derives dashboard access mode from lifecycle state, not frontend dates', () => {
    expect(
      resolveAccessMode({
        workspaceStatus: 'active',
        trialStatus: 'TRIALING',
        subscriptionStatus: 'TRIALING',
      }),
    ).toBe('FULL')
    expect(
      resolveAccessMode({
        workspaceStatus: 'active',
        trialStatus: 'EXPIRED',
        subscriptionStatus: 'EXPIRED',
      }),
    ).toBe('READ_ONLY')
    expect(
      resolveAccessMode({
        workspaceStatus: 'suspended',
        trialStatus: 'TRIALING',
        subscriptionStatus: 'TRIALING',
      }),
    ).toBe('BLOCKED')
  })
})
