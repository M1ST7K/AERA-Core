import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_USER_ID as DEMO_OWNER, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import type * as Domain from '@aera/domain'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { bootstrapDemoApi } from '../bootstrap'
import { TelegramInboxAdapter } from '../inbox-providers'
import { createLoopbackExecutor } from './executor'
import {
  detectNoticed,
  noticedDigestTelegramAlerts,
  writeNoticedDigest,
  type NoticedInputs,
} from './noticed'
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

  it("answers «Спросить про это» from the entity, only inside the asker's record scope", async () => {
    const own = await req('POST', '/crm/deals', ownerToken, {
      name: 'Ромашка',
      amountMinor: 10_000_000,
    })
    const about = (id: string) => ({ surface: 'record', ref: { object: 'deal', id } })
    const asked = await req('POST', '/ask-aera', ownerToken, {
      message: 'Что с этой сделкой?',
      about: about(own.body.record.id),
    })
    expect(asked.status).toBe(200)
    expect(JSON.stringify(asked.body.blocks)).toContain('Ромашка')
    // A member limited to own deals asks from the owner's deal: it is not read.
    const set = await req('POST', '/access/permission-sets', ownerToken, {
      name: 'Свои сделки',
      grants: {
        deal: { read: 'own', create: 'own', update: 'own', delete: 'none', export: 'none' },
        '*': { read: 'all', create: 'own', update: 'own', delete: 'own', export: 'none' },
      },
    })
    await req('PUT', '/access/assignments/usr_rep', ownerToken, {
      permissionSetId: set.body.permissionSet.permissionSetId,
    })
    const foreign = await req('POST', '/ask-aera', repToken, {
      message: 'Что с этой сделкой?',
      about: about(own.body.record.id),
    })
    expect(JSON.stringify(foreign.body)).not.toContain('Ромашка')
    expect(JSON.stringify(foreign.body.blocks ?? [])).toMatch(/недоступна/)
    // Only identifiers are accepted.
    expect(
      (
        await req('POST', '/ask-aera', ownerToken, {
          message: 'x',
          about: { surface: 'record', ref: { object: 'deal', id: 'a b' } },
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await req('POST', '/ask-aera', ownerToken, {
          message: 'x',
          about: { surface: 'record', amount: 1 },
        })
      ).status,
    ).toBe(400)
  })

  it('keeps writes to outside systems and client messages on the fail-closed answer', async () => {
    expect((await ask('Создай задачу в amoCRM для клиента')).action).toBeUndefined()
    expect((await ask('Напомни об оплате всем, кто просрочил неделю')).action).toBeUndefined()
    expect(
      (await ask('Ответь клиенту из последнего чата, что заказ отправлен')).action,
    ).toBeUndefined()
  })
})

/**
 * ADR-025 step 8 / ADR-023: writes that reach clients. ≤20 recipients, the exact text hashed
 * into the card, a 10-minute card, record scope per recipient, drafts only for broadcasts,
 * nothing sent without «Да», no blind retry.
 */
