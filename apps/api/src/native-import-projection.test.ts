import { MVP_ENTITLEMENTS, emptyWorkState, WorkEngine } from '@aera/domain'
import { createPgliteDb, DrizzleTenantStore } from '@aera/db'
import { describe, expect, it } from 'vitest'
import { projectPendingNativeImports, reconcilePendingNativeImports } from './work-routes'

function pendingDeal() {
  let next = 0
  const engine = new WorkEngine(emptyWorkState(), {
    now: '2026-11-09T00:00:00.000Z',
    id: () => 'work_' + (++next),
  })
  const result = engine.importRows({
    format: 'csv',
    fileName: 'deals.csv',
    entityType: 'deal',
    mode: 'entity',
    actorId: 'user_revocable',
    nativeProjection: true,
    rows: [{ title: 'Pending customer deal' }],
  })
  expect(result.job.status).toBe('partial')
  const gateway = {
    read: async <T>(fn: (work: WorkEngine) => T) => fn(engine),
    commit: async <T>(_key: unknown, fn: (work: WorkEngine) => T) => fn(engine),
  } as unknown as Parameters<typeof projectPendingNativeImports>[2]['work'] extends () => infer W ? W : never
  return {
    engine,
    job: result.job,
    repo: { work: () => gateway },
  }
}

