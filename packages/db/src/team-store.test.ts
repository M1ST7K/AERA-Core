import { MVP_ENTITLEMENTS } from '@aera/domain'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPgliteDb, type PgliteDb } from './index'
import { DrizzleTenantStore } from './store'

let pg: { db: PgliteDb; close: () => Promise<void> }
let store: DrizzleTenantStore

const invite = (
  patch: Partial<{
    id: string
    workspaceId: string
    email: string
    role: 'admin' | 'member'
    tokenHash: string
    expiresAt: string
    acceptedAt: string | null
    revokedAt: string | null
    createdBy: string
    createdAt: string
  }> = {},
) => ({
  id: 'invite_1',
  workspaceId: 'team_ws',
  email: 'member@example.com',
  role: 'member' as const,
  tokenHash: 'hash_1',
  expiresAt: '2026-10-07T10:00:00.000Z',
  acceptedAt: null,
  revokedAt: null,
  createdBy: 'owner_user',
  createdAt: '2026-09-30T10:00:00.000Z',
  ...patch,
})

const workspace = (id: string, name: string) => ({
  id,
  name,
  status: 'active' as const,
  baseCurrency: 'RUB',
  timezone: 'Europe/Moscow',
  locale: 'ru-RU',
  isDemo: false,
  entitlements: MVP_ENTITLEMENTS,
  expectedBusinessSources: 1,
})

beforeAll(async () => {
  pg = await createPgliteDb()
  store = new DrizzleTenantStore(pg.db)
  await store.createOwnedWorkspace(workspace('team_ws', 'Team Workspace'), 'owner_user')
  await store.createOwnedWorkspace(workspace('team_ws_race', 'Team Race'), 'owner_race')
  await store.createOwnedWorkspace(workspace('team_ws_delete', 'Team Delete'), 'owner_delete')
}, 60_000)

afterAll(async () => {
  await pg.close()
})

