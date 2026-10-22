import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  createPgliteDb,
  TeamDrizzleTenantStore,
  users,
  workspaceMemberships,
  workspaces,
  type PgliteDb,
} from './index'

let db: PgliteDb
let close: () => Promise<void>
let store: TeamDrizzleTenantStore

const at = '2026-10-22T12:00:00.000Z'
const week = '2026-10-29T12:00:00.000Z'

beforeAll(async () => {
  ;({ db, close } = await createPgliteDb())
  store = new TeamDrizzleTenantStore(db)
  await db.insert(workspaces).values({
    id: 'ws_inv',
    name: 'Invites',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru-RU',
    maxUsers: 3,
  })
  await db.insert(users).values([
    { id: 'usr_owner', email: 'owner@example.com', displayName: 'Owner' },
    { id: 'usr_new', email: 'new@example.com', displayName: 'New' },
  ])
  await db.insert(workspaceMemberships).values({
    id: 'mem_owner',
    workspaceId: 'ws_inv',
    userId: 'usr_owner',
    role: 'owner',
    status: 'active',
    joinedAt: at,
  })
})

afterAll(async () => {
  await close()
})

describe('TeamDrizzleTenantStore invites', () => {
  it('stores a hashed invite, re-sends on the same email and joins on accept', async () => {
    const repo = await store.forWorkspace('ws_inv')
    const created = await repo.createInvite({
      email: 'new@example.com',
      role: 'admin',
      tokenHash: 'hash-1',
      actorId: 'usr_owner',
      at,
      expiresAt: week,
    })
    expect(created).toMatchObject({ kind: 'ok', resent: false, invite: { role: 'admin' } })
    const resent = await repo.createInvite({
      email: 'new@example.com',
      role: 'admin',
      tokenHash: 'hash-2',
      actorId: 'usr_owner',
      at,
      expiresAt: week,
    })
    expect(resent).toMatchObject({ kind: 'ok', resent: true })
    expect(await repo.findInviteByTokenHash('hash-1')).toBeUndefined()
    const found = await repo.findInviteByTokenHash('hash-2')
    expect(found).toMatchObject({ workspaceId: 'ws_inv', email: 'new@example.com' })

    const joined = await repo.acceptInvite({ inviteId: found!.id, userId: 'usr_new', at })
    expect(joined).toMatchObject({ kind: 'ok', created: true, membership: { role: 'admin' } })
    expect(await repo.acceptInvite({ inviteId: found!.id, userId: 'usr_new', at })).toEqual({
      kind: 'missing',
    })
    expect((await repo.listTeamMemberships()).map((m) => m.userId).sort()).toEqual([
      'usr_new',
      'usr_owner',
    ])
  })

  it('pending invites hold seats, a revoke frees one, and only managers may invite', async () => {
    const repo = await store.forWorkspace('ws_inv')
    const one = await repo.createInvite({
      email: 'third@example.com',
      role: 'member',
      tokenHash: 'hash-3',
      actorId: 'usr_owner',
      at,
      expiresAt: week,
    })
    expect(one.kind).toBe('ok')
    const full = await repo.createInvite({
      email: 'fourth@example.com',
      role: 'member',
      tokenHash: 'hash-4',
      actorId: 'usr_owner',
      at,
      expiresAt: week,
    })
    expect(full).toEqual({ kind: 'seat-limit' })
    if (one.kind !== 'ok') throw new Error('unreachable')
    expect(
      await repo.revokeInvite({ inviteId: one.invite.id, actorId: 'usr_new', at }),
    ).toMatchObject({ kind: 'ok' })
    expect(
      await repo.createInvite({
        email: 'fifth@example.com',
        role: 'member',
        tokenHash: 'hash-5',
        actorId: 'usr_missing',
        at,
        expiresAt: week,
      }),
    ).toEqual({ kind: 'forbidden' })
    expect(
      (
        await repo.createInvite({
          email: 'fourth@example.com',
          role: 'member',
          tokenHash: 'hash-4',
          actorId: 'usr_owner',
          at,
          expiresAt: week,
        })
      ).kind,
    ).toBe('ok')
  })

  it('a direct add of an invitee who registered takes the invite seat and closes the invite', async () => {
    const repo = await store.forWorkspace('ws_inv')
    await db
      .insert(users)
      .values({ id: 'usr_fourth', email: 'fourth@example.com', displayName: 'Fourth' })
    const added = await repo.addTeamMember({
      userId: 'usr_fourth',
      role: 'member',
      actorId: 'usr_owner',
      at,
    })
    expect(added).toMatchObject({ kind: 'ok', created: true })
    const fourth = (await repo.listInvites()).find((item) => item.email === 'fourth@example.com')
    expect(fourth).toMatchObject({ acceptedAt: at })
    expect(await repo.findInviteByTokenHash('hash-4')).toMatchObject({ acceptedAt: at })
  })
})
