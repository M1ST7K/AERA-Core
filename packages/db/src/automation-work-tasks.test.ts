import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MVP_ENTITLEMENTS, type WorkGateway, type Workspace } from '@aera/domain'
import {
  createPgliteDb,
  createPostgresDb,
  DrizzleTenantStore,
  migrateDatabaseUrl,
  type AeraDatabase,
} from './index'
import {
  DrizzleAutomationRepository,
  MemoryAutomationRepository,
  type AutomationRepository,
  type StepRow,
} from './automation-repository'
import { AUTOMATION_ACTOR, AutomationService } from './automation-service'

const NOW = new Date('2026-10-27T09:00:00.000Z')

function workspace(id: string): Workspace {
  return {
    id,
    name: 'Automation tasks',
    status: 'active',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru-RU',
    isDemo: false,
    entitlements: MVP_ENTITLEMENTS,
  }
}

function service(
  repo: AutomationRepository,
  members: Record<string, string[]> = {},
  now: () => Date = () => NOW,
) {
  return new AutomationService(
    repo,
    now,
    () => `auto_${randomUUID()}`,
    () => 'signing-secret',
    async () => ({ status: 204 }),
    { isActiveMember: async (ws, user) => (members[ws] ?? []).includes(user) },
  )
}

async function leadWorkflow(automation: AutomationService, ws: string, actions: unknown[]) {
  await automation.getSettings(ws)
  const workflow = await automation.saveWorkflow(
    ws,
    {
      name: 'Form follow-up',
      enabled: true,
      definition: {
        version: 1,
        trigger: { type: 'lead_created' },
        conditions: [],
        branches: [],
        elseActions: actions,
      },
    },
    { key: null, hash: null },
  )
  const lead = await automation.createLead(
    ws,
    {
      sourceType: 'form',
      sourceName: 'Site',
      email: `lead-${randomUUID()}@example.com`,
    },
    { key: null, hash: null },
    'owner',
  )
  return { workflowId: workflow.body.id, leadId: lead.body.lead.id }
}

async function enroll(
  automation: AutomationService,
  ws: string,
  workflowId: string,
  leadId: string,
) {
  const result = await automation.enroll(ws, {
    workflowId,
    subjectType: 'lead',
    subjectId: leadId,
    origin: 'workflow',
    confirm: false,
    correlationId: 'corr-form-1',
    actorId: 'system:public-form',
  })
  return result.body as { run: { id: string; status: string } | null }
}

async function workTasks(gateway: WorkGateway) {
  return gateway.read((engine) => ({
    page: engine.listTasks({}),
    links: engine.snapshot().links,
    activities: engine.snapshot().activities,
  }))
}

type Harness = {
  repo: AutomationRepository
  tenantWork: (ws: string) => Promise<WorkGateway>
  newWorkspace: () => Promise<string>
}