describe('PostgreSQL workspace invite lifecycle', () => {
  it('reserves team capacity and replaces the same pending email without consuming another seat', async () => {
    const created = await store.claimWorkspaceInvite(invite(), 2)
    expect(created.outcome).toBe('CREATED')

    const replacement = await store.claimWorkspaceInvite(
      invite({
        id: 'invite_replacement_ignored',
        role: 'admin',
        tokenHash: 'hash_2',
        createdAt: '2026-09-30T10:05:00.000Z',
        expiresAt: '2026-10-07T10:05:00.000Z',
      }),
      2,
    )
    expect(replacement).toMatchObject({
      outcome: 'REPLACED',
      invite: {
        id: 'invite_1',
        email: 'member@example.com',
        role: 'admin',
        tokenHash: 'hash_2',
      },
    })

    expect(
      await store.claimWorkspaceInvite(
        invite({
          id: 'invite_over_limit',
          email: 'second@example.com',
          tokenHash: 'hash_second',
        }),
        2,
      ),
    ).toEqual({ outcome: 'LIMIT_EXCEEDED' })
  })

  it('serializes concurrent invite creation against the same team limit', async () => {
    const results = await Promise.all([
      store.claimWorkspaceInvite(
        invite({
          id: 'race_a',
          workspaceId: 'team_ws_race',
          email: 'a@example.com',
          tokenHash: 'race_hash_a',
        }),
        2,
      ),
      store.claimWorkspaceInvite(
        invite({
          id: 'race_b',
          workspaceId: 'team_ws_race',
          email: 'b@example.com',
          tokenHash: 'race_hash_b',
        }),
        2,
      ),
    ])
    expect(results.map((result) => result.outcome).sort()).toEqual(['CREATED', 'LIMIT_EXCEEDED'])
  })

  it('validates token email and expiry before atomically activating membership', async () => {
    expect(
      await store.acceptWorkspaceInvite({
        tokenHash: 'hash_2',
        userId: 'wrong_user',
        email: 'wrong@example.com',
        at: '2026-09-30T11:00:00.000Z',
        maxMembers: 2,
      }),
    ).toEqual({ outcome: 'EMAIL_MISMATCH' })

    const accepted = await store.acceptWorkspaceInvite({
      tokenHash: 'hash_2',
      userId: 'member_user',
      email: 'member@example.com',
      at: '2026-09-30T11:00:00.000Z',
      maxMembers: 2,
    })
    expect(accepted).toMatchObject({
      outcome: 'ACCEPTED',
      invite: { acceptedAt: '2026-09-30T11:00:00.000Z' },
      membership: {
        workspaceId: 'team_ws',
        userId: 'member_user',
        role: 'admin',
        status: 'active',
      },
    })

    expect(
      await store.acceptWorkspaceInvite({
        tokenHash: 'hash_2',
        userId: 'member_user',
        email: 'member@example.com',
        at: '2026-09-30T11:01:00.000Z',
        maxMembers: 2,
      }),
    ).toEqual({ outcome: 'ALREADY_ACCEPTED' })
  })

  it('rejects expired links and never creates a membership', async () => {
    const result = await store.claimWorkspaceInvite(
      invite({
        id: 'expired_invite',
        email: 'expired@example.com',
        tokenHash: 'expired_hash',
        createdAt: '2026-09-20T10:00:00.000Z',
        expiresAt: '2026-09-21T10:00:00.000Z',
      }),
      4,
    )
    expect(result.outcome).toBe('CREATED')

    expect(
      await store.acceptWorkspaceInvite({
        tokenHash: 'expired_hash',
        userId: 'expired_user',
        email: 'expired@example.com',
        at: '2026-09-30T11:00:00.000Z',
        maxMembers: 2,
      }),
    ).toEqual({ outcome: 'EXPIRED' })
    expect(await store.listMemberships('expired_user')).toEqual([])
  })

  it('counts suspended memberships as occupied seats', async () => {
    await store.addMembership({
      workspaceId: 'team_ws_race',
      userId: 'suspended_user',
      role: 'member',
      status: 'suspended',
    })
    const pending = await store.listWorkspaceInvites('team_ws_race')
    for (const inviteRow of pending) {
      if (inviteRow.acceptedAt === null && inviteRow.revokedAt === null)
        await store.revokeWorkspaceInvite('team_ws_race', inviteRow.id, '2026-09-30T11:30:00.000Z')
    }

    expect(
      await store.claimWorkspaceInvite(
        invite({
          id: 'suspended_capacity',
          workspaceId: 'team_ws_race',
          email: 'blocked-by-suspended@example.com',
          tokenHash: 'suspended_capacity_hash',
          createdAt: '2026-09-30T11:31:00.000Z',
        }),
        2,
      ),
    ).toEqual({ outcome: 'LIMIT_EXCEEDED' })
  })

  it('does not mutate an already-active member through a new invite', async () => {
    const reinvite = await store.claimWorkspaceInvite(
      invite({
        id: 'reinvite_active',
        email: 'member@example.com',
        role: 'member',
        tokenHash: 'active_member_hash',
        createdAt: '2026-09-30T12:00:00.000Z',
        expiresAt: '2026-10-07T12:00:00.000Z',
      }),
      4,
    )
    expect(reinvite.outcome).toBe('CREATED')

    expect(
      await store.acceptWorkspaceInvite({
        tokenHash: 'active_member_hash',
        userId: 'member_user',
        email: 'member@example.com',
        at: '2026-09-30T12:01:00.000Z',
        maxMembers: 4,
      }),
    ).toEqual({ outcome: 'ALREADY_MEMBER' })

    expect((await store.listMemberships('member_user'))[0]).toMatchObject({
      role: 'admin',
      status: 'active',
    })
  })

  it('fences invite creation and acceptance once workspace deletion commits', async () => {
    expect(
      await store.claimWorkspaceInvite(
        invite({
          id: 'delete_pending',
          workspaceId: 'team_ws_delete',
          email: 'delete@example.com',
          tokenHash: 'delete_hash',
        }),
        4,
      ),
    ).toMatchObject({ outcome: 'CREATED' })

    expect(await store.setWorkspaceStatus('team_ws_delete', 'deleted')).toMatchObject({
      id: 'team_ws_delete',
      status: 'deleted',
    })

    expect(
      await store.acceptWorkspaceInvite({
        tokenHash: 'delete_hash',
        userId: 'delete_user',
        email: 'delete@example.com',
        at: '2026-09-30T12:30:00.000Z',
        maxMembers: 4,
      }),
    ).toEqual({ outcome: 'WORKSPACE_INACTIVE' })
    expect(await store.listMemberships('delete_user')).toEqual([])

    // Invite creation uses the existing route-compatible conflict outcome. The important
    // invariant is that no invitation is persisted after lifecycle status stops being active.
    expect(
      await store.claimWorkspaceInvite(
        invite({
          id: 'delete_after',
          workspaceId: 'team_ws_delete',
          email: 'after@example.com',
          tokenHash: 'after_delete_hash',
        }),
        4,
      ),
    ).toEqual({ outcome: 'LIMIT_EXCEEDED' })
    expect((await store.listWorkspaceInvites('team_ws_delete')).map((row) => row.id)).not.toContain(
      'delete_after',
    )
  })
})
