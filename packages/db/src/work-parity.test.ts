import { createPgliteDb, DrizzleTenantStore } from '@aera/db'
import { MVP_ENTITLEMENTS, type Workspace } from '@aera/domain'
import { MemoryTenantStore } from '@aera/ingestion'
import { afterAll, describe, expect, it } from 'vitest'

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

async function createTask(store: MemoryTenantStore | DrizzleTenantStore) {
  const repo = await store.forWorkspace(workspace.id)
  const outcome = await repo
    .work()
    .commit({ key: 'parity-key-00000001', hash: 'same-hash' }, (engine) => ({
      status: 201,
      body: engine.createTask({ title: 'Parity', type: 'todo', origin: 'user' }, 'user_parity'),
    }))
  const page = await repo.work().read((engine) => engine.listTasks({}))
  return { id: outcome.body.task.id, total: page.total, title: page.items[0]?.title ?? null }
}

describe('work store parity', () => {
  let close: (() => Promise<void>) | undefined
  afterAll(async () => {
    await close?.()
  })

  it('memory and postgres agree on a stored task', async () => {
    const memory = new MemoryTenantStore()
    await memory.createWorkspace(workspace)
    const pg = await createPgliteDb()
    close = pg.close
    const drizzle = new DrizzleTenantStore(pg.db)
    await drizzle.createWorkspace(workspace)
    const left = await createTask(memory)
    const right = await createTask(drizzle)
    expect(left.total).toBe(1)
    expect(right.total).toBe(1)
    expect(left.title).toBe(right.title)
    expect(right.title).toBe('Parity')
  })
})
