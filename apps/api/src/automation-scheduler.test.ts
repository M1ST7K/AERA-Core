import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  AutomationService,
  createPostgresDb,
  DrizzleAutomationRepository,
  DrizzleTenantStore,
  MemoryAutomationRepository,
  migrateDatabaseUrl,
  RESUME_MAX_ATTEMPTS,
  type AeraDatabase,
  type AutomationAudit,
  type AutomationRepository,
} from '@aera/db'
import { MVP_ENTITLEMENTS, type WorkGateway } from '@aera/domain'
import { createAutomationResumeSweep, startAutomationResumeScheduler } from './automation-scheduler'

const START = new Date('2026-10-27T09:00:00.000Z')
const minutes = (n: number) => new Date(START.getTime() + n * 60_000)

type Clock = { now: Date }

function service(repo: AutomationRepository, clock: Clock) {
  return new AutomationService(
    repo,
    () => clock.now,
    () => `auto_${randomUUID()}`,
    () => 'signing-secret',
    async () => ({ status: 204 }),
  )
}

async function delayedTaskRun(automation: AutomationService, ws: string, title = 'After delay') {
  await automation.getSettings(ws)
  const workflow = await automation.saveWorkflow(
    ws,
    {
      name: 'Delay then task',
      enabled: true,
      definition: {
        version: 1,
        trigger: { type: 'lead_created' },
        conditions: [],
        branches: [],
        elseActions: [
          { id: 'wait', type: 'delay', mode: 'for', minutes: 30 },
          { id: 'task', type: 'create_task', title },
        ],
      },
    },
    { key: null, hash: null },
  )
  const lead = await automation.createLead(
    ws,
    { sourceType: 'form', sourceName: 'Site', email: `l-${randomUUID()}@example.com` },
    { key: null, hash: null },
    'owner',
  )
  const enrolled = await automation.enroll(ws, {
    workflowId: workflow.body.id,
    subjectType: 'lead',
    subjectId: lead.body.lead.id,
    origin: 'workflow',
    confirm: false,
    actorId: 'system:public-form',
  })
  const run = (enrolled.body as { run: { id: string; status: string } }).run
  expect(run.status).toBe('waiting')
  return { workflowId: workflow.body.id, runId: run.id }
}

async function taskTitles(work: WorkGateway) {
  return work.read((engine) => engine.listTasks({}).items.map((task) => task.title))
}

function sweepFor(
  automation: AutomationService,
  clock: Clock,
  overrides: Partial<Parameters<typeof createAutomationResumeSweep>[0]> = {},
) {
  const audits: Array<{ workspaceId: string; audits: readonly AutomationAudit[] }> = []
  const logs: Array<Record<string, unknown>> = []
  const sweep = createAutomationResumeSweep({
    service: automation,
    isWorkspaceActive: async () => true,
    writeAudits: async (workspaceId, items) => {
      audits.push({ workspaceId, audits: items })
    },
    now: () => clock.now,
    log: (entry) => logs.push(entry),
    ...overrides,
  })
  return { sweep, audits, logs }
}

