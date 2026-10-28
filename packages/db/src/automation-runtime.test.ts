import type { WorkflowAction } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { DrizzleAutomationRepository, MemoryAutomationRepository } from './automation-repository'
import { AutomationService } from './automation-service'
import { createPgliteDb, workspaces } from './index'

const T0 = Date.parse('2026-10-22T12:00:00.000Z')
const NO_KEY = { key: null, hash: null }
const PAGE = { limit: 50, offset: 0, direction: 'asc' as const }

function harness(
  repo: MemoryAutomationRepository | DrizzleAutomationRepository = new MemoryAutomationRepository(),
  statuses: number[] = [204],
) {
  let clock = T0
  let n = 0
  const sent: number[] = []
  const service = new AutomationService(
    repo,
    () => new Date(clock),
    () => `id_${++n}`,
    () => 'signing-secret',
    async () => {
      const status = statuses[Math.min(sent.length, statuses.length - 1)]!
      sent.push(status)
      return { status }
    },
  )
  return {
    service,
    sent,
    minutes: (value: number) => {
      clock += value * 60_000
    },
  }
}

async function start(
  h: ReturnType<typeof harness>,
  actions: WorkflowAction[],
  workspaceId = 'ws_auto',
) {
  const workflow = await h.service.saveWorkflow(
    workspaceId,
    {
      name: 'Follow-up',
      enabled: true,
      definition: {
        version: 1,
        trigger: { type: 'manual' },
        conditions: [],
        branches: [],
        elseActions: actions,
      },
    },
    NO_KEY,
  )
  const lead = await h.service.createLead(
    workspaceId,
    { sourceType: 'manual', sourceName: 'Desk', email: `lead-${workspaceId}@example.com` },
    NO_KEY,
    'user_1',
  )
  const leadId = (lead.body as { lead: { id: string } }).lead.id
  const enrolled = await h.service.enroll(workspaceId, {
    workflowId: workflow.body.id,
    subjectType: 'lead',
    subjectId: leadId,
    origin: 'user',
    confirm: false,
    actorId: 'user_1',
  })
  const body = enrolled.body as { enrollment: { id: string }; run: { id: string } }
  return { workflowId: workflow.body.id, enrollmentId: body.enrollment.id, runId: body.run.id }
}

/** One unattended scheduler pass; returns the ids of runs it moved, per workspace. */
async function resume(h: ReturnType<typeof harness>, exclude: string[] = []) {
  const moved: Record<string, string[]> = {}
  for (const workspaceId of await h.service.dueWorkspaces(50, exclude)) {
    const report = await h.service.resumeDueUnattended(workspaceId, 20)
    const ids = report.resumed.map((item) => String(item['id']))
    if (ids.length) moved[workspaceId] = ids
  }
  return moved
}

const run = async (h: ReturnType<typeof harness>, runId: string, workspaceId = 'ws_auto') =>
  (await h.service.getRun(workspaceId, runId)).body

const delayThenTask: WorkflowAction[] = [
  { id: 'wait', type: 'delay', mode: 'for', minutes: 60 },
  { id: 'task', type: 'create_task', title: 'Call back' },
]

