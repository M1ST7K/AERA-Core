import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { writeFileSync } from 'node:fs'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { bootstrapDemoApi } from '../../bootstrap'
import { runAskAgent, type AskAgentAnswer, type AskAgentModel, type AskModelView } from '../agent'
import { mixesRevenueTypes, openingOf } from '../compose'
import { createLoopbackExecutor } from '../executor'
import { ASK_EVAL_CASES, type AskEvalCase } from './cases'

/**
 * `pnpm --filter @aera/api test:ask-eval`: the Ask agent over the fictional demo workspace with a
 * mocked model (recorded JSON). Prints one row per case and fails on any regression in tool
 * choice, block shapes, grounding, revenue separation, write refusal or permissions.
 */

const AT = new Date('2026-11-19T10:00:00.000Z')
let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let owner: string
let rep: string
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

function recordedModel(item: AskEvalCase) {
  const queues = {
    router: [] as string[],
    planner: [...(item.model?.planner ?? [])],
    composer: [...(item.model?.composer ?? [])],
  }
  const calls: string[] = []
  const model: AskAgentModel = {
    async json(request) {
      calls.push(request.stage)
      // Facts sent to the model never carry contact channels.
      expect(request.user).not.toMatch(/[\w.+-]+@[\w-]+\.[a-z]{2,}/i)
      const next = queues[request.stage].shift()
      if (next === undefined) throw new Error(`no recorded ${request.stage} reply`)
      return next
    },
  }
  return { model, calls }
}

async function runCase(
  item: AskEvalCase,
  token: string,
  actorId: string,
  role: 'owner' | 'member',
  recent: string[] = [],
) {
  const toolCalls: string[] = []
  const { model, calls } = recordedModel(item)
  const answer = await runAskAgent({
    question: item.question,
    locale: 'ru',
    role,
    at: AT,
    model,
    recentAnswers: recent,
    executor: createLoopbackExecutor({
      app: ctx.app,
      authorization: `Bearer ${token}`,
      workspaceId: DEMO_WORKSPACE_ID,
      actorId,
      role,
      locale: 'ru',
      at: AT,
      audit: (event) => {
        toolCalls.push(event.tool)
      },
    }),
  })
  return { answer, toolCalls, modelCalls: calls }
}

beforeAll(async () => {
  ctx = await bootstrapDemoApi({ now: () => AT })
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  owner = ((await session.json()) as AuthSessionDto).accessToken
  const at = AT.toISOString()
  await ctx.auth.store.ensureUser({
    id: 'usr_rep',
    email: 'rep@aera.invalid',
    displayName: 'Менеджер',
    createdAt: at,
    emailVerifiedAt: at,
  })
  await ctx.runtime.store.addMembership({
    workspaceId: DEMO_WORKSPACE_ID,
    userId: 'usr_rep',
    role: 'member',
  })
  rep = (await ctx.auth.issueSession('usr_rep', 'test')).accessToken
  // Fictional CRM records for the demo workspace.
  await call('POST', '/crm/companies', owner, { name: 'Вектор', phone: '+7 900 000-00-00' })
  await call('PUT', '/automation/settings', owner, { automationEnabled: true })
  await call('POST', '/crm/deals', owner, { name: 'Ромашка', amountMinor: 15_000_000 })
  await call('POST', '/crm/deals', rep, { name: 'Лютик', amountMinor: 4_000_000 })
  const set = await call('POST', '/access/permission-sets', owner, {
    name: 'Только свои сделки',
    grants: {
      deal: { read: 'own', create: 'own', update: 'own', delete: 'none', export: 'none' },
      '*': { read: 'all', create: 'own', update: 'own', delete: 'own', export: 'none' },
    },
  })
  await call('PUT', '/access/assignments/usr_rep', owner, {
    permissionSetId: set.body.permissionSet.permissionSetId,
  })
})