describe('Ask sends to clients (T2)', () => {
  const BOT = '123456789:AAEexampleexampleexampleexample1234'
  class Bot {
    sent: Array<{ chat: string; text: string }> = []
    secret = ''
    private readonly real = new TelegramInboxAdapter(async () => new Response('{}'))
    async verify() {
      return { externalId: '42', name: '@shop_bot' }
    }
    async connectWebhook(_token: string, target: { secret: string }) {
      this.secret = target.secret
    }
    async disconnectWebhook() {}
    parse(body: unknown, now: string) {
      return this.real.parse(body, now)
    }
    async send(_token: string, to: { externalChatId: string }, text: string) {
      this.sent.push({ chat: to.externalChatId, text })
      return { state: 'sent' as const, externalMessageId: `out-${this.sent.length}` }
    }
  }
  let api: Awaited<ReturnType<typeof bootstrapDemoApi>>
  let bot: Bot
  let clock: Date
  let ownerToken: string
  const usage = {
    limit: 500,
    used: 0,
    remaining: 500,
    periodStart: AT.toISOString(),
    periodEnd: AT.toISOString(),
  }
  const req = async (method: string, path: string, token: string, body?: unknown) => {
    const response = await api.app.request(`${W}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    return { status: response.status, body: text ? JSON.parse(text) : null }
  }
  type Card = {
    id: string
    argsHash: string
    risk: string
    status: string
    preview: { message?: { text: string; to: unknown[] } }
  }
  const ask = async (message: string, token = ownerToken) => {
    const answer = await req('POST', '/ask-aera', token, { message })
    const card = (answer.body?.blocks ?? []).find(
      (block: { type: string }) => block.type === 'action',
    )?.pendingAction as Card | undefined
    return { text: String(answer.body?.answer ?? ''), card }
  }
  const confirm = (
    card: { id: string; argsHash: string },
    token = ownerToken,
    argsHash = card.argsHash,
  ) => req('POST', `/ask-aera/actions/${card.id}/confirm`, token, { argsHash })
  const chat = async (id: number, text = 'Где мой заказ?') => {
    const response = await api.app.request(`/v1/inbox/hooks/telegram_bot/${channelId}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-telegram-bot-api-secret-token': bot.secret,
      },
      body: JSON.stringify({
        update_id: id,
        message: {
          message_id: id,
          date: 1_794_300_000 + id,
          chat: { id: 7000 + id, type: 'private' },
          from: { id: 7000 + id, is_bot: false, first_name: `Клиент ${id}` },
          text,
        },
      }),
    })
    expect(response.status).toBe(200)
  }
  let channelId = ''
  const connect = async () => {
    const created = await req('POST', '/inbox/channels', ownerToken, {
      provider: 'telegram_bot',
      token: BOT,
    })
    expect(created.status).toBe(201)
    channelId = created.body.channel.id
  }

  beforeEach(async () => {
    vi.stubEnv('AERA_ASK_AGENT', 'true')
    clock = new Date(AT)
    bot = new Bot()
    api = await bootstrapDemoApi({
      now: () => clock,
      aiRequests: { getUsage: async () => usage, consume: async () => ({ allowed: true, usage }) },
      billingReader: {
        getSubscriptionAccess: async (workspaceId: string) => ({
          workspaceId,
          status: 'ACTIVE' as const,
          currentPeriodEnd: '2027-01-01T00:00:00.000Z',
        }),
      },
      inbox: {
        publicBaseUrl: 'https://api.example.test',
        adapters: { telegram_bot: bot as never },
      },
    })
    const session = await api.app.request('/v1/auth/demo-session', { method: 'POST' })
    ownerToken = ((await session.json()) as AuthSessionDto).accessToken
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('shows recipients and the exact text, sends only on «Да», once, and refuses a replay', async () => {
    await connect()
    await chat(1)
    const { card } = await ask('Ответь клиенту из последнего чата, что заказ отправлен')
    expect(card).toMatchObject({ risk: 'T2', status: 'proposed' })
    expect(card!.preview.message).toMatchObject({ text: 'Заказ отправлен.' })
    expect(card!.preview.message!.to).toHaveLength(1)
    expect(bot.sent).toEqual([])
    const done = await confirm(card!)
    expect(done.status).toBe(200)
    expect(done.body.action).toMatchObject({ status: 'confirmed', result: { sent: 1, failed: 0 } })
    expect(bot.sent).toEqual([{ chat: '7001', text: 'Заказ отправлен.' }])
    expect((await confirm(card!)).status).toBe(409)
    expect(bot.sent).toHaveLength(1)
    const audit = (
      await (await api.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)).listAudit()
    ).filter((entry) => entry.action.startsWith('ask_aera_action'))
    expect(audit.map((entry) => entry.action)).toEqual(
      expect.arrayContaining(['ask_aera_action_proposed', 'ask_aera_action_confirmed']),
    )
    expect(
      audit.find((entry) => entry.action === 'ask_aera_action_confirmed')?.details,
    ).toMatchObject({ risk: 'T2', sent: '1' })
  })

  it('sends once when two confirmations race', async () => {
    await connect()
    await chat(1)
    const { card } = await ask('Ответь клиенту из последнего чата, что заказ отправлен')
    const results = await Promise.all([confirm(card!), confirm(card!)])
    expect(results.map((result) => result.status).sort()).toEqual([200, 409])
    expect(bot.sent).toHaveLength(1)
  })

  it('refuses a changed text: an edit is a new card and the old one cannot send', async () => {
    await connect()
    await chat(1)
    const { card } = await ask('Ответь клиенту из последнего чата, что заказ отправлен')
    expect((await confirm(card!, ownerToken, 'c'.repeat(64))).status).toBe(409)
    const revised = await req('POST', `/ask-aera/actions/${card!.id}/revise`, ownerToken, {
      patch: { body: 'Заказ отправлен сегодня курьером.' },
    })
    expect(revised.status).toBe(201)
    expect(revised.body.action.argsHash).not.toBe(card!.argsHash)
    expect((await confirm(card!)).status).toBe(409)
    expect(bot.sent).toEqual([])
    expect((await confirm(revised.body.action)).status).toBe(200)
    expect(bot.sent.map((item) => item.text)).toEqual(['Заказ отправлен сегодня курьером.'])
  })

  it('expires a client card after 10 minutes', async () => {
    await connect()
    await chat(1)
    const { card } = await ask('Ответь клиенту из последнего чата, что заказ отправлен')
    clock = new Date(AT.getTime() + 11 * 60_000)
    ownerToken = (await api.auth.issueSession(DEMO_OWNER, 'later')).accessToken
    expect((await confirm(card!)).status).toBe(410)
    expect(bot.sent).toEqual([])
  })

  it('refuses 21 recipients in one confirmation', async () => {
    await connect()
    for (let id = 1; id <= 21; id += 1) await chat(id)
    const { card, text } = await ask('Ответь всем, кто ждёт ответа: скоро ответим подробно')
    expect(card).toBeUndefined()
    expect(text).toMatch(/не больше 20/)
    expect(bot.sent).toEqual([])
  })

  it("leaves out recipients outside the asker's record scope", async () => {
    await connect()
    await chat(1)
    const at = AT.toISOString()
    await api.auth.store.ensureUser({
      id: 'usr_rep',
      email: 'rep@aera.invalid',
      displayName: 'rep',
      createdAt: at,
      emailVerifiedAt: at,
    })
    await api.runtime.store.addMembership({
      workspaceId: DEMO_WORKSPACE_ID,
      userId: 'usr_rep',
      role: 'member',
    })
    const own = { read: 'own', create: 'own', update: 'own', delete: 'none', export: 'none' }
    const set = await req('POST', '/access/permission-sets', ownerToken, {
      name: 'Свои клиенты',
      grants: { contact: own, '*': { ...own, read: 'all' } },
    })
    await req('PUT', '/access/assignments/usr_rep', ownerToken, {
      permissionSetId: set.body.permissionSet.permissionSetId,
    })
    const repToken = (await api.auth.issueSession('usr_rep', 'test')).accessToken
    const { card, text } = await ask(
      'Ответь клиенту из последнего чата, что заказ отправлен',
      repToken,
    )
    expect(card).toBeUndefined()
    expect(text).toMatch(/вне вашего доступа/)
    expect(bot.sent).toEqual([])
  })

  it('says so when no channel is connected, for chats and for payment reminders', async () => {
    const chats = await ask('Ответь клиенту из последнего чата, что заказ отправлен')
    expect(chats.card).toBeUndefined()
    expect(chats.text).toMatch(/Не подключён ни один канал/)
    const reminders = await ask('Напомни об оплате всем, кто просрочил неделю')
    expect(reminders.card).toBeUndefined()
    expect(reminders.text).toMatch(/Почта для напоминаний не подключена|нет доступа/)
  })

  it('scope-checks every payment-reminder recipient through the invoice client', async () => {
    const mails: Array<{ to: string }> = []
    clock = new Date('2026-10-20T09:00:00.000Z')
    api = await bootstrapDemoApi({
      now: () => clock,
      aiRequests: { getUsage: async () => usage, consume: async () => ({ allowed: true, usage }) },
      billingReader: {
        getSubscriptionAccess: async (workspaceId: string) => ({
          workspaceId,
          status: 'ACTIVE' as const,
          currentPeriodEnd: '2027-01-01T00:00:00.000Z',
        }),
      },
      reminderMail: async (input: { to: string }) => {
        mails.push(input)
        return { acceptanceId: `acc_${mails.length}` }
      },
    })
    ownerToken = (await api.auth.issueSession(DEMO_OWNER, 'test')).accessToken
    const at = clock.toISOString()
    await api.auth.store.ensureUser({
      id: 'usr_rep',
      email: 'rep@aera.invalid',
      displayName: 'rep',
      createdAt: at,
      emailVerifiedAt: at,
    })
    await api.runtime.store.addMembership({
      workspaceId: DEMO_WORKSPACE_ID,
      userId: 'usr_rep',
      role: 'member',
    })
    const repToken = (await api.auth.issueSession('usr_rep', 'test')).accessToken
    // One client owned by the rep, one by the owner; an overdue invoice for each.
    const mine = (
      await req('POST', '/crm/contacts', repToken, { firstName: 'Свой', email: 'own@client.test' })
    ).body.record
    const other = (
      await req('POST', '/crm/contacts', ownerToken, {
        firstName: 'Чужой',
        email: 'other@client.test',
      })
    ).body.record
    const lines = [{ name: 'Работа', quantityMilli: 1000, unitPriceMinor: 9_600_000 }]
    for (const [contact, email] of [
      [mine.id, 'own@client.test'],
      [other.id, 'other@client.test'],
    ] as const) {
      const draft = (
        await req('POST', '/commerce/invoices', ownerToken, {
          currency: 'RUB',
          buyer: { name: email, email, taxId: null },
          lines,
          dueDate: '2026-10-21',
          contactId: contact,
        })
      ).body
      expect(
        (await req('POST', `/commerce/invoices/${draft.id}/issue`, ownerToken, { version: 1 }))
          .status,
      ).toBeLessThan(300)
    }
    // Two weeks later both invoices are overdue.
    clock = new Date('2026-11-05T09:00:00.000Z')
    ownerToken = (await api.auth.issueSession(DEMO_OWNER, 'later')).accessToken
    const lateRep = (await api.auth.issueSession('usr_rep', 'later')).accessToken
    const own = { read: 'own', create: 'own', update: 'own', delete: 'none', export: 'none' }
    const set = await req('POST', '/access/permission-sets', ownerToken, {
      name: 'Свои клиенты',
      grants: { contact: own, '*': { ...own, read: 'all' } },
    })
    await req('PUT', '/access/assignments/usr_rep', ownerToken, {
      permissionSetId: set.body.permissionSet.permissionSetId,
    })

    const asRep = await ask('Напомни об оплате всем, кто просрочил неделю', lateRep)
    expect(asRep.card?.preview.message?.to).toEqual([
      { label: expect.stringContaining('own@client.test'), detail: 'own@client.test' },
    ])
    expect((await confirm(asRep.card!, lateRep)).status).toBe(200)
    expect(mails.map((mail) => mail.to)).toEqual(['own@client.test'])

    const asOwner = await ask('Напомни об оплате всем, кто просрочил неделю')
    expect(asOwner.card?.preview.message?.to).toHaveLength(1)
    expect((asOwner.card?.preview.message as { excluded?: number })?.excluded).toBe(1)
  })

  it('saves a broadcast only as a draft and refuses to start one', async () => {
    const start = await ask('Запусти рассылку всем клиентам')
    expect(start.card).toBeUndefined()
    expect(start.text).toMatch(/только подготовить черновик/)
    const { card } = await ask('Подготовь рассылку неактивным клиентам')
    expect(card).toMatchObject({ risk: 'T1', status: 'proposed' })
    expect((await confirm(card!)).status).toBe(200)
    const list = await req('GET', '/broadcasts', ownerToken)
    const drafts = (list.body.broadcasts as Array<{ status: string }>) ?? []
    expect(drafts).toHaveLength(1)
    expect(drafts[0]!.status).toBe('draft')
    expect(bot.sent).toEqual([])
  })
})

