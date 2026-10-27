import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import type { AuthSessionDto } from '@aera/contracts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  AutomationError,
  AutomationService,
  createPostgresDb,
  DrizzleAutomationRepository,
  DrizzleTenantStore,
  MemoryAutomationRepository,
  migrateDatabaseUrl,
  type AeraDatabase,
  type AutomationRepository,
} from '@aera/db'
import { MVP_ENTITLEMENTS, type WorkflowAction } from '@aera/domain'
import { runAutomationEmailSweep } from './automation-email-delivery'
import { bootstrapDemoApi } from './bootstrap'

const T0 = new Date('2026-10-27T09:00:00.000Z')
type Clock = { now: Date }

function service(repo: AutomationRepository, clock: Clock, webhookStatus = 204) {
  return new AutomationService(
    repo,
    () => clock.now,
    () => `auto_${randomUUID()}`,
    () => 'signing-secret',
    async () => ({ status: webhookStatus }),
    { emailDelivery: true },
  )
}

async function flow(
  automation: AutomationService,
  ws: string,
  actions: WorkflowAction[],
  options: { email?: string | null; name?: string; origin?: 'user' | 'workflow' } = {},
) {
  await automation.getSettings(ws)
  const workflow = await automation.saveWorkflow(
    ws,
    {
      name: options.name ?? 'Flow',
      enabled: true,
      definition: {
        version: 1,
        trigger: { type: 'manual' },
        conditions: [],
        branches: [],
        elseActions: actions,
      },
    },
    { key: null, hash: null },
  )
  const email = options.email === undefined ? `l-${randomUUID()}@example.com` : options.email
  const lead = await automation.createLead(
    ws,
    { sourceType: 'manual', sourceName: 'Desk', name: 'Анна', ...(email ? { email } : {}) },
    { key: null, hash: null },
    'owner',
  )
  const enrolled = await automation.enroll(ws, {
    workflowId: workflow.body.id,
    subjectType: 'lead',
    subjectId: lead.body.lead.id,
    origin: options.origin ?? 'user',
    confirm: false,
    actorId: 'owner',
  })
  return {
    workflowId: workflow.body.id,
    leadId: lead.body.lead.id,
    runId: (enrolled.body as { run: { id: string } }).run.id,
  }
}

const MAIL: WorkflowAction = { id: 'mail', type: 'send_email', subject: 'Тема', body: 'Текст' }

async function sweep(repo: AutomationRepository, ws: string, clock: Clock, reject = false) {
  await runAutomationEmailSweep(
    {
      repository: repo,
      listWorkspaceIds: async () => [ws],
      mail: async () => {
        if (reject) throw new Error('550 mailbox unavailable')
        return { acceptanceId: 'smtp-queued-77' }
      },
    },
    clock.now,
  )
}

async function code(promise: Promise<unknown>) {
  try {
    await promise
    return null
  } catch (error) {
    return error instanceof AutomationError ? `${error.status} ${error.message}` : String(error)
  }
}

const page = { limit: 50, offset: 0, direction: 'asc' as const }

