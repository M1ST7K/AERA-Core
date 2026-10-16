import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import type { AuthSessionDto, MeDto } from '@aera/contracts'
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
  await ctx.auth.store.ensureUser({
    id,
    email,
    displayName,
    createdAt: at,
    emailVerifiedAt: at,
  })
}

async function members() {
  return ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/members`, { headers: auth() })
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

  it('lists the real owner and lets the owner add an existing registered user', async () => {
    const initial = await members()
    expect(initial.status).toBe(200)
    expect(await initial.json()).toMatchObject({
      members: [{ userId: DEMO_USER_ID, role: 'owner', status: 'active' }],
      seats: { used: 1, max: 5 },
    })

    await seedUser('usr_team_1', 'team1@example.com', 'Team One')
    const added = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/members`, {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({ email: 'team1@example.com', role: 'member' }),
    })
    expect(added.status).toBe(201)
    expect(await added.json()).toMatchObject({
      member: { userId: 'usr_team_1', email: 'team1@example.com', role: 'member', status: 'active' },
    })
    expect((await ctx.runtime.store.listMemberships('usr_team_1'))[0]).toMatchObject({
      workspaceId: DEMO_WORKSPACE_ID,
      role: 'member',
      status: 'active',
    })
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
    await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/members`, {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({ email: 'team2@example.com', role: 'member' }),
    })
    const memberSession = await ctx.auth.issueSession('usr_team_2', 'test')
    const memberHeaders = { authorization: `Bearer ${memberSession.accessToken}` }
    expect(
      (await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/members`, { headers: memberHeaders }))
        .status,
    ).toBe(403)

    const promoted = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/members/usr_team_2`,
      { method: 'PATCH', headers: auth(), body: JSON.stringify({ role: 'admin' }) },
    )
    expect(promoted.status).toBe(200)
    expect(await promoted.json()).toMatchObject({ member: { role: 'admin' } })
    expect(
      (await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/members`, { headers: memberHeaders }))
        .status,
    ).toBe(200)
  })

  it('suspends a non-owner member and removes their workspace access', async () => {
    await seedUser('usr_team_3', 'team3@example.com')
    await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/members`, {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({ email: 'team3@example.com', role: 'member' }),
    })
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

  it('enforces the workspace maxUsers entitlement', async () => {
    for (let index = 1; index <= 4; index += 1) {
      const id = `usr_slot_${index}`
      const email = `slot${index}@example.com`
      await seedUser(id, email)
      const response = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/members`, {
        method: 'POST',
        headers: auth(),
        body: JSON.stringify({ email, role: 'member' }),
      })
      expect(response.status).toBe(201)
    }
    await seedUser('usr_slot_over', 'slot-over@example.com')
    const overflow = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/members`, {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({ email: 'slot-over@example.com', role: 'member' }),
    })
    expect(overflow.status).toBe(409)
    expect(await overflow.json()).toMatchObject({ error: { code: 'ENTITLEMENT_EXCEEDED' } })
  })
})