/** Same behavioural contract for the memory repository and for a real database. */
function contract(name: string, harness: () => Harness) {
  describe(name, () => {
    it('create_task writes one canonical Work task with workflow provenance', async () => {
      const h = harness()
      const ws = await h.newWorkspace()
      const automation = service(h.repo, { [ws]: ['usr_owner'] })
      const { workflowId, leadId } = await leadWorkflow(automation, ws, [
        { id: 'task', type: 'create_task', title: 'Call the lead', assigneeId: 'usr_owner' },
      ])
      const { run } = await enroll(automation, ws, workflowId, leadId)
      expect(run?.status).toBe('succeeded')

      const { page, links, activities } = await workTasks(await h.tenantWork(ws))
      expect(page.total).toBe(1)
      const task = page.items[0]!
      expect(task).toMatchObject({
        title: 'Call the lead',
        origin: 'workflow',
        status: 'open',
        ownerId: 'usr_owner',
        createdBy: AUTOMATION_ACTOR,
      })
      const targets = links
        .filter((link) => link.fromType === 'task' && link.fromId === task.id)
        .map((link) => `${link.toType}:${link.toId}`)
        .sort()
      expect(targets).toEqual(
        [`lead:${leadId}`, `workflow:${workflowId}`, `workflow_run:${run!.id}`].sort(),
      )
      expect(activities.at(-1)).toMatchObject({ origin: 'workflow', correlationId: 'corr-form-1' })

      const byLead = await (
        await h.tenantWork(ws)
      ).read((engine) => engine.listTasks({ entityType: 'lead', entityId: leadId }))
      expect(byLead.items.map((item) => item.id)).toEqual([task.id])

      const detail = await automation.getRun(ws, run!.id)
      const steps = (detail.body as { steps: StepRow[] }).steps
      expect(steps[0]).toMatchObject({ status: 'succeeded', outputRef: `task:${task.id}` })

      const legacy = await automation.listTasks(ws, { limit: 10, offset: 0, direction: 'asc' })
      expect(legacy.body.items).toEqual([
        expect.objectContaining({
          id: task.id,
          workTaskId: task.id,
          leadId,
          workflowId,
          runId: run!.id,
          status: 'open',
          legacy: false,
        }),
      ])
    })

    it('a client association replace cannot erase or forge workflow provenance', async () => {
      const h = harness()
      const ws = await h.newWorkspace()
      const automation = service(h.repo)
      const { workflowId, leadId } = await leadWorkflow(automation, ws, [
        { id: 'task', type: 'create_task', title: 'Keep provenance' },
      ])
      const { run } = await enroll(automation, ws, workflowId, leadId)
      const work = await h.tenantWork(ws)
      const task = (await workTasks(work)).page.items[0]!
      const targets = async () =>
        (await workTasks(await h.tenantWork(ws))).links
          .filter((link) => link.fromType === 'task' && link.fromId === task.id)
          .map((link) => `${link.toType}:${link.toId}`)
          .sort()
      const provenance = [
        `lead:${leadId}`,
        `workflow:${workflowId}`,
        `workflow_run:${run!.id}`,
      ].sort()

      await work.commit(null, (engine) => ({
        status: 200,
        body: engine.updateTask(task.id, { version: 1, associations: [] }, 'usr_owner'),
      }))
      expect(await targets()).toEqual(provenance)

      await work.commit(null, (engine) => ({
        status: 200,
        body: engine.updateTask(
          task.id,
          { version: 2, associations: [{ entityType: 'deal', entityId: 'deal_1' }] },
          'usr_owner',
        ),
      }))
      expect(await targets()).toEqual([...provenance, 'deal:deal_1'].sort())

      await work.commit(null, (engine) => ({
        status: 200,
        body: engine.updateTask(task.id, { version: 3, associations: [] }, 'usr_owner'),
      }))
      expect(await targets()).toEqual(provenance)

      await expect(
        work.commit(null, (engine) => ({
          status: 200,
          body: engine.updateTask(
            task.id,
            { version: 4, associations: [{ entityType: 'workflow_run', entityId: 'forged' }] },
            'usr_owner',
          ),
        })),
      ).rejects.toMatchObject({ code: 'VALIDATION_FAILED', field: 'associations' })
      expect(await targets()).toEqual(provenance)
    })

    it('an interrupted step replays the same task instead of creating a second one', async () => {
      const h = harness()
      const ws = await h.newWorkspace()
      let failNext = true
      const flaky: AutomationRepository = new Proxy(h.repo, {
        get(target, prop, receiver) {
          if (prop === 'updateStep')
            return async (row: StepRow) => {
              if (failNext && row.outputRef?.startsWith('task:')) {
                failNext = false
                throw new Error('process killed after the task commit')
              }
              return target.updateStep(row)
            }
          const value = Reflect.get(target, prop, receiver)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
      const automation = service(flaky)
      const { workflowId, leadId } = await leadWorkflow(automation, ws, [
        { id: 'task', type: 'create_task', title: 'Exactly once' },
      ])
      await expect(enroll(automation, ws, workflowId, leadId)).rejects.toThrow('process killed')
      // Memory keeps the half-done run and resumes it; PostgreSQL rolled it back, so the
      // retried enrollment starts it again. Both must end with one task.
      await enroll(automation, ws, workflowId, leadId)
      await automation.resumeDue(ws)
      await automation.resumeDue(ws)
      const { page } = await workTasks(await h.tenantWork(ws))
      expect(page.items.map((task) => task.title)).toEqual(['Exactly once'])
      const runs = await automation.listRuns(
        ws,
        { workflowId },
        {
          limit: 10,
          offset: 0,
          direction: 'asc',
        },
      )
      expect(runs.body.items.map((item) => item.status)).toEqual(['succeeded'])
    })

    it('complete_task completes the canonical task and is idempotent', async () => {
      const h = harness()
      const ws = await h.newWorkspace()
      const work = await h.tenantWork(ws)
      const created = await work.commit(null, (engine) => ({
        status: 201,
        body: engine.createTask({ title: 'Manual follow-up' }, 'usr_owner'),
      }))
      const taskId = created.body.task.id
      const automation = service(h.repo)
      const { workflowId, leadId } = await leadWorkflow(automation, ws, [
        { id: 'done', type: 'complete_task', taskId },
      ])
      const { run } = await enroll(automation, ws, workflowId, leadId)
      expect(run?.status).toBe('succeeded')
      const task = await (await h.tenantWork(ws)).read((engine) => engine.getTask(taskId))
      expect(task).toMatchObject({ status: 'completed', version: 2 })
    })

    it('complete_task of a task in another workspace fails without touching it', async () => {
      const h = harness()
      const ws = await h.newWorkspace()
      const other = await h.newWorkspace()
      const foreign = await (
        await h.tenantWork(other)
      ).commit(null, (engine) => ({
        status: 201,
        body: engine.createTask({ title: 'Not yours' }, 'usr_other'),
      }))
      const automation = service(h.repo)
      const { workflowId, leadId } = await leadWorkflow(automation, ws, [
        { id: 'done', type: 'complete_task', taskId: foreign.body.task.id },
      ])
      const { run } = await enroll(automation, ws, workflowId, leadId)
      expect(run).toMatchObject({ status: 'failed', failureReason: 'TASK_NOT_FOUND' })
      const untouched = await (
        await h.tenantWork(other)
      ).read((engine) => engine.getTask(foreign.body.task.id))
      expect(untouched).toMatchObject({ status: 'open', version: 1 })
      expect((await workTasks(await h.tenantWork(ws))).page.total).toBe(0)
    })

    it('an inactive or removed assignee leaves the task unassigned', async () => {
      const h = harness()
      const ws = await h.newWorkspace()
      const automation = service(h.repo, { [ws]: [] })
      const { workflowId, leadId } = await leadWorkflow(automation, ws, [
        { id: 'task', type: 'create_task', title: 'Owner left', assigneeId: 'usr_removed' },
      ])
      await enroll(automation, ws, workflowId, leadId)
      const { page } = await workTasks(await h.tenantWork(ws))
      expect(page.items[0]).toMatchObject({ title: 'Owner left', ownerId: null })
    })

    it('a failed downstream step keeps the task and the failure, retry does not duplicate', async () => {
      const h = harness()
      const ws = await h.newWorkspace()
      // 400 is permanent; a 5xx would be re-sent on its own and leave the run waiting.
      let status = 400
      const automation = new AutomationService(
        h.repo,
        () => NOW,
        () => `auto_${randomUUID()}`,
        () => 'signing-secret',
        async () => ({ status }),
      )
      const { workflowId, leadId } = await leadWorkflow(automation, ws, [
        { id: 'task', type: 'create_task', title: 'Before webhook' },
        { id: 'hook', type: 'webhook', url: 'https://hooks.example.com/aera' },
      ])
      const { run } = await enroll(automation, ws, workflowId, leadId)
      expect(run).toMatchObject({ status: 'failed' })
      status = 204
      const retried = await automation.retryRun(ws, run!.id, false)
      expect(retried.body).toMatchObject({ status: 'succeeded' })
      const { page } = await workTasks(await h.tenantWork(ws))
      expect(page.items.map((task) => task.title)).toEqual(['Before webhook'])
    })
  })
}

contract('workflow tasks through Work (memory)', () => {
  const repo = new MemoryAutomationRepository()
  let n = 0
  return {
    repo,
    tenantWork: (ws) => repo.work(ws),
    newWorkspace: async () => `ws_mem_${++n}_${randomUUID().slice(0, 8)}`,
  }
})

describe('work API rejects forged workflow provenance', () => {
  it('a user cannot create a task that claims to come from a workflow', async () => {
    const repo = new MemoryAutomationRepository()
    const work = await repo.work('ws_forge')
    await expect(
      work.commit(null, (engine) => ({
        status: 201,
        body: engine.createTask({ title: 'Fake', origin: 'workflow' }, 'usr_attacker'),
      })),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED', field: 'origin' })
  })
})

const DATABASE_URL = process.env['AERA_TEST_DATABASE_URL']

function drizzleHarness(db: () => AeraDatabase): () => Harness {
  return () => {
    const store = new DrizzleTenantStore(db())
    return {
      repo: new DrizzleAutomationRepository(db()),
      tenantWork: async (ws) => (await store.forWorkspace(ws)).work(),
      newWorkspace: async () => {
        const id = `ws_pg_${randomUUID().slice(0, 12)}`
        await store.createWorkspace(workspace(id))
        return id
      },
    }
  }
}

describe('workflow tasks through Work (PGlite)', () => {
  let pg: Awaited<ReturnType<typeof createPgliteDb>> | undefined
  beforeAll(async () => {
    pg = await createPgliteDb()
  })
  afterAll(async () => {
    await pg?.close()
  })
  contract(
    'PGlite',
    drizzleHarness(() => pg!.db as unknown as AeraDatabase),
  )
})

describe.skipIf(!DATABASE_URL)('workflow tasks through Work (real PostgreSQL)', () => {
  let pg: ReturnType<typeof createPostgresDb> | undefined
  beforeAll(async () => {
    await migrateDatabaseUrl(DATABASE_URL!)
    pg = createPostgresDb(DATABASE_URL!)
  })
  afterAll(async () => {
    await pg?.close()
  })
  contract(
    'PostgreSQL',
    drizzleHarness(() => pg!.db as unknown as AeraDatabase),
  )

  it('two concurrent resumes of one interrupted run create exactly one task', async () => {
    const harness = drizzleHarness(() => pg!.db as unknown as AeraDatabase)()
    const ws = await harness.newWorkspace()
    const second = createPostgresDb(DATABASE_URL!)
    try {
      let now = NOW
      const left = service(harness.repo, {}, () => now)
      const right = service(
        new DrizzleAutomationRepository(second.db as unknown as AeraDatabase),
        {},
        () => now,
      )
      const { workflowId, leadId } = await leadWorkflow(left, ws, [
        { id: 'wait', type: 'delay', mode: 'for', minutes: 1 },
        { id: 'task', type: 'create_task', title: 'Concurrent' },
      ])
      expect((await enroll(left, ws, workflowId, leadId)).run?.status).toBe('waiting')
      now = new Date(NOW.getTime() + 5 * 60_000)
      await Promise.all([left.resumeDue(ws), right.resumeDue(ws), left.resumeDue(ws)])
      const { page } = await workTasks(await harness.tenantWork(ws))
      expect(page.items.map((task) => task.title)).toEqual(['Concurrent'])
    } finally {
      await second.close()
    }
  })
})