describe('automation runtime API (service)', () => {
  it('filters runs and labels workflow and subject', async () => {
    const clock = { now: T0 }
    const repo = new MemoryAutomationRepository()
    const automation = service(repo, clock)
    const ok = await flow(automation, 'ws_rt', [{ id: 'tag', type: 'tag_lead', tag: 'a' }], {
      name: 'Метка',
    })
    const bad = await flow(automation, 'ws_rt', [{ id: 'drop', type: 'delete_lead' }], {
      name: 'Удаление',
      origin: 'workflow',
    })
    const all = await automation.listRuns('ws_rt', {}, page)
    expect(all.body.total).toBe(2)
    expect(all.body.items.find((run) => run.id === ok.runId)).toMatchObject({
      status: 'succeeded',
      workflowName: 'Метка',
      subject: { type: 'lead', id: ok.leadId, name: 'Анна', state: 'active' },
    })
    expect((await automation.listRuns('ws_rt', { status: 'failed' }, page)).body.items).toEqual([
      expect.objectContaining({ id: bad.runId, failureReason: 'CONFIRM_REQUIRED' }),
    ])
    expect(
      (await automation.listRuns('ws_rt', { origin: 'workflow' }, page)).body.items.map(
        (run) => run.id,
      ),
    ).toEqual([bad.runId])
    expect(
      (await automation.listRuns('ws_rt', { subjectId: ok.leadId }, page)).body.items.map(
        (run) => run.id,
      ),
    ).toEqual([ok.runId])
    await automation.getSettings('ws_other')
    expect((await automation.listRuns('ws_other', {}, page)).body.total).toBe(0)
  })

  it('a destructive failure needs confirm to retry, and the controls say so', async () => {
    const clock = { now: T0 }
    const automation = service(new MemoryAutomationRepository(), clock)
    const { runId } = await flow(automation, 'ws_c', [{ id: 'drop', type: 'delete_lead' }])
    expect((await automation.getRun('ws_c', runId)).body).toMatchObject({
      controls: { retry: 'confirm_required', retryBlockedBy: null, resumeDue: false },
      deliveries: [],
    })
    expect(await code(automation.retryRun('ws_c', runId, false))).toBe('409 CONFIRM_REQUIRED')
    const retried = await automation.retryRun('ws_c', runId, true)
    expect(retried.body).toMatchObject({ status: 'succeeded' })
    expect((await automation.getRun('ws_c', runId)).body).toMatchObject({
      subject: { state: 'deleted' },
      controls: { retry: 'unavailable', retryBlockedBy: 'RUN_NOT_FAILED' },
    })
  })

  it('outbox DTO carries acceptance id, provider error and honest retry state', async () => {
    const clock = { now: T0 }
    const repo = new MemoryAutomationRepository()
    const automation = service(repo, clock)
    const { runId } = await flow(automation, 'ws_o', [
      MAIL,
      { id: 'tag', type: 'tag_lead', tag: 'x' },
    ])
    const [pending] = (await automation.listOutbox('ws_o', page)).body.items
    expect(pending).toMatchObject({
      kind: 'email',
      status: 'pending',
      subject: 'Тема',
      recipient: null,
      acceptanceId: null,
      providerError: null,
      attemptCount: 0,
      nextAttemptAt: null,
      retryable: false,
      delivered: false,
    })

    await sweep(repo, 'ws_o', clock, true)
    const failed = (await automation.getRun('ws_o', runId)).body
    expect(failed).toMatchObject({
      status: 'failed',
      failureReason: 'AUTOMATION_EMAIL_PROVIDER_REJECTED',
      deliveries: [
        {
          status: 'failed',
          retryable: true,
          providerError: 'AUTOMATION_EMAIL_PROVIDER_REJECTED: 550 mailbox unavailable',
        },
      ],
    })

    const requeued = await automation.retryOutbox('ws_o', pending!.id)
    expect(requeued.body).toMatchObject({ status: 'pending', retryable: false })
    expect((await automation.getRun('ws_o', runId)).body).toMatchObject({
      status: 'succeeded',
      failureReason: null,
      steps: [{ actionType: 'send_email', status: 'outbox_pending' }, { status: 'succeeded' }],
    })

    await sweep(repo, 'ws_o', clock)
    expect(
      (await automation.listOutbox('ws_o', page, { runId, kind: 'email' })).body.items,
    ).toEqual([
      expect.objectContaining({
        status: 'succeeded',
        acceptanceId: 'smtp-queued-77',
        acceptedAt: T0.toISOString(),
        recipient: expect.stringMatching(/@example\.com$/),
        providerError: null,
        retryable: false,
      }),
    ])
    expect(await code(automation.retryOutbox('ws_o', pending!.id))).toBe('409 OUTBOX_NOT_RETRYABLE')
    expect((await automation.listOutbox('ws_o', page, { status: 'failed' })).body.total).toBe(0)
  })

  it('an email failure on a run that also stopped elsewhere must be retried as a run', async () => {
    const clock = { now: T0 }
    const repo = new MemoryAutomationRepository()
    const automation = service(repo, clock)
    const { runId } = await flow(automation, 'ws_w', [
      MAIL,
      { id: 'wait', type: 'delay', mode: 'for', minutes: 30 },
      { id: 'task', type: 'create_task', title: 'Позже' },
    ])
    await sweep(repo, 'ws_w', clock, true)
    const [failed] = (await automation.listOutbox('ws_w', page)).body.items
    expect(await code(automation.retryOutbox('ws_w', failed!.id))).toBe('409 RUN_RETRY_REQUIRED')
    expect((await automation.getRun('ws_w', runId)).body).toMatchObject({
      controls: { retry: 'available' },
    })
  })

  it('an uncertain delivery needs confirm before the run can resend', async () => {
    const clock = { now: T0 }
    const repo = new MemoryAutomationRepository()
    const automation = service(repo, clock)
    const { runId } = await flow(automation, 'ws_u', [MAIL])
    const [queued] = (await automation.listOutbox('ws_u', page)).body.items
    const row = await repo.getOutbox('ws_u', queued!.id)
    await repo.updateOutbox({ ...row!, status: 'retrying', updatedAt: T0.toISOString() })
    clock.now = new Date(T0.getTime() + 10 * 60_000)
    await sweep(repo, 'ws_u', clock)
    expect((await automation.getRun('ws_u', runId)).body).toMatchObject({
      failureReason: 'AUTOMATION_EMAIL_DELIVERY_UNCERTAIN',
      controls: { retry: 'confirm_required' },
    })
    expect(await code(automation.retryRun('ws_u', runId, false))).toBe('409 CONFIRM_REQUIRED')
  })

  it('a delivered webhook and a channel-less message are not retryable', async () => {
    const clock = { now: T0 }
    const repo = new MemoryAutomationRepository()
    const automation = service(repo, clock)
    const { runId } = await flow(automation, 'ws_h', [
      { id: 'hook', type: 'webhook', url: 'https://hooks.example.com/aera' },
      { id: 'msg', type: 'send_message', body: 'Привет' },
    ])
    expect((await automation.getRun('ws_h', runId)).body).toMatchObject({
      status: 'failed',
      failureReason: 'MESSAGE_CHANNEL_UNAVAILABLE',
    })
    const [hook] = (await automation.listOutbox('ws_h', page)).body.items
    expect(hook).toMatchObject({
      kind: 'webhook',
      status: 'succeeded',
      retryable: false,
      lastStatusCode: 204,
    })
    await repo.insertOutbox({
      id: 'legacy_message',
      workspaceId: 'ws_h',
      kind: 'message',
      status: 'pending',
      target: 'message',
      bodyHash: 'x',
      payload: '{}',
      signed: false,
      attempts: [],
      runId: null,
      stepId: null,
      createdAt: T0.toISOString(),
      updatedAt: T0.toISOString(),
    })
    const message = (await automation.listOutbox('ws_h', page, { kind: 'message' })).body.items[0]!
    expect(message).toMatchObject({ retryable: false })
    expect(await code(automation.retryOutbox('ws_h', hook!.id))).toBe('409 OUTBOX_NOT_RETRYABLE')
    expect(await code(automation.retryOutbox('ws_h', message.id))).toBe(
      '409 MESSAGE_CHANNEL_UNAVAILABLE',
    )
  })
})