describe('automation runtime', () => {
  it('resumes a delay on its own and keeps the definition the run started with', async () => {
    const h = harness()
    const started = await start(h, delayThenTask)
    expect(await run(h, started.runId)).toMatchObject({ status: 'waiting' })

    // The owner edits the workflow while the run waits: the run keeps its own version.
    await h.service.saveWorkflow(
      'ws_auto',
      {
        id: started.workflowId,
        name: 'Follow-up',
        enabled: true,
        definition: {
          version: 1,
          trigger: { type: 'manual' },
          conditions: [],
          branches: [],
          elseActions: [{ id: 'other', type: 'create_task', title: 'Edited later' }],
        },
      },
      NO_KEY,
    )

    h.minutes(30)
    expect(await resume(h)).toEqual({})
    h.minutes(31)
    expect(await resume(h)).toEqual({ ws_auto: [started.runId] })
    expect(await run(h, started.runId)).toMatchObject({ status: 'succeeded' })
    const tasks = await h.service.listTasks('ws_auto', PAGE)
    expect(tasks.body.items.map((task) => task.title)).toEqual(['Call back'])
  })

  it('cancels waiting runs when the workflow is switched off or the lead is unenrolled', async () => {
    const h = harness()
    const off = await start(h, delayThenTask)
    await h.service.setWorkflowEnabled('ws_auto', off.workflowId, false)
    const cancelled = await run(h, off.runId)
    expect(cancelled).toMatchObject({ status: 'cancelled', failureReason: 'WORKFLOW_DISABLED' })
    expect(cancelled.steps.map((step) => step.status)).toEqual(['skipped', 'skipped'])

    const other = harness()
    const out = await start(other, delayThenTask)
    await other.service.unenroll('ws_auto', out.enrollmentId, 'user_1', 'Client called')
    expect(await run(other, out.runId)).toMatchObject({
      status: 'cancelled',
      failureReason: 'UNENROLLED',
    })
    other.minutes(120)
    await resume(other)
    expect((await other.service.listTasks('ws_auto', PAGE)).body.items).toEqual([])
    await expect(other.service.retryRun('ws_auto', out.runId, false)).rejects.toMatchObject({
      message: 'RUN_CANCELLED',
    })
  })

  it('re-sends a webhook after a transient failure and stops on a permanent one', async () => {
    const h = harness(undefined, [503, 204])
    const started = await start(h, [
      { id: 'hook', type: 'webhook', url: 'https://hooks.example.com' },
    ])
    const waiting = await run(h, started.runId)
    expect(waiting).toMatchObject({
      status: 'waiting',
      failureReason: 'HTTP_503',
      resumeAt: '2026-10-22T12:01:00.000Z',
    })
    expect(waiting.steps[0]).toMatchObject({ status: 'queued', retryCount: 1 })
    h.minutes(1)
    await resume(h)
    expect(await run(h, started.runId)).toMatchObject({ status: 'succeeded', failureReason: null })
    expect(h.sent).toEqual([503, 204])
    const outbox = await h.service.listOutbox('ws_auto', PAGE)
    expect(outbox.body.items.map((item) => item.status)).toEqual(['failed', 'succeeded'])

    const permanent = harness(undefined, [400])
    const refused = await start(permanent, [
      { id: 'hook', type: 'webhook', url: 'https://hooks.example.com' },
    ])
    expect(await run(permanent, refused.runId)).toMatchObject({
      status: 'failed',
      failureReason: 'HTTP_400',
    })
    expect(permanent.sent).toEqual([400])
  })

  it('gives up retrying after three automatic attempts', async () => {
    const h = harness(undefined, [502])
    const started = await start(h, [
      { id: 'hook', type: 'webhook', url: 'https://hooks.example.com' },
    ])
    for (const minutes of [1, 5, 30]) {
      h.minutes(minutes)
      await resume(h)
    }
    expect(await run(h, started.runId)).toMatchObject({
      status: 'failed',
      failureReason: 'HTTP_502',
    })
    expect(h.sent).toEqual([502, 502, 502, 502])
  })

  it('leaves excluded workspaces and workspaces with automation off for later', async () => {
    const h = harness()
    const frozen = await start(h, delayThenTask, 'ws_frozen')
    const off = await start(h, delayThenTask, 'ws_off')
    await h.service.setSettings('ws_off', false)
    h.minutes(61)
    expect(await resume(h, ['ws_frozen'])).toEqual({})
    expect(await run(h, frozen.runId, 'ws_frozen')).toMatchObject({ status: 'waiting' })
    await h.service.setSettings('ws_off', true)
    expect(await run(h, off.runId, 'ws_off')).toMatchObject({ status: 'waiting' })
  })

  it('stores the run snapshot and finds due workspaces in PostgreSQL', async () => {
    const pg = await createPgliteDb()
    try {
      await pg.db.insert(workspaces).values({
        id: 'ws_auto',
        name: 'Automation',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru-RU',
      })
      const h = harness(new DrizzleAutomationRepository(pg.db))
      const started = await start(h, delayThenTask)
      h.minutes(61)
      await resume(h)
      expect(await run(h, started.runId)).toMatchObject({ status: 'succeeded' })
      const disabled = await start(h, delayThenTask)
      await h.service.setWorkflowEnabled('ws_auto', disabled.workflowId, false)
      expect(await run(h, disabled.runId)).toMatchObject({ status: 'cancelled' })
    } finally {
      await pg.close()
    }
  }, 60_000)
})
