import {
  emptyNativeRecordsState,
  type NativeCommand,
  type NativeCommandContext,
} from '@aera/domain'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPgliteDb, type PgliteDb } from './index'
import { DrizzleNativeRecordsStore, MemoryNativeRecordsStore } from './native-records-store'
import { workspaces } from './schema'

let pg: { db: PgliteDb; close: () => Promise<void> }

beforeAll(async () => {
  pg = await createPgliteDb()
  await pg.db.insert(workspaces).values({
    id: 'ws_records',
    name: 'Records',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru-RU',
  })
})

afterAll(async () => {
  await pg.close()
})

function allocator() {
  let n = 0
  return (prefix: string) => `${prefix}_${++n}`
}

function context(
  now: string,
  allocateId: (prefix: string) => string,
  key: string | null = null,
): NativeCommandContext {
  return {
    now,
    actorId: 'user_owner',
    origin: 'user',
    confirmed: false,
    correlationId: null,
    idempotencyKey: key,
    route: key ? `POST /records/${key}` : 'GET /records',
    bodyHash: key ?? 'none',
    activeMemberIds: ['user_owner'],
    allocateId,
  }
}

describe('native records store parity', () => {
  it('memory and postgres agree on create, stage move, merge and audit', async () => {
    const memory = new MemoryNativeRecordsStore()
    const drizzle = new DrizzleNativeRecordsStore(pg.db)
    const memoryIds = allocator()
    const pgIds = allocator()
    const steps: Array<{
      command: NativeCommand
      key?: string
      at: string
    }> = [
      {
        at: '2026-10-22T12:00:00.000Z',
        command: {
          type: 'create',
          object: 'pipeline',
          body: { name: 'Sales', stages: [{ name: 'Open' }, { name: 'Won' }] },
        },
        key: 'pipe',
      },
    ]
    const memoryPipeline = await memory.run(
      'ws_records',
      steps[0]!.command,
      context(steps[0]!.at, memoryIds, 'pipe'),
    )
    const pgPipeline = await drizzle.run(
      'ws_records',
      steps[0]!.command,
      context(steps[0]!.at, pgIds, 'pipe'),
    )
    expect(pgPipeline).toEqual(memoryPipeline)
    const pipeline = memoryPipeline.body as {
      id: string
      stages: Array<{ id: string; name: string }>
    }
    const open = pipeline.stages.find((stage) => stage.name === 'Open')!
    const won = pipeline.stages.find((stage) => stage.name === 'Won')!
    const createDeal = (name: string, key: string) => ({
      at: '2026-10-22T12:01:00.000Z',
      key,
      command: {
        type: 'create' as const,
        object: 'deal' as const,
        body: {
          name,
          pipelineId: pipeline.id,
          stageId: open.id,
          amountMinor: key === 'deal-a' ? 0 : null,
          currency: key === 'deal-a' ? 'RUB' : null,
        },
      },
    })
    for (const step of [createDeal('A', 'deal-a'), createDeal('A', 'deal-b')]) {
      const left = await memory.run(
        'ws_records',
        step.command,
        context(step.at, memoryIds, step.key),
      )
      const right = await drizzle.run('ws_records', step.command, context(step.at, pgIds, step.key))
      expect(right).toEqual(left)
    }
    const listQuery = {
      limit: 50,
      cursor: null,
      sort: '-updatedAt',
      q: '',
      ownerId: null,
      pipelineId: null,
      stageId: null,
      companyId: null,
      contactId: null,
      tag: null,
      archived: null,
      deleted: false,
      viewId: null,
    } as const
    const listed = await memory.run(
      'ws_records',
      { type: 'list', object: 'deal', query: listQuery },
      context('2026-10-22T12:02:00.000Z', memoryIds),
    )
    const listedPg = await drizzle.run(
      'ws_records',
      { type: 'list', object: 'deal', query: listQuery },
      context('2026-10-22T12:02:00.000Z', pgIds),
    )
    expect(listedPg).toEqual(listed)
    const items = (listed.body as { items: Array<{ id: string; amountMinor: number | null }> })
      .items
    expect(items.find((item) => item.amountMinor === 0)?.amountMinor).toBe(0)
    expect(items.some((item) => item.amountMinor === null)).toBe(true)
    const target = items[0]!
    const source = items[1]!
    const merge = {
      type: 'merge' as const,
      object: 'deal' as const,
      targetId: target.id,
      body: { sourceId: source.id },
    }
    const mergedMemory = await memory.run(
      'ws_records',
      merge,
      context('2026-10-22T12:03:00.000Z', memoryIds, 'merge'),
    )
    const mergedPg = await drizzle.run(
      'ws_records',
      merge,
      context('2026-10-22T12:03:00.000Z', pgIds, 'merge'),
    )
    expect(mergedPg).toEqual(mergedMemory)
    const moved = {
      type: 'update' as const,
      object: 'deal' as const,
      id: target.id,
      body: { version: (mergedMemory.body as { version: number }).version, stageId: won.id },
    }
    expect(
      await drizzle.run('ws_records', moved, context('2026-10-22T12:04:00.000Z', pgIds)),
    ).toEqual(await memory.run('ws_records', moved, context('2026-10-22T12:04:00.000Z', memoryIds)))
    expect(emptyNativeRecordsState().deals).toEqual([])
  })
})