describe('«AERA заметила» (step 10)', () => {
  const day = '2026-11-19'
  let api: Awaited<ReturnType<typeof bootstrapDemoApi>>
  let ownerToken = ''
  const get = async (method: string, path: string, token: string, payload?: unknown) => {
    const response = await api.app.request(`${W}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    })
    const text = await response.text()
    return { status: response.status, body: text ? JSON.parse(text) : null }
  }

  beforeAll(async () => {
    api = await bootstrapDemoApi({
      now: () => AT,
      billingReader: {
        getSubscriptionAccess: async (workspaceId: string) => ({
          workspaceId,
          status: 'ACTIVE' as const,
          currentPeriodEnd: '2027-01-01T00:00:00.000Z',
        }),
      },
    })
    const session = await api.app.request('/v1/auth/demo-session', { method: 'POST' })
    ownerToken = ((await session.json()) as AuthSessionDto).accessToken
    await api.auth.store.ensureUser({
      id: 'usr_rep',
      email: 'rep@aera.invalid',
      displayName: 'rep',
      createdAt: AT.toISOString(),
      emailVerifiedAt: AT.toISOString(),
    })
    await api.runtime.store.addMembership({
      workspaceId: DEMO_WORKSPACE_ID,
      userId: 'usr_rep',
      role: 'member',
    })
  })
  const all: NoticedInputs = {
    revenue: { current: 50_000_00, previous: 100_000_00, currency: 'RUB' },
    staleDeals: { count: 6, maxIdleDays: 41, top: 'Ромашка' },
    overdueInvoices: { count: 2, balance: null, currency: null, maxDays: 12 },
    unansweredChats: { count: 3 },
    overdueTasks: { count: 9 },
  }

  it('finds at most five, one per kind, most severe first; unknown is skipped, never 0', () => {
    const items = detectNoticed(all, { locale: 'ru', day })
    expect(items.map((item) => item.kind)).toEqual([
      'revenue_drop',
      'stale_deals',
      'overdue_invoices',
      'unanswered_chats',
      'overdue_tasks',
    ])
    expect(new Set(items.map((item) => item.kind)).size).toBe(items.length)
    expect(items.map((item) => item.id)).toContain(`revenue_drop:${day}`)
    const drop = items.find((item) => item.kind === 'revenue_drop')!
    expect([drop.title, drop.revenueType, drop.severity]).toEqual([
      'Выручка упала на 50%',
      'VERIFIED_PAID',
      'high',
    ])
    // Invoices in two currencies have no one total: «—», and debt is never revenue.
    const debt = items.find((item) => item.kind === 'overdue_invoices')!
    expect([debt.value, debt.revenueType]).toEqual([null, 'RECEIVABLE'])
    expect(debt.detail).toContain('Общую сумму не сложить')
    expect(
      detectNoticed(
        { ...all, revenue: { current: 10, previous: null, currency: 'RUB' } },
        { locale: 'ru', day },
      ).some((item) => item.kind.startsWith('revenue')),
    ).toBe(false)
    expect(
      detectNoticed(
        {
          revenue: null,
          staleDeals: { count: 0, maxIdleDays: null, top: null },
          overdueInvoices: null,
          unansweredChats: { count: null },
          overdueTasks: { count: 0 },
        },
        { locale: 'ru', day },
      ),
    ).toEqual([])
  })

  it('serves the Home feed through the routes as this person, and nothing with the flag off', async () => {
    vi.stubEnv('AERA_ASK_AGENT', 'false')
    const off = await get('GET', '/ask-aera/noticed', ownerToken)
    expect([off.status, off.body.enabled, off.body.items]).toEqual([200, false, []])
    vi.stubEnv('AERA_ASK_AGENT', 'true')
    try {
      const token = (await api.auth.issueSession(DEMO_OWNER, 'noticed')).accessToken
      const on = await get('GET', '/ask-aera/noticed', token)
      expect([on.status, on.body.enabled]).toEqual([200, true])
      expect(on.body.items.length).toBeLessThanOrEqual(5)
      expect(new Set(on.body.items.map((item: { kind: string }) => item.kind)).size).toBe(
        on.body.items.length,
      )
      expect((await get('GET', '/ask-aera/noticed', 'nope')).status).toBe(401)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('keeps the digest off by default and refuses it without a bot or for a manager', async () => {
    const token = (await api.auth.issueSession(DEMO_OWNER, 'digest')).accessToken
    const initial = await get('GET', '/ask-aera/noticed/digest', token)
    expect(initial.body).toEqual({ enabled: false, available: false, channels: [] })
    expect((await get('PUT', '/ask-aera/noticed/digest', token, { enabled: true })).status).toBe(
      409,
    )
    const rep = (await api.auth.issueSession('usr_rep', 'digest')).accessToken
    expect((await get('PUT', '/ask-aera/noticed/digest', rep, { enabled: false })).status).toBe(200)
  })

  it('sends the digest only when turned on, in the day, once a day, and never to a manager', async () => {
    const repo = await api.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    const workspace = { ...(await repo.getWorkspace()), timezone: 'UTC' }
    const provider = noticedDigestTelegramAlerts({
      invoices: async () => [],
    })
    const input = (at: Date, role: 'owner' | 'member' = 'owner') => ({
      repo,
      workspace,
      userId: DEMO_OWNER,
      role,
      lang: 'ru' as const,
      at,
    })
    const morning = new Date('2026-11-19T10:00:00.000Z')
    // Off by default: nothing is read or sent.
    expect(await provider(input(morning))).toEqual([])
    await writeNoticedDigest(repo, { userId: DEMO_OWNER, enabled: true, at: morning })
    expect(await provider(input(new Date('2026-11-19T06:00:00.000Z')))).toEqual([])
    expect(await provider(input(morning, 'member'))).toEqual([])
    const alerts = await provider(input(morning))
    expect(alerts.length).toBe(1)
    const [digest] = alerts
    expect(digest!.keys).toEqual([`noticed:${DEMO_OWNER}:2026-11-19`])
    expect(digest!.compose(new Set(digest!.keys))).toContain('AERA заметила')
    await digest!.onDelivered?.(new Set(digest!.keys))
    // Delivered today: a later sweep the same day reads nothing.
    expect(await provider(input(new Date('2026-11-19T15:00:00.000Z')))).toEqual([])
    await writeNoticedDigest(repo, { userId: DEMO_OWNER, enabled: false, at: morning })
    expect(await provider(input(new Date('2026-11-20T10:00:00.000Z')))).toEqual([])
  })
})

describe('«Что видит ИИ» setting', () => {
  it('defaults to names and amounts on, message texts off; only owner and admin change it', async () => {
    const initial = await call('GET', '/ask-aera/model-view', tokens.member)
    expect(initial.body).toEqual({ names: true, messages: false, amounts: true, canManage: false })
    expect(
      (await call('PUT', '/ask-aera/model-view', tokens.member, { amounts: false })).status,
    ).toBe(403)
    const admin = await call('PUT', '/ask-aera/model-view', tokens.admin, { amounts: false })
    expect([admin.status, admin.body.amounts, admin.body.canManage]).toEqual([200, false, true])
    expect((await call('PUT', '/ask-aera/model-view', tokens.owner, { names: 'no' })).status).toBe(
      400,
    )
    expect((await call('GET', '/ask-aera/model-view', tokens.member)).body.amounts).toBe(false)
    await call('PUT', '/ask-aera/model-view', tokens.owner, { amounts: true })
  })
})

describe('Ask rate limit', () => {
  it('answers 20 questions a minute per person, then 429 with Retry-After and a plain message', async () => {
    let clock = new Date(AT)
    const api = await bootstrapDemoApi({
      now: () => clock,
      aiRequests: {
        getUsage: async () => ({
          used: 0,
          limit: 1000,
          remaining: 1000,
          periodEnd: '2026-12-01T00:00:00.000Z',
        }),
        consume: async () => ({
          allowed: true,
          usage: { used: 1, limit: 1000, remaining: 999, periodEnd: '2026-12-01T00:00:00.000Z' },
        }),
      } as never,
      billingReader: {
        getSubscriptionAccess: async (workspaceId: string) => ({
          workspaceId,
          status: 'ACTIVE' as const,
          currentPeriodEnd: '2027-01-01T00:00:00.000Z',
        }),
      },
    })
    const session = await api.app.request('/v1/auth/demo-session', { method: 'POST' })
    const token = ((await session.json()) as AuthSessionDto).accessToken
    const ask = () =>
      api.app.request(`${W}/ask-aera`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'Сколько мы заработали за неделю?' }),
      })
    for (let index = 0; index < 20; index += 1) expect((await ask()).status).not.toBe(429)
    clock = new Date(AT.getTime() + 15_000)
    const limited = await ask()
    expect(limited.status).toBe(429)
    expect(limited.headers.get('retry-after')).toBe('45')
    const body = (await limited.json()) as { error: { code: string; messageKey: string } }
    expect(body.error).toMatchObject({
      code: 'ASK_RATE_LIMITED',
      messageKey: 'errors.askRateLimited',
    })
    // A new minute answers again.
    clock = new Date(AT.getTime() + 61_000)
    const fresh = (await api.auth.issueSession(DEMO_OWNER, 'later')).accessToken
    const again = await api.app.request(`${W}/ask-aera`, {
      method: 'POST',
      headers: { authorization: `Bearer ${fresh}`, 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'Сколько мы заработали за неделю?' }),
    })
    expect(again.status).not.toBe(429)
  })
})