describe('automation runtime API (HTTP)', () => {
  let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
  let token: string
  beforeAll(async () => {
    ctx = await bootstrapDemoApi({ webhookTransport: async () => ({ status: 204 }) })
    const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
    token = ((await session.json()) as AuthSessionDto).accessToken
  })

  it('serves the action schema with this instance capabilities', async () => {
    const url = `/v1/workspaces/${DEMO_WORKSPACE_ID}/automation/action-schema`
    expect((await ctx.app.request(url)).status).toBe(401)
    const response = await ctx.app.request(url, { headers: { authorization: `Bearer ${token}` } })
    expect(response.status).toBe(200)
    const schema = (await response.json()) as {
      version: number
      actions: Array<{ type: string; supported: boolean; unsupportedReason: string | null }>
    }
    expect(schema.version).toBe(1)
    expect(schema.actions.find((action) => action.type === 'send_email')).toMatchObject({
      supported: false,
      unsupportedReason: 'AUTOMATION_EMAIL_TRANSPORT_NOT_CONFIGURED',
    })
    expect(schema.actions.find((action) => action.type === 'create_task')?.supported).toBe(true)
  })

  it('validates filters and returns labelled runs', async () => {
    const base = `/v1/workspaces/${DEMO_WORKSPACE_ID}/automation`
    const headers = { authorization: `Bearer ${token}` }
    for (const query of ['status=done', 'origin=robot', 'subjectId=a%20b', 'workflowId=%3Cx%3E']) {
      const response = await ctx.app.request(`${base}/runs?${query}`, { headers })
      expect(response.status).toBe(400)
    }
    expect((await ctx.app.request(`${base}/outbox?kind=sms`, { headers })).status).toBe(400)
    await ctx.app.request(`${base}/settings`, {
      method: 'PUT',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ automationEnabled: true }),
    })
    const runs = await ctx.app.request(`${base}/runs?status=failed&origin=user`, { headers })
    expect(runs.status).toBe(200)
    const body = (await runs.json()) as { items: Array<{ status: string; origin: string }> }
    expect(body.items.every((run) => run.status === 'failed' && run.origin === 'user')).toBe(true)
  })
})