describe('native import outbox actor permission boundary', () => {
  it('never creates a CRM pipeline or row when the importer was revoked', async () => {
    const { engine, repo, job } = pendingDeal()
    const commands: string[] = []
    const records = {
      run: async (_id: unknown, command: { type: string }) => {
        commands.push(command.type)
        throw new Error('Native access must not be attempted')
      },
    } as unknown as Parameters<typeof projectPendingNativeImports>[0]
    const projected = await projectPendingNativeImports(
      records, 'ws_1', repo, () => new Date(), job.id, 50,
      async (actorId) => { expect(actorId).toBe('user_revocable'); return false },
    )
    expect(projected).toBe(0)
    expect(commands).toEqual([])
    expect(engine.getImport(job.id)?.status).toBe('partial')
    expect(engine.pendingNativeImportProjections()).toHaveLength(1)
  })

  it('does not replay a former importer after downgrade to an active member without CRM-write permission', async () => {
    const { engine, repo, job } = pendingDeal()
    let role: 'member' | 'owner' = 'member'
    const store = {
      listWorkspaceIds: async () => ['ws_1'],
      forWorkspace: async () => ({ ...repo, getWorkspace: async () => ({ status: 'active' }) }),
      listMemberships: async (actorId: string) => {
        expect(actorId).toBe('user_revocable')
        return [{ workspaceId: 'ws_1', status: 'active', role }]
      },
    } as unknown as Parameters<typeof reconcilePendingNativeImports>[0]
    const commands: string[] = []
    const records = {
      run: async (_id: unknown, command: { type: string }) => {
        commands.push(command.type)
        return command.type === 'list'
          ? { kind: 'list', body: { items: [{ id: 'pipeline_1', stages: [] }] } }
          : { kind: 'entity', body: { id: 'native_deal_1' } }
      },
    } as unknown as Parameters<typeof reconcilePendingNativeImports>[1]
    const clock = () => new Date('2026-11-09T12:00:00.000Z')
    expect(await reconcilePendingNativeImports(store, records, clock, 20, undefined, async () => true)).toBe(0)
    expect(commands).toEqual([])
    expect(engine.getImport(job.id)?.status).toBe('partial')
    expect(engine.pendingNativeImportProjections()).toHaveLength(1)

    role = 'owner'
    expect(await reconcilePendingNativeImports(store, records, clock, 20, undefined, async () => true)).toBe(1)
    expect(commands).toEqual(['list', 'create'])
    expect(engine.getImport(job.id)?.status).toBe('succeeded')
    expect(await reconcilePendingNativeImports(store, records, clock, 20, undefined, async () => true)).toBe(0)
    expect(commands).toEqual(['list', 'create'])
  })

  it('never creates the default pipeline after import permission is revoked during lookup', async () => {
    const { engine, repo, job } = pendingDeal()
    let actorAllowed = true
    const commands: string[] = []
    const records = {
      run: async (_workspaceId: string, command: { type: string; object: string }) => {
        commands.push(command.type + ':' + command.object)
        if (command.type === 'list') {
          // The actor is downgraded while the DB pipeline lookup is in flight.
          actorAllowed = false
          return { kind: 'list', body: { items: [] } }
        }
        throw new Error('Unauthorized native pipeline creation')
      },
    } as unknown as Parameters<typeof projectPendingNativeImports>[0]
    const projected = await projectPendingNativeImports(
      records, 'ws_1', repo, () => new Date(), job.id, 50,
      async () => actorAllowed,
    )
    expect(projected).toBe(0)
    expect(commands).toEqual(['list:pipeline'])
    expect(engine.getImport(job.id)?.status).toBe('partial')
    expect(engine.pendingNativeImportProjections()).toHaveLength(1)
  })

  it('rechecks permission after pipeline lookup, before creating a native row', async () => {
    const { engine, repo, job } = pendingDeal()
    let checked = 0
    const commands: string[] = []
    const records = {
      run: async (_id: unknown, command: { type: string }) => {
        commands.push(command.type)
        return { kind: 'list', body: { items: [{ id: 'pipeline_1', stages: [] }] } }
      },
    } as unknown as Parameters<typeof projectPendingNativeImports>[0]
    const projected = await projectPendingNativeImports(
      records, 'ws_1', repo, () => new Date(), job.id, 50,
      async () => ++checked === 1,
    )
    expect(projected).toBe(0)
    expect(commands).toEqual(['list'])
    expect(engine.getImport(job.id)?.status).toBe('partial')
  })

  it('acknowledges the native entity exactly once after authorization and safe replay', async () => {
    const { engine, repo, job } = pendingDeal()
    const commands: string[] = []
    const records = {
      run: async (_id: unknown, command: { type: string }) => {
        commands.push(command.type)
        return command.type === 'list'
          ? { kind: 'list', body: { items: [{ id: 'pipeline_1', stages: [] }] } }
          : { kind: 'entity', body: { id: 'native_deal_1' } }
      },
    } as unknown as Parameters<typeof projectPendingNativeImports>[0]
    expect(await projectPendingNativeImports(
      records, 'ws_1', repo, () => new Date(), job.id, 50, async () => true,
    )).toBe(1)
    expect(engine.getImport(job.id)?.status).toBe('succeeded')
    expect(engine.pendingNativeImportProjections()).toHaveLength(0)
    expect(await projectPendingNativeImports(
      records, 'ws_1', repo, () => new Date(), job.id, 50, async () => true,
    )).toBe(0)
    expect(commands).toEqual(['list', 'create'])
  })

  it('persists and reconciles the native outbox after a PostgreSQL store restart', async () => {
    const pg = await createPgliteDb()
    try {
      const workspaceId = 'ws_native_projection_qa'
      const tenant = new DrizzleTenantStore(pg.db)
      await tenant.createWorkspace({
        id: workspaceId, name: 'Native projection QA', status: 'active',
        baseCurrency: 'RUB', timezone: 'Europe/Amsterdam', locale: 'ru-RU',
        isDemo: false, entitlements: MVP_ENTITLEMENTS,
      })
      const repository = await tenant.forWorkspace(workspaceId)
      const created = await repository.work().commit(null, (work) => ({
        status: 201,
        body: work.importRows({
          format: 'csv', fileName: 'people.csv', entityType: 'contact',
          mode: 'entity', actorId: 'usr_importer', nativeProjection: true,
          rows: [{ name: 'Ada', email: 'ada@example.com' }],
        }),
      }))
      expect(created.body.job.status).toBe('partial')

      const restarted = new DrizzleTenantStore(pg.db)
      const reopened = await restarted.forWorkspace(workspaceId)
      expect(await reopened.work().read((work) =>
        work.pendingNativeImportProjections(10, created.body.job.id))).toHaveLength(1)
      let commands = 0
      const records = {
        run: async () => { commands += 1; return { kind: 'entity', body: { id: 'contact_native_1' } } },
      } as unknown as Parameters<typeof projectPendingNativeImports>[0]
      expect(await projectPendingNativeImports(
        records, workspaceId, reopened, () => new Date(), created.body.job.id, 10,
      )).toBe(1)
      const verified = await restarted.forWorkspace(workspaceId)
      expect(await verified.work().read((work) =>
        work.getImport(created.body.job.id)?.status)).toBe('succeeded')
      expect(await verified.work().read((work) =>
        work.pendingNativeImportProjections(10, created.body.job.id))).toHaveLength(0)
      expect(await projectPendingNativeImports(
        records, workspaceId, verified, () => new Date(), created.body.job.id, 10,
      )).toBe(0)
      expect(commands).toBe(1)
    } finally {
      await pg.close()
    }
  }, 60_000)
  it('uses stable default-pipeline idempotency across an interrupted CRM import', async () => {
    const { engine, repo, job } = pendingDeal()
    const pipelineKeys: Array<string | null> = []
    let dealAttempts = 0
    const records = {
      run: async (_workspace: string, command: { type: string; object: string },
        ctx: { idempotencyKey: string | null }) => {
        if (command.type === 'list') return { kind: 'list', body: { items: [] } }
        if (command.object === 'pipeline') {
          pipelineKeys.push(ctx.idempotencyKey)
          return { kind: pipelineKeys.length === 1 ? 'entity' : 'replay',
            body: { id: 'pipeline_1', stages: [{ id: 'stage_1' }] } }
        }
        dealAttempts += 1
        if (dealAttempts === 1) throw new Error('simulated native row write timeout')
        return { kind: 'entity', body: { id: 'native_deal_1' } }
      },
    } as unknown as Parameters<typeof projectPendingNativeImports>[0]
    await expect(projectPendingNativeImports(
      records, 'ws_1', repo, () => new Date(), job.id,
    )).rejects.toThrow('simulated native row write timeout')
    expect(await projectPendingNativeImports(
      records, 'ws_1', repo, () => new Date(), job.id,
    )).toBe(1)
    expect(pipelineKeys).toEqual([
      'native-import-default-pipeline', 'native-import-default-pipeline',
    ])
    expect(engine.getImport(job.id)?.status).toBe('succeeded')
  })

  it('denies background CRM writes for a disabled user despite active owner membership', async () => {
    const { engine, repo, job } = pendingDeal()
    const store = {
      listWorkspaceIds: async () => ['ws_1'],
      forWorkspace: async () => ({ ...repo, getWorkspace: async () => ({ status: 'active' }) }),
      listMemberships: async () => [{ workspaceId: 'ws_1', status: 'active', role: 'owner' }],
    } as unknown as Parameters<typeof reconcilePendingNativeImports>[0]
    const commands: string[] = []
    const records = {
      run: async (_id: unknown, command: { type: string }) => {
        commands.push(command.type)
        return command.type === 'list'
          ? { kind: 'list', body: { items: [{ id: 'pipeline_1', stages: [] }] } }
          : { kind: 'entity', body: { id: 'native_deal_1' } }
      },
    } as unknown as Parameters<typeof reconcilePendingNativeImports>[1]
    const clock = () => new Date('2026-11-09T12:00:00.000Z')
    expect(await reconcilePendingNativeImports(store, records, clock)).toBe(0)
    expect(await reconcilePendingNativeImports(store, records, clock, 20, undefined, async () => false)).toBe(0)
    expect(commands).toEqual([])
    expect(engine.getImport(job.id)?.status).toBe('partial')
    expect(engine.pendingNativeImportProjections()).toHaveLength(1)
    expect(await reconcilePendingNativeImports(store, records, clock, 20, undefined, async () => true)).toBe(1)
    expect(commands).toEqual(['list', 'create'])
    expect(engine.getImport(job.id)?.status).toBe('succeeded')
  })

})
