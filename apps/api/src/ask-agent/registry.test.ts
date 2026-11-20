import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import type * as Domain from '@aera/domain'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { bootstrapDemoApi } from '../bootstrap'
import { createLoopbackExecutor } from './executor'
import { ASK_AGENT_TOOLS, permittedTools, toolPermitted, type AskToolDefinition } from './registry'

/**
 * Permission parity (plan §2.1): for every tool and role, the registry permits the tool exactly
 * when its route answers instead of 403. A permission is withdrawn from `member` one at a time
 * (the route and the registry read the same role matrix), so a tool that requires more or less
 * than its route checks fails here.
 */

const denied = new Set<string>()
vi.mock('@aera/domain', async (original) => {
  const actual = await original<typeof Domain>()
  return {
    ...actual,
    workspaceRoleHasPermission: (
      role: Parameters<typeof actual.workspaceRoleHasPermission>[0],
      permission: Parameters<typeof actual.workspaceRoleHasPermission>[1],
    ) =>
      role === 'member' && denied.has(permission)
        ? false
        : actual.workspaceRoleHasPermission(role, permission),
  }
})

const { workspacePermissionsForRole } = await import('@aera/domain')

const AT = new Date('2026-11-19T10:00:00.000Z')
let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let owner: string
const tokens: Record<'owner' | 'admin' | 'member', string> = { owner: '', admin: '', member: '' }
let ownerDealId = ''