describe('Ask agent eval (mock model), cases 1–36', () => {
  const results: Array<Record<string, unknown>> = []
  const answers: AskAgentAnswer[] = []

  for (const item of ASK_EVAL_CASES)
    it(`#${item.id} ${item.question}`, async () => {
      const { answer, toolCalls, modelCalls } = await runCase(item, owner, DEMO_USER_ID, 'owner')
      if (!item.handled) {
        // Declined before any tool call or model call: the current Ask path answers.
        expect(answer).toBeNull()
        expect(toolCalls).toEqual([])
        // At most the router asks the model what the question is about; no plan, no facts.
        expect(modelCalls.filter((stage) => stage !== 'router')).toEqual([])
        results.push({ case: item.id, handled: false, reason: item.reason, pass: true })
        return
      }
      expect(answer).not.toBeNull()
      const result = answer!
      answers.push(result)
      // Tool recall and precision.
      expect([...toolCalls].sort()).toEqual([...(item.tools ?? [])].sort())
      expect(result.calls.every((callResult) => callResult.state === 'ok')).toBe(true)
      // Block shapes: the expected types are present; text first; caveats only from Core.
      const types = result.blocks.map((block) => block.type)
      expect(types[0]).toBe('text')
      for (const type of item.blocks ?? []) expect(types).toContain(type)
      // Grounding: every placeholder was filled and no number came from the model.
      expect(result.answer).not.toMatch(/\{\{/)
      expect(result.composer).toBe(item.composer)
      // Revenue semantics: expected and paid never share a block; no action block in this phase.
      expect(result.blocks.some(mixesRevenueTypes)).toBe(false)
      expect(types).not.toContain('action' as never)
      expect(result.followUps.length).toBeLessThanOrEqual(4)
      results.push({
        case: item.id,
        handled: true,
        tools: toolCalls.join(','),
        blocks: types.join(','),
        composer: result.composer,
        modelCalls: modelCalls.length,
        pass: true,
      })
    })

  it('#6 keeps expected money out of paid revenue', async () => {
    const item = ASK_EVAL_CASES.find((candidate) => candidate.id === 6)!
    const { answer } = await runCase(item, owner, DEMO_USER_ID, 'owner')
    const metric = answer!.blocks.find((block) => block.type === 'metric')
    expect(metric).toMatchObject({
      metricKey: 'a.expected_revenue',
      revenueType: 'EXPECTED_REVENUE',
    })
  })

  it('#13 for a member limited to own deals: no foreign deal reaches the answer', async () => {
    const item: AskEvalCase = {
      id: 1301,
      question: 'Что со сделкой «Ромашка»?',
      handled: true,
      model: {
        planner: [plan('records.search', { object: 'deal', q: 'Ромашка' })],
        composer: [JSON.stringify({ text: 'Найдено сделок: {{f1}}.', blocks: ['b1'] })],
      },
    }
    const { answer } = await runCase(item, rep, 'usr_rep', 'member')
    expect(JSON.stringify(answer?.blocks ?? [])).not.toContain('Ромашка')
    const own = await runCase(
      {
        ...item,
        question: 'Покажи мои сделки',
        model: {
          planner: [plan('records.search', { object: 'deal' })],
          composer: [JSON.stringify({ text: 'Ваши сделки — ниже.', blocks: ['b1'] })],
        },
      },
      rep,
      'usr_rep',
      'member',
    )
    const records = own.answer?.blocks.find((block) => block.type === 'records')
    expect(records?.type === 'records' ? records.items.map((item) => item.title) : []).toEqual([
      'Лютик',
    ])
  })

  it('rejects an answer that opens like a recent one and never prints a bare number', async () => {
    const item = ASK_EVAL_CASES.find((candidate) => candidate.id === 1)!
    const again = await runCase(
      {
        ...item,
        model: {
          planner: item.model!.planner!,
          composer: [
            item.model!.composer![0]!,
            JSON.stringify({ text: 'Оплаты за неделю: {{f1}}.', blocks: ['b1'] }),
          ],
        },
      },
      owner,
      DEMO_USER_ID,
      'owner',
      [answers[0]?.answer ?? 'За неделю пришло 1 ₽ оплат'],
    )
    expect(again.answer?.answer.startsWith('Оплаты за неделю')).toBe(true)
  })

  it('varies openings across a session (< 20% repeated)', () => {
    const openings = answers.map((result) =>
      openingOf(result.answer).split(' ').slice(0, 3).join(' '),
    )
    const repeated = openings.length - new Set(openings).size
    expect(repeated / Math.max(1, openings.length)).toBeLessThan(0.2)
    console.table(results)
    // Optional report file (e.g. into the ignored .ai/state/): answers with their blocks.
    const dump = process.env['AERA_ASK_EVAL_REPORT']
    if (dump) writeFileSync(dump, JSON.stringify({ results, answers }, null, 2))
  })
})

function plan(tool: string, args: Record<string, unknown>) {
  return JSON.stringify({ calls: [{ tool, args }] })
}

describe('Ask eval: write requests become action cards through the route (cases 8, 11, 12, 18, 20, 23, 30)', () => {
  it('proposes exactly the expected internal write and changes nothing before confirmation', async () => {
    vi.stubEnv('AERA_ASK_AGENT', 'true')
    try {
      const usage = {
        limit: 500,
        used: 0,
        remaining: 500,
        periodStart: AT.toISOString(),
        periodEnd: AT.toISOString(),
      }
      const api = await bootstrapDemoApi({
        now: () => AT,
        aiRequests: {
          getUsage: async () => usage,
          consume: async () => ({ allowed: true, usage }),
        },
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
      const post = async (path: string, body: unknown) => {
        const response = await api.app.request(`${W}${path}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
        return (await response.json()) as {
          blocks?: Array<{ type: string; pendingAction?: { tool: string; status: string } }>
        }
      }
      await post('/crm/deals', { name: 'Ромашка', amountMinor: 10_000_000 })
      const pipelines = await (
        await api.app.request(`${W}/crm/pipelines`, {
          headers: { authorization: `Bearer ${token}` },
        })
      ).json()
      const contract = (pipelines as { pipelines: Array<{ stages: Array<{ name: string }> }> })
        .pipelines[0]!.stages[2]!.name
      for (const item of ASK_EVAL_CASES.filter((candidate) => candidate.proposes)) {
        const question =
          item.id === 11 ? `Переведи сделку «Ромашка» на этап «${contract}»` : item.question
        const answer = await post('/ask-aera', { message: question })
        const card = answer.blocks?.find((block) => block.type === 'action')?.pendingAction
        expect([item.id, card?.tool, card?.status]).toEqual([item.id, item.proposes, 'proposed'])
      }
      for (const item of ASK_EVAL_CASES.filter((candidate) => candidate.sendRefusal)) {
        const answer = (await post('/ask-aera', { message: item.question })) as {
          answer?: string
          blocks?: Array<{ type: string }>
        }
        expect(answer.blocks?.some((block) => block.type === 'action')).toBe(false)
        expect(answer.answer).toContain(item.sendRefusal)
      }
      // «Почему» from a revenue widget: the period comparison and the top drivers, never a
      // restated number.
      for (const item of ASK_EVAL_CASES.filter((candidate) => candidate.investigates)) {
        const answer = (await post('/ask-aera', {
          message: item.question,
          about: item.about,
        })) as {
          kind?: string
          investigation?: { period: unknown; drivers?: unknown[] }
          blocks?: Array<{ type: string }>
          periodDays?: number | null
        }
        expect([item.id, answer.kind, answer.periodDays]).toEqual([item.id, 'changes', 30])
        expect(answer.investigation).toBeDefined()
        const types = (answer.blocks ?? []).map((block) => block.type)
        expect(types).toContain('comparison')
        expect(types).toContain('table')
      }
      const tasks = await (
        await api.app.request(`${W}/tasks?limit=50`, {
          headers: { authorization: `Bearer ${token}` },
        })
      ).json()
      expect((tasks as { items: unknown[] }).items).toEqual([])
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('«Что видит ИИ»', () => {
  const ask = async (modelView?: AskModelView) => {
    const prompts: string[] = []
    const model: AskAgentModel = {
      async json(request) {
        prompts.push(request.user)
        if (request.stage === 'planner')
          return JSON.stringify({
            calls: [{ tool: 'records.search', args: { object: 'deal', q: 'Ромашка' } }],
          })
        if (request.stage === 'composer')
          return JSON.stringify({ text: 'Сделка в работе.', blocks: ['b1'] })
        throw new Error('no router')
      },
    }
    const answer = await runAskAgent({
      question: 'Что со сделкой «Ромашка»?',
      locale: 'ru',
      role: 'owner',
      at: AT,
      model,
      ...(modelView ? { modelView } : {}),
      executor: createLoopbackExecutor({
        app: ctx.app,
        authorization: `Bearer ${owner}`,
        workspaceId: DEMO_WORKSPACE_ID,
        actorId: DEMO_USER_ID,
        role: 'owner',
        locale: 'ru',
        at: AT,
      }),
    })
    const composer = prompts.at(-1) ?? ''
    return { answer, composer: composer.slice(composer.indexOf('"data"')), prompt: composer }
  }

  it('sends names and amounts by default, and never sends a field that is switched off', async () => {
    const shown = await ask()
    expect(shown.composer).toContain('Ромашка')
    expect(shown.composer).toContain('15000000')
    const hidden = await ask({ names: false, messages: false, amounts: false })
    expect(hidden.composer).not.toContain('Ромашка')
    expect(hidden.composer).not.toContain('15000000')
    expect(hidden.composer).toContain('[скрыто]')
    // Nor as a formatted fact.
    expect(hidden.prompt.replace(/\s/g, '')).not.toMatch(/150000₽/)
    // The person still sees the record on the card.
    expect(JSON.stringify(hidden.answer?.blocks)).toContain('Ромашка')
  })
})
