import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_USER_ID as DEMO_OWNER, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import type * as Domain from '@aera/domain'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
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
  'deals.pipelines': () => ({}),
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

/**
 * ADR-025 step 7 / ADR-023 negative tests: an internal write runs only from a button
 * confirmation of exactly the proposed arguments, once, by the same person and session,
 * before expiry, while the role still allows it.
 */
describe('Ask pending actions', () => {
  let app: Awaited<ReturnType<typeof bootstrapDemoApi>>
  let clock: Date
  let ownerToken: string
  let repToken: string
  const meter = {
    usage: () => ({
      limit: 500,
      used: 0,
      remaining: 500,
      periodStart: AT.toISOString(),
      periodEnd: AT.toISOString(),
    }),
    getUsage: async () => meter.usage(),
    consume: async () => ({ allowed: true, usage: meter.usage() }),
  }
  const req = async (method: string, path: string, token: string, body?: unknown) => {
    const response = await app.app.request(`${W}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    return { status: response.status, body: text ? JSON.parse(text) : null }
  }
  const ask = async (message: string, token = ownerToken) => {
    const answer = await req('POST', '/ask-aera', token, { message })
    const action = (answer.body?.blocks ?? []).find(
      (block: { type: string }) => block.type === 'action',
    )
    return {
      answer,
      action: action?.pendingAction as
        { id: string; argsHash: string; status: string; editable: unknown[] } | undefined,
    }
  }
  const confirm = (
    action: { id: string; argsHash: string },
    token = ownerToken,
    argsHash = action.argsHash,
  ) => req('POST', `/ask-aera/actions/${action.id}/confirm`, token, { argsHash })
  const tasks = async () =>
    (await req('GET', '/tasks?limit=50', ownerToken)).body.items as Array<{
      title: string
      origin: string
    }>

  beforeEach(async () => {
    vi.stubEnv('AERA_ASK_AGENT', 'true')
    clock = new Date(AT)
    app = await bootstrapDemoApi({
      now: () => clock,
      aiRequests: meter as never,
      billingReader: {
        getSubscriptionAccess: async (workspaceId: string) => ({
          workspaceId,
          status: 'ACTIVE' as const,
          currentPeriodEnd: '2027-01-01T00:00:00.000Z',
        }),
      },
    })
    const session = await app.app.request('/v1/auth/demo-session', { method: 'POST' })
    ownerToken = ((await session.json()) as AuthSessionDto).accessToken
    const at = AT.toISOString()
    await app.auth.store.ensureUser({
      id: 'usr_rep',
      email: 'rep@aera.invalid',
      displayName: 'rep',
      createdAt: at,
      emailVerifiedAt: at,
    })
    await app.runtime.store.addMembership({
      workspaceId: DEMO_WORKSPACE_ID,
      userId: 'usr_rep',
      role: 'member',
    })
    repToken = (await app.auth.issueSession('usr_rep', 'test')).accessToken
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    denied.clear()
  })

  it('proposes a task, creates it once on a button confirmation and refuses a replay', async () => {
    const { action } = await ask('Создай задачу позвонить «Вектору» завтра в 11')
    expect(action).toMatchObject({ status: 'proposed' })
    expect(await tasks()).toEqual([])
    const first = await confirm(action!)
    expect(first.status).toBe(200)
    expect(first.body.action).toMatchObject({
      status: 'confirmed',
      result: { href: expect.stringMatching(/^\/work\/tasks\//) },
    })
    const created = (await tasks()).filter((task) => task.title.includes('позвонить'))
    expect(created).toHaveLength(1)
    expect(created[0]!.origin).toBe('AI')
    // Replay of the same confirmation: refused, nothing created twice.
    expect((await confirm(action!)).status).toBe(409)
    expect((await tasks()).filter((task) => task.title.includes('позвонить'))).toHaveLength(1)
    // History shows the card's live state, not the state it was saved in.
    const history = await req('GET', '/ask-aera/history', ownerToken)
    const saved = history.body.messages.flatMap(
      (message: { blocks?: Array<{ type: string; pendingAction?: { status: string } }> }) =>
        message.blocks ?? [],
    )
    expect(
      saved.find((block: { type: string }) => block.type === 'action')?.pendingAction?.status,
    ).toBe('confirmed')
    const audit = (await (await app.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)).listAudit()).map(
      (entry) => entry.action,
    )
    expect(audit).toEqual(
      expect.arrayContaining(['ask_aera_action_proposed', 'ask_aera_action_confirmed']),
    )
  })

  it('lets only one of two simultaneous confirmations win', async () => {
    const { action } = await ask('Напомни мне отправить договор завтра в 9')
    const results = await Promise.all([confirm(action!), confirm(action!)])
    expect(results.map((result) => result.status).sort()).toEqual([200, 409])
    expect((await tasks()).filter((task) => task.title.includes('договор'))).toHaveLength(1)
  })

  it('refuses another user, other arguments, another session, an expired card and a typed «да»', async () => {
    const { action } = await ask('Создай задачу подготовить отчёт')
    expect((await confirm(action!, repToken)).status).toBe(404)
    expect((await confirm(action!, ownerToken, 'f'.repeat(64))).status).toBe(409)
    const otherSession = (await app.auth.issueSession(DEMO_OWNER, 'other-device')).accessToken
    expect((await confirm(action!, otherSession)).status).toBe(409)
    expect((await req('POST', '/ask-aera', ownerToken, { message: 'да' })).body.kind).toBe(
      'confirmation_required',
    )
    clock = new Date(AT.getTime() + 31 * 60_000)
    // Access tokens are short-lived; a fresh one of the same person still meets an expired card.
    ownerToken = (await app.auth.issueSession(DEMO_OWNER, 'later')).accessToken
    const late = await confirm(action!)
    expect(late.status).toBe(410)
    expect(
      (await req('GET', `/ask-aera/actions/${action!.id}`, ownerToken)).body.action.status,
    ).toBe('expired')
    expect(await tasks()).toEqual([])
  })

  it('fails closed when the role lost the right after the proposal', async () => {
    const { action } = await ask('Создай задачу проверить оплату', repToken)
    expect(action).toBeDefined()
    denied.add('tasks.write')
    expect((await confirm(action!, repToken)).status).toBe(403)
    denied.clear()
    expect(await tasks()).toEqual([])
    expect((await req('GET', `/ask-aera/actions/${action!.id}`, repToken)).body.action.status).toBe(
      'proposed',
    )
  })

  it('rejects, and revises into a new proposal the old card can no longer confirm', async () => {
    const rejected = (await ask('Создай задачу А')).action!
    expect(
      (await req('POST', `/ask-aera/actions/${rejected.id}/reject`, ownerToken)).body.action.status,
    ).toBe('rejected')
    expect((await confirm(rejected)).status).toBe(409)
    const first = (await ask('Создай задачу позвонить клиенту')).action!
    const revised = await req('POST', `/ask-aera/actions/${first.id}/revise`, ownerToken, {
      patch: { title: 'Позвонить клиенту до обеда' },
    })
    expect(revised.status).toBe(201)
    expect(revised.body.action.id).not.toBe(first.id)
    expect(revised.body.action.argsHash).not.toBe(first.argsHash)
    expect((await confirm(first)).status).toBe(409)
    expect((await confirm(revised.body.action)).status).toBe(200)
    expect((await tasks()).map((task) => task.title)).toEqual(['Позвонить клиенту до обеда'])
    expect(
      (
        await req('POST', `/ask-aera/actions/${revised.body.action.id}/revise`, ownerToken, {
          patch: { ownerId: 'x' },
        })
      ).status,
    ).toBe(409)
  })

  it('moves a deal stage with a version check and adds a note to a deal', async () => {
    const pipelines = (await req('GET', '/crm/pipelines', ownerToken)).body.pipelines
    const stages = pipelines[0].stages as Array<{ id: string; name: string }>
    const deal = (await req('POST', '/crm/deals', ownerToken, { name: 'Ромашка' })).body.record
    const target = stages[2]!
    const { action } = await ask(`Переведи сделку «Ромашка» на этап «${target.name}»`)
    expect(action).toBeDefined()
    expect((await confirm(action!)).status).toBe(200)
    const moved = (await req('GET', `/crm/deals/${deal.id}`, ownerToken)).body.record
    expect(moved.stageId).toBe(target.id)

    // The deal changed after the proposal: the stale card fails instead of overwriting.
    const stale = (await ask(`Переведи сделку «Ромашка» на этап «${stages[1]!.name}»`)).action!
    await req('POST', `/crm/deals/${deal.id}/stage`, ownerToken, {
      stageId: stages[3]!.id,
      expectedVersion: moved.version,
    })
    const conflict = await confirm(stale)
    expect(conflict.status).toBe(409)
    expect(conflict.body.action).toMatchObject({ status: 'failed', failure: 'VERSION_CONFLICT' })

    const note = (await ask('Добавь заметку к сделке «Ромашка»: клиент просит скидку')).action!
    expect((await confirm(note)).status).toBe(200)
    const notes = await req('GET', `/notes?entityType=deal&entityId=${deal.id}`, ownerToken)
    expect(JSON.stringify(notes.body)).toContain('клиент просит скидку')
  })

  it('changes a deal value and puts a meeting into the own calendar only after «Да»', async () => {
    const deal = (
      await req('POST', '/crm/deals', ownerToken, { name: 'Ромашка', amountMinor: 10_000_000 })
    ).body.record
    const amount = (await ask('Поставь сумму сделки «Ромашка» 150 000')).action!
    expect((await req('GET', `/crm/deals/${deal.id}`, ownerToken)).body.record.amountMinor).toBe(
      10_000_000,
    )
    expect((await confirm(amount)).status).toBe(200)
    expect((await req('GET', `/crm/deals/${deal.id}`, ownerToken)).body.record.amountMinor).toBe(
      15_000_000,
    )

    const meeting = (await ask('Поставь встречу с «Ромашка» в четверг в 15:00')).action!
    expect(meeting).toBeDefined()
    expect((await confirm(meeting)).status).toBe(200)
    const week = await req(
      'GET',
      `/calendar?from=${AT.toISOString()}&to=${new Date(AT.getTime() + 8 * 86_400_000).toISOString()}`,
      ownerToken,
    )
    const events = week.body.events as Array<{
      title: string
      guestEmail: string | null
      dealId: string | null
    }>
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ guestEmail: null, dealId: deal.id })
  })

  it('sends the legacy deal-action proposal to the one pending-action path while the flag is on', async () => {
    const legacy = await req('POST', '/ask-aera/crm-actions', ownerToken, {
      message: 'Переведи сделку «Ромашка» на этап «Договор»',
    })
    expect(legacy.status).toBe(409)
    expect(legacy.body.error.code).toBe('ASK_ACTIONS_ENABLED')
    vi.stubEnv('AERA_ASK_AGENT', 'false')
    const off = await req('POST', '/ask-aera/crm-actions', ownerToken, { message: 'Привет' })
    expect(off.body.error.code).toBe('ACTION_NOT_UNDERSTOOD')
  })

  it('keeps writes to outside systems and client messages on the fail-closed answer', async () => {
    expect((await ask('Создай задачу в amoCRM для клиента')).action).toBeUndefined()
    expect((await ask('Напомни об оплате всем, кто просрочил неделю')).action).toBeUndefined()
    expect(
      (await ask('Ответь клиенту из последнего чата, что заказ отправлен')).action,
    ).toBeUndefined()
  })
})