const W = `/v1/workspaces/${DEMO_WORKSPACE_ID}`
const call = async (method: string, path: string, token: string, body?: unknown) => {
  const response = await ctx.app.request(`${W}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

async function addMember(id: string, role: 'admin' | 'member') {
  const at = AT.toISOString()
  await ctx.auth.store.ensureUser({
    id,
    email: `${id}@aera.invalid`,
    displayName: id,
    createdAt: at,
    emailVerifiedAt: at,
  })
  await ctx.runtime.store.addMembership({ workspaceId: DEMO_WORKSPACE_ID, userId: id, role })
  return (await ctx.auth.issueSession(id, 'test')).accessToken
}

const SAMPLE: Record<string, (ids: { deal: string }) => Record<string, unknown>> = {
  'metrics.values': () => ({ metricIds: ['a.verified_paid_revenue'], period: { days: 7 } }),
  'revenue.summary': () => ({ period: { days: 30 } }),
  'metrics.breakdown': () => ({ metricId: 'crm.won_amount', by: 'owner' }),
  'records.search': () => ({ object: 'deal' }),
  'records.get': (ids) => ({ object: 'deal', id: ids.deal }),
  'records.funnel': () => ({}),
  'deals.stale': () => ({}),
  'tasks.list': () => ({ mine: true }),
  'tasks.analytics': () => ({}),
  'inbox.list': () => ({ attention: 'reply' }),
  'calendar.events': () => ({ days: 7 }),
  'service.tickets': () => ({ sla: 'breached', open: true }),
  'service.sla': () => ({ days: 7 }),
  'leads.list': () => ({ status: 'new' }),
  'reminders.list': () => ({ minDaysOverdue: 7 }),
  'reports.list': () => ({}),
  'sources.list': () => ({}),
  'marketing.channels': () => ({ period: { days: 30 } }),
  'payments.top': () => ({ period: { days: 90 } }),
  'sales.forecast': () => ({}),
  'sales.plans': () => ({}),
}

async function routeStatus(tool: AskToolDefinition<Record<string, unknown>>, token: string) {
  const args = tool.input.parse(SAMPLE[tool.name]!({ deal: ownerDealId })) as Record<
    string,
    unknown
  >
  const { path, query } = tool.request(args, { locale: 'ru', at: AT, actorId: 'x' })
  const search = new URLSearchParams(query).toString()
  return (await call('GET', `${path}${search ? `?${search}` : ''}`, token)).status
}

beforeAll(async () => {
  ctx = await bootstrapDemoApi({ now: () => AT })
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  owner = ((await session.json()) as AuthSessionDto).accessToken
  tokens.owner = owner
  tokens.admin = await addMember('usr_admin', 'admin')
  tokens.member = await addMember('usr_rep', 'member')
  // The leads module answers only once automation is switched on for the workspace.
  expect(
    (await call('PUT', '/automation/settings', owner, { automationEnabled: true })).status,
  ).toBe(200)
  const deal = await call('POST', '/crm/deals', owner, { name: 'Ромашка', amountMinor: 15_000_000 })
  ownerDealId = deal.body.record.id
})

describe('Ask agent registry', () => {
  it('has a sample, a strict schema and GET-only reads for every tool', () => {
    for (const tool of ASK_AGENT_TOOLS as unknown as AskToolDefinition<Record<string, unknown>>[]) {
      expect(SAMPLE[tool.name], tool.name).toBeDefined()
      expect(tool.kind).toBe('read')
      expect(tool.requires.length).toBeGreaterThan(0)
      expect(
        tool.input.safeParse({ ...SAMPLE[tool.name]!({ deal: 'd_1' }), extra: 1 }).success,
      ).toBe(false)
    }
  })

  it('caps row limits on list tools', () => {
    const search = permittedTools('owner').find((tool) => tool.name === 'records.search')!
    expect(search.input.safeParse({ object: 'deal', limit: 26 }).success).toBe(false)
    expect(search.input.safeParse({ object: 'deal', limit: 25 }).success).toBe(true)
    const tasks = permittedTools('owner').find((tool) => tool.name === 'tasks.list')!
    expect(tasks.input.safeParse({ limit: 100 }).success).toBe(false)
    const values = permittedTools('owner').find((tool) => tool.name === 'metrics.values')!
    expect(values.input.safeParse({ metricIds: Array(9).fill('a.customers') }).success).toBe(false)
  })

  it('permits a tool for a role exactly when its route answers that role', async () => {
    for (const tool of ASK_AGENT_TOOLS as unknown as AskToolDefinition<Record<string, unknown>>[])
      for (const role of ['owner', 'admin', 'member'] as const) {
        const status = await routeStatus(tool, tokens[role])
        expect([tool.name, role, status !== 403]).toEqual([
          tool.name,
          role,
          toolPermitted(tool, role),
        ])
        expect(status, `${tool.name} as ${role}`).toBe(toolPermitted(tool, role) ? 200 : 403)
      }
  }, 120_000)

  it('requires exactly the permissions its route checks', async () => {
    const memberPermissions = workspacePermissionsForRole('member').filter(
      (permission) => permission !== 'workspace.read',
    )
    for (const tool of ASK_AGENT_TOOLS as unknown as AskToolDefinition<Record<string, unknown>>[]) {
      for (const permission of memberPermissions) {
        denied.clear()
        denied.add(permission)
        const status = await routeStatus(tool, tokens.member)
        expect([tool.name, permission, status === 403]).toEqual([
          tool.name,
          permission,
          !toolPermitted(tool, 'member'),
        ])
      }
    }
    denied.clear()
  }, 300_000)
})

describe('Ask agent loopback executor', () => {
  it('shows a member with an «own deals» permission set only their own deals', async () => {
    await call('POST', '/crm/deals', tokens.member, { name: 'Вектор', amountMinor: 5_000_000 })
    const created = await call('POST', '/access/permission-sets', owner, {
      name: 'Только свои',
      grants: {
        deal: { read: 'own', create: 'own', update: 'own', delete: 'none', export: 'none' },
        '*': { read: 'all', create: 'own', update: 'own', delete: 'own', export: 'none' },
      },
    })
    expect(created.status).toBe(201)
    const assigned = await call('PUT', '/access/assignments/usr_rep', owner, {
      permissionSetId: created.body.permissionSet.permissionSetId,
    })
    expect(assigned.status).toBe(200)

    const audit: string[] = []
    const executorFor = (token: string, actorId: string, role: 'owner' | 'member') =>
      createLoopbackExecutor({
        app: ctx.app,
        authorization: `Bearer ${token}`,
        workspaceId: DEMO_WORKSPACE_ID,
        actorId,
        role,
        locale: 'ru',
        at: AT,
        audit: (event) => {
          audit.push(`${event.tool}:${event.state}:${event.rows}`)
        },
      })
    const names = (result: Awaited<ReturnType<ReturnType<typeof executorFor>['call']>>) => {
      const records = result.projection?.blocks.find((block) => block.type === 'records')
      return records?.type === 'records' ? records.items.map((item) => item.title) : []
    }

    const member = await executorFor(tokens.member, 'usr_rep', 'member').call('records.search', {
      object: 'deal',
    })
    expect(member.state).toBe('ok')
    expect(names(member)).toEqual(['Вектор'])
    const searchForOther = await executorFor(tokens.member, 'usr_rep', 'member').call(
      'records.search',
      { object: 'deal', q: 'Ромашка' },
    )
    expect(names(searchForOther)).toEqual([])

    const everyone = await executorFor(owner, 'owner', 'owner').call('records.search', {
      object: 'deal',
    })
    expect(names(everyone)).toEqual(expect.arrayContaining(['Ромашка', 'Вектор']))

    // The model's projection never carries the deal's contact channels.
    expect(JSON.stringify(everyone.projection?.model)).not.toMatch(/@/)
    expect(audit).toContain('records.search:ok:1')
  })

  it('rejects unknown tools, extra arguments and a forged role without calling a route', async () => {
    const executor = createLoopbackExecutor({
      app: ctx.app,
      authorization: `Bearer ${tokens.member}`,
      workspaceId: DEMO_WORKSPACE_ID,
      actorId: 'usr_rep',
      role: 'member',
      locale: 'ru',
      at: AT,
    })
    expect((await executor.call('records.delete', {})).state).toBe('invalid')
    expect((await executor.call('records.search', { object: 'deal', sql: '1' })).state).toBe(
      'invalid',
    )
    // The route re-checks the bearer: a member token cannot read another workspace.
    const foreign = createLoopbackExecutor({
      app: ctx.app,
      authorization: `Bearer ${tokens.member}`,
      workspaceId: 'ws_someone_else',
      actorId: 'usr_rep',
      role: 'owner',
      locale: 'ru',
      at: AT,
    })
    expect((await foreign.call('records.search', { object: 'deal' })).state).toBe('not_found')
  })
})
