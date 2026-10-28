import { createPgliteDb, DrizzleTenantStore, workActivities, workTasks } from '@aera/db'
import { MVP_ENTITLEMENTS, type Workspace } from '@aera/domain'
import { MemoryTenantStore } from '@aera/ingestion'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const workspace: Workspace = {
  id: 'ws_work_parity',
  name: 'Parity',
  status: 'active',
  baseCurrency: 'RUB',
  timezone: 'Europe/Amsterdam',
  locale: 'ru-RU',
  isDemo: false,
  entitlements: MVP_ENTITLEMENTS,
}

type Store = MemoryTenantStore | DrizzleTenantStore

async function createTask(store: Store, title: string, key: string) {
  const repo = await store.forWorkspace(workspace.id)
  const outcome = await repo.work().commit({ key, hash: 'same-hash' }, (engine) => ({
    status: 201,
    body: engine.createTask(
      {
        title,
        type: 'todo',
        associations: [{ entityType: 'deal', entityId: 'deal_1' }],
      },
      'user_parity',
    ),
  }))
  return outcome.body.task
}

async function snapshot(store: Store) {
  const repo = await store.forWorkspace(workspace.id)
  return repo.work().read((engine) => {
    const state = engine.snapshot()
    return {
      tasks: state.tasks.map((task) => `${task.title}:${task.status}:${task.version}`).sort(),
      activities: state.activities.length,
      links: state.links.length,
      timeline: engine
        .listActivities('deal', 'deal_1')
        .items.map((item) => `${item.type}:${item.summary}`)
        // Entries written in the same millisecond tie on time; their ids are random.
        .sort(),
    }
  })
}

describe('work store parity', () => {
  let memory: MemoryTenantStore
  let drizzle: DrizzleTenantStore
  let close: () => Promise<void>
  let db: Awaited<ReturnType<typeof createPgliteDb>>['db']

  beforeAll(async () => {
    memory = new MemoryTenantStore()
    await memory.createWorkspace(workspace)
    const pg = await createPgliteDb()
    close = pg.close
    db = pg.db
    drizzle = new DrizzleTenantStore(pg.db)
    await drizzle.createWorkspace(workspace)
    for (const store of [memory, drizzle]) {
      const first = await createTask(store, 'Parity', 'parity-key-00000001')
      await createTask(store, 'Second', 'parity-key-00000002')
      const repo = await store.forWorkspace(workspace.id)
      await repo.work().commit(null, (engine) => ({
        status: 200,
        body: engine.completeTask(first.id, 'user_parity'),
      }))
    }
  }, 60_000)

  afterAll(async () => {
    await close?.()
  })

  it('memory and postgres agree on stored tasks, history and the record timeline', async () => {
    const left = await snapshot(memory)
    const right = await snapshot(drizzle)
    expect(right).toEqual(left)
    expect(right.tasks).toEqual(['Parity:completed:2', 'Second:open:1'])
    expect(right.timeline).toEqual(['task:completed', 'task:created', 'task:created'])
  })

  it('writes only changed rows and never rewrites history', async () => {
    const before = await db
      .select({ id: workActivities.id })
      .from(workActivities)
      .where(eq(workActivities.workspaceId, workspace.id))
    const second = (await db.select().from(workTasks).where(eq(workTasks.title, 'Second')))[0]!
    const repo = await drizzle.forWorkspace(workspace.id)
    await repo.work().commit(null, (engine) => ({
      status: 200,
      body: engine.completeTask(second.id, 'user_parity'),
    }))
    const after = await db
      .select({ id: workActivities.id })
      .from(workActivities)
      .where(eq(workActivities.workspaceId, workspace.id))
    expect(after.map((row) => row.id)).toEqual(expect.arrayContaining(before.map((row) => row.id)))
    expect(after).toHaveLength(before.length + 1)
    const untouched = (await db.select().from(workTasks).where(eq(workTasks.title, 'Parity')))[0]!
    expect(untouched.version).toBe(2)
  })
})
