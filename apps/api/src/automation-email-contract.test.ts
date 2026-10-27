import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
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
import { MVP_ENTITLEMENTS } from '@aera/domain'
import { runAutomationEmailSweep } from './automation-email-delivery'

const NOW = new Date('2026-10-27T09:00:00.000Z')

function service(repo: AutomationRepository, emailDelivery: boolean) {
  return new AutomationService(
    repo,
    () => NOW,
    () => `auto_${randomUUID()}`,
    () => 'signing-secret',
    async () => ({ status: 204 }),
    { emailDelivery },
  )
}

async function emailRun(
  automation: AutomationService,
  ws: string,
  email: string | null = 'buyer@example.com',
) {
  await automation.getSettings(ws)
  const workflow = await automation.saveWorkflow(
    ws,
    {
      name: 'Welcome',
      enabled: true,
      definition: {
        version: 1,
        trigger: { type: 'manual' },
        conditions: [],
        branches: [],
        elseActions: [
          {
            id: 'mail',
            type: 'send_email',
            subject: 'Добро пожаловать',
            body: 'Спасибо за заявку.',
          },
          { id: 'task', type: 'create_task', title: 'Позвонить' },
        ],
      },
    },
    { key: null, hash: null },
  )
  const lead = await automation.createLead(
    ws,
    { sourceType: 'manual', sourceName: 'Desk', ...(email ? { email } : {}) },
    { key: null, hash: null },
    'owner',
  )
  const enrolled = await automation.enroll(ws, {
    workflowId: workflow.body.id,
    subjectType: 'lead',
    subjectId: lead.body.lead.id,
    origin: 'user',
    confirm: false,
    actorId: 'owner',
  })
  return (enrolled.body as { run: { id: string } }).run.id
}

async function outboxOf(automation: AutomationService, ws: string) {
  return (await automation.listOutbox(ws, { limit: 50, offset: 0, direction: 'asc' })).body.items
}

async function code(promise: Promise<unknown>) {
  try {
    await promise
    return null
  } catch (error) {
    return error instanceof AutomationError ? `${error.status} ${error.message}` : String(error)
  }
}

describe('automation email contract (memory)', () => {
  it('without a transport the step fails and nothing is queued', async () => {
    const automation = service(new MemoryAutomationRepository(), false)
    const runId = await emailRun(automation, 'ws_none')
    expect((await automation.getRun('ws_none', runId)).body).toMatchObject({
      status: 'failed',
      failureReason: 'AUTOMATION_EMAIL_TRANSPORT_NOT_CONFIGURED',
    })
    expect(await outboxOf(automation, 'ws_none')).toEqual([])
  })

  it('a lead without email fails before anything is queued', async () => {
    const automation = service(new MemoryAutomationRepository(), true)
    const runId = await emailRun(automation, 'ws_noaddr', null)
    expect((await automation.getRun('ws_noaddr', runId)).body).toMatchObject({
      status: 'failed',
      failureReason: 'AUTOMATION_EMAIL_RECIPIENT_MISSING',
    })
    expect(await outboxOf(automation, 'ws_noaddr')).toEqual([])
  })

  it('queues without a fake attempt and only failed emails can be retried', async () => {
    const repo = new MemoryAutomationRepository()
    const automation = service(repo, true)
    await emailRun(automation, 'ws_retry')
    const [queued] = await outboxOf(automation, 'ws_retry')
    expect(queued).toMatchObject({ kind: 'email', status: 'pending', attempts: [] })
    expect(await code(automation.retryOutbox('ws_retry', queued!.id))).toBe(
      '409 OUTBOX_NOT_RETRYABLE',
    )

    await runAutomationEmailSweep(
      {
        repository: repo,
        listWorkspaceIds: async () => ['ws_retry'],
        mail: async () => ({ acceptanceId: 'accepted-1' }),
      },
      NOW,
    )
    expect((await outboxOf(automation, 'ws_retry'))[0]?.status).toBe('succeeded')
    expect(await code(automation.retryOutbox('ws_retry', queued!.id))).toBe(
      '409 OUTBOX_NOT_RETRYABLE',
    )

    const row = await repo.getOutbox('ws_retry', queued!.id)
    await repo.updateOutbox({ ...row!, status: 'failed' })
    expect(await code(service(repo, false).retryOutbox('ws_retry', queued!.id))).toBe(
      '409 AUTOMATION_EMAIL_TRANSPORT_NOT_CONFIGURED',
    )
    const retried = await automation.retryOutbox('ws_retry', queued!.id)
    expect(retried.body).toMatchObject({ status: 'pending' })
    expect(retried.body.attempts.at(-1)).toMatchObject({ outcome: 'requeued', error: null })
  })
})

const DATABASE_URL = process.env['AERA_TEST_DATABASE_URL']

describe.skipIf(!DATABASE_URL)('automation email contract (real PostgreSQL)', () => {
  let pg: ReturnType<typeof createPostgresDb>
  beforeAll(async () => {
    await migrateDatabaseUrl(DATABASE_URL!)
    pg = createPostgresDb(DATABASE_URL!)
  })
  afterAll(async () => {
    await pg?.close()
  })

  it('run → outbox → sweep → provider acceptance id → succeeded', async () => {
    const db = pg.db as unknown as AeraDatabase
    const ws = `ws_mail_${randomUUID().slice(0, 12)}`
    await new DrizzleTenantStore(db).createWorkspace({
      id: ws,
      name: 'Mail',
      status: 'active',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: MVP_ENTITLEMENTS,
    })
    const repo = new DrizzleAutomationRepository(db)
    const automation = service(repo, true)
    const runId = await emailRun(automation, ws)
    expect((await automation.getRun(ws, runId)).body).toMatchObject({
      status: 'succeeded',
      steps: [
        { actionType: 'send_email', status: 'outbox_pending', failureReason: null },
        { actionType: 'create_task', status: 'succeeded' },
      ],
    })
    const [queued] = await outboxOf(automation, ws)
    expect(queued).toMatchObject({ kind: 'email', status: 'pending', attempts: [] })

    const mail = vi.fn(async () => ({ acceptanceId: 'smtp-250-queued-as-ABC123' }))
    await runAutomationEmailSweep(
      { repository: repo, listWorkspaceIds: async () => [ws], mail },
      NOW,
    )
    expect(mail).toHaveBeenCalledWith({
      workspaceId: ws,
      to: 'buyer@example.com',
      subject: 'Добро пожаловать',
      text: 'Спасибо за заявку.',
    })
    const [sent] = await outboxOf(automation, ws)
    expect(sent).toMatchObject({ status: 'succeeded', target: 'buyer@example.com' })
    expect(sent?.attempts.at(-1)).toMatchObject({
      outcome: 'accepted:smtp-250-queued-as-ABC123',
    })
    expect((await automation.getRun(ws, runId)).body).toMatchObject({
      steps: [{ actionType: 'send_email', status: 'succeeded' }, { status: 'succeeded' }],
    })

    await runAutomationEmailSweep(
      { repository: repo, listWorkspaceIds: async () => [ws], mail },
      NOW,
    )
    expect(mail).toHaveBeenCalledTimes(1)
  })
})