describe('automation resume scheduler (memory)', () => {
  it('does not run before due and runs once after due', async () => {
    const clock = { now: START }
    const repo = new MemoryAutomationRepository()
    const automation = service(repo, clock)
    const { runId } = await delayedTaskRun(automation, 'ws_a')
    const { sweep, audits, logs } = sweepFor(automation, clock)

    clock.now = minutes(10)
    expect(await sweep()).toMatchObject({ workspaces: 0, resumed: 0 })
    expect(await taskTitles(await repo.work('ws_a'))).toEqual([])

    clock.now = minutes(31)
    expect(await sweep()).toMatchObject({ workspaces: 1, resumed: 1, failed: 0 })
    expect(await sweep()).toMatchObject({ workspaces: 0, resumed: 0 })
    expect(await taskTitles(await repo.work('ws_a'))).toEqual(['After delay'])
    expect((await automation.getRun('ws_a', runId)).body).toMatchObject({ status: 'succeeded' })
    expect(audits[0]?.audits[0]).toMatchObject({
      action: 'run_recorded',
      targetId: runId,
      details: { resumed: true, unattended: true },
    })
    expect(logs.find((entry) => entry['event'] === 'automation.resume.sweep')).toMatchObject({
      resumed: 1,
    })
  })

  it('skips frozen, inactive and disabled; one broken workspace does not block others', async () => {
    const clock = { now: START }
    const repo = new MemoryAutomationRepository()
    const automation = service(repo, clock)
    await delayedTaskRun(automation, 'ws_frozen')
    await delayedTaskRun(automation, 'ws_broken')
    await delayedTaskRun(automation, 'ws_ok')
    const disabled = await delayedTaskRun(automation, 'ws_disabled')
    await automation.setWorkflowEnabled('ws_disabled', disabled.workflowId, false)
    const { sweep, logs } = sweepFor(automation, clock, {
      isFrozen: async (ws) => ws === 'ws_frozen',
      isWorkspaceActive: async (ws) => {
        if (ws === 'ws_broken') throw new Error('tenant store down\nsecret')
        return true
      },
    })
    clock.now = minutes(31)
    const report = await sweep()
    expect(report).toMatchObject({ workspaces: 3, resumed: 1, skipped: 1, errors: 1 })
    expect(await taskTitles(await repo.work('ws_ok'))).toEqual(['After delay'])
    expect(await taskTitles(await repo.work('ws_frozen'))).toEqual([])
    expect(await taskTitles(await repo.work('ws_disabled'))).toEqual([])
    const error = logs.find((entry) => entry['event'] === 'automation.resume.workspace_error')
    expect(error).toMatchObject({ workspaceId: 'ws_broken' })
    expect(String(error?.['error'])).not.toContain('\n')

    // A frozen workspace is not re-checked within the skip window, then resumes once unfrozen.
    expect(await sweep()).toMatchObject({ skipped: 0 })
    expect(await automation.dueWorkspaces(10)).toContain('ws_frozen')
  })

  it('retries a throwing resume with backoff and fails the run after the bound', async () => {
    const clock = { now: START }
    const base = new MemoryAutomationRepository()
    let failures = 0
    const repo: AutomationRepository = new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === 'listSteps')
          return async (runId: string) => {
            if (failures > 0) {
              failures -= 1
              throw new Error('transient database error')
            }
            return target.listSteps(runId)
          }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const automation = service(repo, clock)
    const { runId } = await delayedTaskRun(automation, 'ws_retry')
    const { sweep } = sweepFor(automation, clock)
    failures = 2

    clock.now = minutes(31)
    expect(await sweep()).toMatchObject({ failed: 1, resumed: 0 })
    expect(await base.getRun('ws_retry', runId)).toMatchObject({
      status: 'waiting',
      resumeAttempts: 1,
      lastResumeError: 'transient database error',
      resumeAt: minutes(32).toISOString(),
    })
    expect(await sweep()).toMatchObject({ workspaces: 0 })
    clock.now = minutes(32)
    expect(await sweep()).toMatchObject({ failed: 1 })
    clock.now = minutes(40)
    expect(await sweep()).toMatchObject({ resumed: 1 })
    expect(await taskTitles(await base.work('ws_retry'))).toEqual(['After delay'])

    const poison = await delayedTaskRun(automation, 'ws_retry', 'Never')
    failures = 100
    let at = 80
    for (let attempt = 0; attempt < RESUME_MAX_ATTEMPTS; attempt += 1) {
      at += 60
      clock.now = minutes(at)
      await sweep()
    }
    expect(await base.getRun('ws_retry', poison.runId)).toMatchObject({
      status: 'failed',
      failureReason: 'RESUME_RETRY_EXHAUSTED',
      resumeAttempts: RESUME_MAX_ATTEMPTS,
    })
  })

  it('refuses unattended execution of an AI-origin run', async () => {
    const clock = { now: START }
    const repo = new MemoryAutomationRepository()
    const automation = service(repo, clock)
    const { runId } = await delayedTaskRun(automation, 'ws_ai')
    const run = await repo.getRun('ws_ai', runId)
    await repo.updateRun({ ...run!, origin: 'ai' })
    const { sweep, audits } = sweepFor(automation, clock)
    clock.now = minutes(31)
    expect(await sweep()).toMatchObject({ refused: 1, resumed: 0 })
    expect((await automation.getRun('ws_ai', runId)).body).toMatchObject({
      status: 'failed',
      failureReason: 'UNATTENDED_ORIGIN_REFUSED',
    })
    expect(await taskTitles(await repo.work('ws_ai'))).toEqual([])
    expect(audits[0]?.audits[0]).toMatchObject({ action: 'automation_origin_refused' })
  })

  it('stop waits for the in-flight sweep', async () => {
    const clock = { now: START }
    const repo = new MemoryAutomationRepository()
    const automation = service(repo, clock)
    let release: () => void = () => {}
    let entered = false
    const scheduler = startAutomationResumeScheduler({
      service: automation,
      isWorkspaceActive: async () => {
        entered = true
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return true
      },
      writeAudits: async () => {},
      now: () => clock.now,
      intervalMs: 10,
      log: () => {},
    })
    await delayedTaskRun(automation, 'ws_stop')
    clock.now = minutes(31)
    await new Promise((resolve) => setTimeout(resolve, 2_100))
    expect(entered).toBe(true)
    let stopped = false
    const stopping = scheduler.stop().then(() => {
      stopped = true
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(stopped).toBe(false)
    release()
    await stopping
    expect(stopped).toBe(true)
  })
})

const DATABASE_URL = process.env['AERA_TEST_DATABASE_URL']

describe.skipIf(!DATABASE_URL)('automation resume scheduler (real PostgreSQL)', () => {
  let a: ReturnType<typeof createPostgresDb>
  let b: ReturnType<typeof createPostgresDb>
  beforeAll(async () => {
    await migrateDatabaseUrl(DATABASE_URL!)
    a = createPostgresDb(DATABASE_URL!)
    b = createPostgresDb(DATABASE_URL!)
  })
  afterAll(async () => {
    await a?.close()
    await b?.close()
  })

  const db = (pg: ReturnType<typeof createPostgresDb>) => pg.db as unknown as AeraDatabase

  async function workspace() {
    const id = `ws_sched_${randomUUID().slice(0, 12)}`
    await new DrizzleTenantStore(db(a)).createWorkspace({
      id,
      name: 'Scheduler',
      status: 'active',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: MVP_ENTITLEMENTS,
    })
    return id
  }

  const work = async (ws: string) => (await new DrizzleTenantStore(db(a)).forWorkspace(ws)).work()

  it('a restarted process resumes a run the previous process scheduled', async () => {
    const ws = await workspace()
    const clock = { now: START }
    const before = service(new DrizzleAutomationRepository(db(a)), clock)
    const { runId } = await delayedTaskRun(before, ws)
    // "Restart": a new repository and service on another connection pool, nothing in memory.
    const after = service(new DrizzleAutomationRepository(db(b)), clock)
    clock.now = minutes(31)
    const { sweep } = sweepFor(after, clock)
    const report = await sweep()
    expect(report.resumed).toBeGreaterThanOrEqual(1)
    expect((await after.getRun(ws, runId)).body).toMatchObject({ status: 'succeeded' })
    expect(await taskTitles(await work(ws))).toEqual(['After delay'])
  })

  it('two replicas sweeping concurrently execute each run exactly once', async () => {
    const ws = await workspace()
    const clock = { now: START }
    const left = service(new DrizzleAutomationRepository(db(a)), clock)
    const right = service(new DrizzleAutomationRepository(db(b)), clock)
    for (let i = 0; i < 5; i += 1) await delayedTaskRun(left, ws, `Task ${i}`)
    clock.now = minutes(31)
    const reports = await Promise.all([
      sweepFor(left, clock).sweep(),
      sweepFor(right, clock).sweep(),
      sweepFor(left, clock).sweep(),
    ])
    const titles = (await taskTitles(await work(ws))).sort()
    expect(titles).toEqual(['Task 0', 'Task 1', 'Task 2', 'Task 3', 'Task 4'])
    expect(reports.reduce((sum, report) => sum + report.failed + report.errors, 0)).toBe(0)
    const runs = await left.listRuns(ws, null, { limit: 10, offset: 0, direction: 'asc' })
    expect(runs.body.items.every((run) => run.status === 'succeeded')).toBe(true)
  })

  it('a held lock blocks the sweep; once the holder transaction ends work resumes', async () => {
    const ws = await workspace()
    const clock = { now: START }
    const automation = service(new DrizzleAutomationRepository(db(a)), clock)
    await delayedTaskRun(automation, ws)
    clock.now = minutes(31)

    // The lock is transaction-scoped, so a crashed holder (rolled-back transaction or dropped
    // session) releases it exactly like a holder that finishes.
    let locked = false
    let release: () => void = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const held = db(b).transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${ws}))`)
      locked = true
      await released
      throw new Error('holder crashed')
    })
    const settled = held.catch(() => undefined)
    while (!locked) await new Promise((resolve) => setTimeout(resolve, 20))

    const { sweep } = sweepFor(automation, clock)
    expect(await sweep()).toMatchObject({ busy: 1, resumed: 0 })
    expect(await taskTitles(await work(ws))).toEqual([])

    release()
    await settled
    expect(await sweep()).toMatchObject({ busy: 0, resumed: 1 })
    expect(await taskTitles(await work(ws))).toEqual(['After delay'])
  })

  it('due-workspace lookup uses the partial due index', async () => {
    const plan = await db(a).transaction(async (tx) => {
      await tx.execute(sql`set local enable_seqscan = off`)
      return rowsOf<Record<string, string>>(
        await tx.execute(
          sql`explain select workspace_id from automation_runs where status = 'waiting' and (resume_at <= now() or resume_at is null)`,
        ),
      )
    })
    expect(JSON.stringify(plan)).toMatch(/automation_runs_due_idx/)
  })
})

function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : ((result as { rows?: T[] }).rows ?? [])) as T[]
}
