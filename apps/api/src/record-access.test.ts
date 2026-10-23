import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let ownerToken: string

const base = `/v1/workspaces/${DEMO_WORKSPACE_ID}/access`
const headers = (token = ownerToken) => ({
  authorization: `Bearer ${token}`,
  'content-type': 'application/json',
})
const line = (read: string, create: string, update: string, del: string, exp: string) => ({
  read,
  create,
  update,
  delete: del,
  export: exp,
})

async function member(id: string, role: 'admin' | 'member') {
  const at = new Date().toISOString()
  await ctx.auth.store.ensureUser({
    id,
    email: `${id}@example.com`,
    displayName: id,
    createdAt: at,
    emailVerifiedAt: at,
  })
  const added = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/members`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ email: `${id}@example.com`, role }),
  })
  expect(added.status).toBe(201)
  return (await ctx.auth.issueSession(id, 'test')).accessToken
}

const call = (path: string, method = 'GET', body?: unknown, token = ownerToken) =>
  ctx.app.request(`${base}${path}`, {
    method,
    headers: headers(token),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

beforeEach(async () => {
  ctx = await bootstrapDemoApi()
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  ownerToken = ((await session.json()) as AuthSessionDto).accessToken
})

describe('record access API', () => {
  it('shows role defaults before anything is configured', async () => {
    const response = await call('')
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      objects: ['contact', 'company', 'deal', 'task', 'note'],
      teams: [],
      permissionSets: [],
      roleDefaults: { member: line('all', 'own', 'own', 'own', 'none') },
      canManageTeams: true,
      canManagePermissionSets: true,
    })
  })

  it('lets the owner create a set, assign it and records the before/after in the audit log', async () => {
    const memberToken = await member('usr_rep', 'member')
    const created = await call('/permission-sets', 'POST', {
      name: 'Менеджер продаж',
      grants: {
        deal: line('team', 'own', 'own', 'none', 'none'),
        '*': line('all', 'own', 'own', 'own', 'none'),
      },
    })
    expect(created.status).toBe(201)
    const { permissionSet } = (await created.json()) as {
      permissionSet: { permissionSetId: string }
    }

    const team = await call('/teams', 'POST', { name: 'Москва', memberUserIds: ['usr_rep'] })
    expect(team.status).toBe(201)
    expect(
      (
        await call('/assignments/usr_rep', 'PUT', {
          permissionSetId: permissionSet.permissionSetId,
        })
      ).status,
    ).toBe(200)

    const me = await call('/me', 'GET', undefined, memberToken)
    expect(await me.json()).toMatchObject({
      role: 'member',
      permissionSet: { name: 'Менеджер продаж' },
      grants: {
        deal: { read: { scope: 'team', source: 'permission_set' }, delete: { scope: 'none' } },
      },
    })

    const explain = await call(
      '/explain?objectType=deal&action=delete',
      'GET',
      undefined,
      memberToken,
    )
    expect(await explain.json()).toMatchObject({
      resolved: { scope: 'none', permissionSetId: permissionSet.permissionSetId },
      grantedToAllBy: [
        { kind: 'role', role: 'owner' },
        { kind: 'role', role: 'admin' },
      ],
    })

    expect((await call(`/permission-sets/${permissionSet.permissionSetId}`, 'DELETE')).status).toBe(
      409,
    )

    const repo = await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    const actions = (await repo.listAudit()).map((entry) => entry.action)
    expect(actions).toEqual(
      expect.arrayContaining([
        'permission_set_changed',
        'access_team_changed',
        'access_assignment_changed',
      ]),
    )
  })

  it('keeps teams, permission sets and assignments owner-only', async () => {
    const adminToken = await member('usr_admin', 'admin')
    const memberToken = await member('usr_member', 'member')
    const body = { name: 'Чтение', grants: { '*': line('all', 'none', 'none', 'none', 'none') } }
    expect((await call('/permission-sets', 'POST', body, adminToken)).status).toBe(403)
    expect(
      (await call('/assignments/usr_admin', 'PUT', { permissionSetId: null }, adminToken)).status,
    ).toBe(403)
    // Team membership widens `team` scope, so an admin cannot regroup people either.
    expect((await call('/teams', 'POST', { name: 'Админы' }, adminToken)).status).toBe(403)
    expect((await call('/teams', 'POST', { name: 'Свои' }, memberToken)).status).toBe(403)
    expect((await call('', 'GET', undefined, memberToken)).status).toBe(403)
    // A member may ask why they are refused, but not about someone else.
    expect(
      (await call('/explain?objectType=deal&action=read', 'GET', undefined, memberToken)).status,
    ).toBe(200)
    expect(
      (
        await call(
          `/explain?userId=${DEMO_USER_ID}&objectType=deal&action=read`,
          'GET',
          undefined,
          memberToken,
        )
      ).status,
    ).toBe(403)
  })

  it('refuses to limit the owner, unknown members and invalid grants', async () => {
    const created = await call('/permission-sets', 'POST', {
      name: 'Без экспорта',
      grants: { '*': line('all', 'all', 'all', 'all', 'none') },
    })
    const { permissionSet } = (await created.json()) as {
      permissionSet: { permissionSetId: string }
    }
    expect(
      (
        await call(`/assignments/${DEMO_USER_ID}`, 'PUT', {
          permissionSetId: permissionSet.permissionSetId,
        })
      ).status,
    ).toBe(409)
    expect((await call('/assignments/usr_nobody', 'PUT', { permissionSetId: null })).status).toBe(
      404,
    )
    const bad = await call('/permission-sets', 'POST', {
      name: 'X',
      grants: { deal: line('own', 'own', 'all', 'own', 'own') },
    })
    expect(bad.status).toBe(400)
    expect(await bad.json()).toMatchObject({
      error: { code: 'VALIDATION_FAILED', fields: { 'grants.deal.update': 'INVALID' } },
    })
    expect(
      (await call('/teams', 'POST', { name: 'T', memberUserIds: ['usr_stranger'] })).status,
    ).toBe(400)
    expect(
      (
        await call('/permission-sets', 'POST', {
          name: 'без экспорта',
          grants: { '*': line('all', 'all', 'all', 'all', 'all') },
        })
      ).status,
    ).toBe(409)
  })

  it('does not reveal another workspace', async () => {
    const response = await ctx.app.request('/v1/workspaces/ws_other/access', { headers: headers() })
    expect(response.status).toBe(404)
  })
})