const DATABASE_URL = process.env['AERA_TEST_DATABASE_URL']

describe.skipIf(!DATABASE_URL)('automation runtime API (real PostgreSQL)', () => {
  let pg: ReturnType<typeof createPostgresDb>
  beforeAll(async () => {
    await migrateDatabaseUrl(DATABASE_URL!)
    pg = createPostgresDb(DATABASE_URL!)
  })
  afterAll(async () => {
    await pg?.close()
  })
  const db = () => pg.db as unknown as AeraDatabase

  it('filters, labels and run deliveries match the memory store', async () => {
    const ws = `ws_rt_${randomUUID().slice(0, 12)}`
    await new DrizzleTenantStore(db()).createWorkspace({
      id: ws,
      name: 'Runtime',
      status: 'active',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: MVP_ENTITLEMENTS,
    })
    const clock = { now: T0 }
    const repo = new DrizzleAutomationRepository(db())
    const automation = service(repo, clock)
    const mail = await flow(automation, ws, [MAIL], { name: 'Письмо' })
    const drop = await flow(automation, ws, [{ id: 'drop', type: 'delete_lead' }], {
      origin: 'workflow',
    })
    expect(
      (await automation.listRuns(ws, { status: 'failed', origin: 'workflow' }, page)).body.items,
    ).toEqual([
      expect.objectContaining({
        id: drop.runId,
        subject: expect.objectContaining({ state: 'active' }),
      }),
    ])
    expect((await automation.listRuns(ws, { subjectId: mail.leadId }, page)).body.items).toEqual([
      expect.objectContaining({
        id: mail.runId,
        workflowName: 'Письмо',
        subject: expect.objectContaining({ name: 'Анна' }),
      }),
    ])
    await sweep(repo, ws, clock, true)
    const [failed] = (await automation.listOutbox(ws, page, { runId: mail.runId })).body.items
    await automation.retryOutbox(ws, failed!.id)
    await sweep(repo, ws, clock)
    expect((await automation.getRun(ws, mail.runId)).body).toMatchObject({
      status: 'succeeded',
      deliveries: [{ status: 'succeeded', acceptanceId: 'smtp-queued-77', attemptCount: 3 }],
      controls: { retry: 'unavailable' },
    })
  })

  it('run and delivery lookups use the new indexes', async () => {
    const plans = await db().transaction(async (tx) => {
      await tx.execute(sql`set local enable_seqscan = off`)
      const subject = await tx.execute(
        sql`explain select id from automation_runs where workspace_id = 'w' and subject_id = 's' order by started_at`,
      )
      const outbox = await tx.execute(
        sql`explain select id from automation_outbox where run_id = 'r'`,
      )
      return JSON.stringify([subject, outbox])
    })
    expect(plans).toMatch(/automation_runs_subject_idx/)
    expect(plans).toMatch(/automation_outbox_run_idx/)
  })
})
