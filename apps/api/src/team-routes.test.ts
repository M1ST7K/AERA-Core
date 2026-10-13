import type { AuthSessionDto } from '@aera/contracts'
import type { TeamDto } from '@aera/contracts/team'
import type { WorkspaceMembership } from '@aera/domain'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import type { TeamMembershipReader } from './team-routes'

const NOW = new Date('2026-10-13T10:00:00.000Z')

const roster: WorkspaceMembership[] = [
  {
    id: 'mem_team_owner',
    workspaceId: DEMO_WORKSPACE_ID,
    userId: DEMO_USER_ID,
    role: 'owner',
    status: 'active',
    invitedAt: null,
    joinedAt: '2026-10-01T09:00:00.000Z',
    createdAt: '2026-10-01T09:00:00.000Z',
  },
  {
    id: 'mem_team_admin',
    workspaceId: DEMO_WORKSPACE_ID,
    userId: 'user_team_known_admin',
    role: 'admin',
    status: 'active',
    invitedAt: '2026-10-02T09:00:00.000Z',
    joinedAt: '2026-10-03T09:00:00.000Z',
    createdAt: '2026-10-02T09:00:00.000Z',
  },
  {
    id: 'mem_team_invited_missing',
    workspaceId: DEMO_WORKSPACE_ID,
    userId: 'user_team_identity_missing',
    role: 'member',
    status: 'invited',
    invitedAt: '2026-10-04T09:00:00.000Z',
    joinedAt: null,
    createdAt: '2026-10-04T09:00:00.000Z',
  },
  {
    id: 'mem_team_suspended',
    workspaceId: DEMO_WORKSPACE_ID,
    userId: 'user_team_suspended_target',
    role: 'member',
    status: 'suspended',
    invitedAt: '2026-10-05T09:00:00.000Z',
    joinedAt: '2026-10-06T09:00:00.000Z',
    createdAt: '2026-10-05T09:00:00.000Z',
  },
]

let reader: TeamMembershipReader
let listWorkspaceMemberships: ReturnType<typeof vi.fn>

beforeEach(() => {
  listWorkspaceMemberships = vi.fn(async (workspaceId: string) =>
    workspaceId === DEMO_WORKSPACE_ID ? structuredClone(roster) : [],
  )
  reader = { listWorkspaceMemberships }
})

async function setup(teamReader: TeamMembershipReader | undefined = reader) {
  const ctx = await bootstrapDemoApi({
    now: () => NOW,
    ...(teamReader ? { teamReader } : {}),
  })
  await ctx.auth.store.ensureUser({
    id: 'user_team_known_admin',
    email: 'known-admin@aera.invalid',
    displayName: 'Known Admin',
    createdAt: NOW.toISOString(),
    emailVerifiedAt: NOW.toISOString(),
  })
  const response = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  const session = (await response.json()) as AuthSessionDto
  return { ...ctx, ownerAuthorization: `Bearer ${session.accessToken}` }
}

async function teamRequest(
  app: Awaited<ReturnType<typeof bootstrapDemoApi>>['app'],
  authorization: string,
  workspaceId = DEMO_WORKSPACE_ID,
) {
  return app.request(`/v1/workspaces/${workspaceId}/team`, {
    headers: { authorization },
  })
}

describe('Team roster HTTP authority boundary', () => {
  it('projects lifecycle counts and nullable Auth-owned identity for an owner', async () => {
    const ctx = await setup()

    const response = await teamRequest(ctx.app, ctx.ownerAuthorization)
    expect(response.status).toBe(200)
    const body = (await response.json()) as TeamDto

    expect(body.workspaceId).toBe(DEMO_WORKSPACE_ID)
    expect(body.maxUsers).toBe(5)
    expect(body.counts).toEqual({ total: 4, active: 2, invited: 1, suspended: 1 })
    expect(body.members[0]).toMatchObject({
      membershipId: 'mem_team_owner',
      userId: DEMO_USER_ID,
      role: 'owner',
      status: 'active',
      identity: {
        email: 'demo-owner@aera.invalid',
        displayName: 'Демо-владелец',
      },
    })
    expect(body.members[1]?.identity).toEqual({
      email: 'known-admin@aera.invalid',
      displayName: 'Known Admin',
    })
    expect(body.members[2]).toMatchObject({
      membershipId: 'mem_team_invited_missing',
      userId: 'user_team_identity_missing',
      status: 'invited',
      identity: null,
    })
    expect(listWorkspaceMemberships).toHaveBeenCalledWith(DEMO_WORKSPACE_ID)
  })

  it('allows an active admin because members.read is existing RBAC authority', async () => {
    const ctx = await setup()
    const userId = 'user_team_request_admin'
    const session = await ctx.auth.issueSession(userId, 'test')
    await ctx.runtime.store.addMembership({
      workspaceId: DEMO_WORKSPACE_ID,
      userId,
      role: 'admin',
      status: 'active',
    })

    const response = await teamRequest(ctx.app, `Bearer ${session.accessToken}`)
    expect(response.status).toBe(200)
    expect(listWorkspaceMemberships).toHaveBeenCalledTimes(1)
  })

  it('denies member, foreign and suspended requesters before reading the roster', async () => {
    const ctx = await setup()

    const memberId = 'user_team_request_member'
    const memberSession = await ctx.auth.issueSession(memberId, 'test')
    await ctx.runtime.store.addMembership({
      workspaceId: DEMO_WORKSPACE_ID,
      userId: memberId,
      role: 'member',
      status: 'active',
    })
    const member = await teamRequest(ctx.app, `Bearer ${memberSession.accessToken}`)
    expect(member.status).toBe(403)

    const foreignSession = await ctx.auth.issueSession('user_team_request_foreign', 'test')
    const foreign = await teamRequest(ctx.app, `Bearer ${foreignSession.accessToken}`)
    expect(foreign.status).toBe(404)

    const suspendedId = 'user_team_request_suspended'
    const suspendedSession = await ctx.auth.issueSession(suspendedId, 'test')
    await ctx.runtime.store.addMembership({
      workspaceId: DEMO_WORKSPACE_ID,
      userId: suspendedId,
      role: 'admin',
      status: 'suspended',
    })
    const suspended = await teamRequest(ctx.app, `Bearer ${suspendedSession.accessToken}`)
    expect(suspended.status).toBe(404)

    expect(listWorkspaceMemberships).not.toHaveBeenCalled()
  })

  it('fails closed if a broken reader crosses the workspace boundary', async () => {
    const brokenReader: TeamMembershipReader = {
      listWorkspaceMemberships: vi.fn(async () => [
        {
          ...roster[0]!,
          workspaceId: 'ws_wrong_team',
        },
      ]),
    }
    const ctx = await setup(brokenReader)

    const response = await teamRequest(ctx.app, ctx.ownerAuthorization)
    expect(response.status).toBe(503)
    expect((await response.json()).error.code).toBe('TEAM_UNAVAILABLE')
  })

  it('fails closed when the Team read model is not composed', async () => {
    const ctx = await setup(undefined)

    const response = await teamRequest(ctx.app, ctx.ownerAuthorization)
    expect(response.status).toBe(503)
    expect((await response.json()).error.code).toBe('TEAM_UNAVAILABLE')
  })
})
