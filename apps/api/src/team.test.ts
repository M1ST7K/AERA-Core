import { MemoryAuthStore } from '@aera/auth'
import type { AuthSessionDto, MeDto } from '@aera/contracts'
import { MVP_ENTITLEMENTS } from '@aera/domain'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let token: string

const auth = () => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' })

beforeEach(async () => {
  ctx = await bootstrapDemoApi()
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  token = ((await session.json()) as AuthSessionDto).accessToken
})

async function seedUser(id: string, email: string, displayName = id) {
  const at = new Date().toISOString()
  await ctx.auth.store.ensureUser({ id, email, displayName, createdAt: at, emailVerifiedAt: at })
}

async function add(
  email: string,
  role: 'admin' | 'member' = 'member',
  workspaceId = DEMO_WORKSPACE_ID,
) {
  return ctx.app.request(`/v1/workspaces/${workspaceId}/members`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({ email, role }),
  })
}

async function members(workspaceId = DEMO_WORKSPACE_ID) {
  return ctx.app.request(`/v1/workspaces/${workspaceId}/members`, { headers: auth() })
}

describe('profile and team API', () => {
  it('updates the current display name and /me reads the persisted value', async () => {
    const update = await ctx.app.request('/v1/me', {
      method: 'PATCH',
      headers: auth(),
      body: JSON.stringify({ displayName: 'Новый профиль' }),
    })
    expect(update.status).toBe(200)
    expect(await update.json()).toMatchObject({ user: { displayName: 'Новый профиль' } })
    const me = await ctx.app.request('/v1/me', { headers: auth() })
    expect(((await me.json()) as MeDto).user.displayName).toBe('Новый профиль')
  })

  it('fails composition explicitly when a custom auth store cannot mutate profiles', async () => {
    const authStore = new MemoryAuthStore()
    Object.defineProperty(authStore, 'updateDisplayName', { value: undefined })
    await expect(bootstrapDemoApi({ authStore })).rejects.toThrow(
      'Custom authStore requires a ProfileDirectory with display-name mutation support',
    )
  })

  it('lists the real owner and lets the owner add an existing registered user', async () => {
    const initial = await members()
    expect(initial.status).toBe(200)
    expect(await initial.json()).toMatchObject({
      members: [{ userId: DEMO_USER_ID, role: 'owner', status: 'active' }],
      seats: { used: 1, max: 5 },
    })

    await seedUser('usr_team_1', 'team1@example.com', 'Team One')
    const added = await add('team1@example.com')
    expect(added.status).toBe(201)
    expect(await added.json()).toMatchObject({
      member: {
        userId: 'usr_team_1',
        email: 'team1@example.com',
        role: 'member',
        status: 'active',
      },
    })
    expect((await ctx.runtime.store.listMemberships('usr_team_1'))[0]).toMatchObject({
      workspaceId: DEMO_WORKSPACE_ID,
      role: 'member',
      status: 'active',
    })
  })

  it('keeps disabled members manageable without consuming a seat', async () => {
    await seedUser('usr_disabled_team', 'disabled-team@example.com', 'Disabled Member')
    expect((await add('disabled-team@example.com')).status).toBe(201)
    const memberSession = await ctx.auth.issueSession('usr_disabled_team', 'test')
    const disabled = await ctx.app.request('/v1/me', {
      method: 'DELETE',
      headers: { authorization: `Bearer ${memberSession.accessToken}` },
    })
    expect(disabled.status).toBe(204)

    const response = await members()
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      members: Array<{ userId: string; status: string; disabled: boolean }>
      seats: { used: number; max: number }
    }
    expect(body.seats).toEqual({ used: 1, pending: 0, max: 5 })
    expect(body.members.find((member) => member.userId === 'usr_disabled_team')).toMatchObject({
      userId: 'usr_disabled_team',
      status: 'active',
      disabled: true,
    })

    const removed = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/members/usr_disabled_team`,
      { method: 'DELETE', headers: auth() },
    )
    expect(removed.status).toBe(204)
  })

  it('keeps owners immutable and forbids self team mutation', async () => {
    const ownerRole = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/members/${DEMO_USER_ID}`,
      { method: 'PATCH', headers: auth(), body: JSON.stringify({ role: 'member' }) },
    )
    expect(ownerRole.status).toBe(409)
    const ownerDelete = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/members/${DEMO_USER_ID}`,
      { method: 'DELETE', headers: auth() },
    )
    expect(ownerDelete.status).toBe(409)
  })

  it('members cannot read the team, while an owner can promote them to admin', async () => {
    await seedUser('usr_team_2', 'team2@example.com', 'Team Two')
    await add('team2@example.com')
    const memberSession = await ctx.auth.issueSession('usr_team_2', 'test')
    const memberHeaders = { authorization: `Bearer ${memberSession.accessToken}` }
    expect(
      (
        await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/members`, {
          headers: memberHeaders,
        })
      ).status,
    ).toBe(403)

    const promoted = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/members/usr_team_2`,
      { method: 'PATCH', headers: auth(), body: JSON.stringify({ role: 'admin' }) },
    )
    expect(promoted.status).toBe(200)
    expect(await promoted.json()).toMatchObject({ member: { role: 'admin' } })
    expect(
      (
        await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/members`, {
          headers: memberHeaders,
        })
      ).status,
    ).toBe(200)
  })

  it('suspends a non-owner member and removes their workspace access', async () => {
    await seedUser('usr_team_3', 'team3@example.com')
    await add('team3@example.com')
    const memberSession = await ctx.auth.issueSession('usr_team_3', 'test')
    const removed = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/members/usr_team_3`,
      { method: 'DELETE', headers: auth() },
    )
    expect(removed.status).toBe(204)
    const me = await ctx.app.request('/v1/me', {
      headers: { authorization: `Bearer ${memberSession.accessToken}` },
    })
    expect(((await me.json()) as MeDto).workspaces).toHaveLength(0)
  })

  it('serializes concurrent additions at the maxUsers boundary', async () => {
    for (let index = 1; index <= 5; index += 1)
      await seedUser(`usr_race_${index}`, `race${index}@example.com`)
    for (let index = 1; index <= 3; index += 1)
      expect((await add(`race${index}@example.com`)).status).toBe(201)

    const competing = await Promise.all([add('race4@example.com'), add('race5@example.com')])
    expect(competing.map((response) => response.status).sort()).toEqual([201, 409])
    const current = await members()
    expect(await current.json()).toMatchObject({ seats: { used: 5, max: 5 } })
  })

  it('keeps team membership visible for workspaces created after bootstrap', async () => {
    const workspaceId = 'ws_later_team'
    await ctx.runtime.store.createOwnedWorkspace(
      {
        id: workspaceId,
        name: 'Later team',
        status: 'active',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru-RU',
        isDemo: false,
        entitlements: MVP_ENTITLEMENTS,
      },
      DEMO_USER_ID,
    )
    const response = await members(workspaceId)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      members: [{ userId: DEMO_USER_ID, role: 'owner', status: 'active' }],
      seats: { used: 1, max: MVP_ENTITLEMENTS.maxUsers },
    })
  })
})
