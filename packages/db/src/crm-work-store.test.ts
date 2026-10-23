import type { CrmTask, CrmWorkAuditEvent, CrmWorkStore } from '@aera/domain'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DrizzleCrmWorkStore, MemoryCrmWorkStore } from './crm-work-store'
import { createPgliteDb, workspaces } from './index'

const deal = { objectType: 'deal' as const, objectId: 'dl_1' }
const contact = { objectType: 'contact' as const, objectId: 'ct_1' }

function task(id: string, overrides: Partial<CrmTask> = {}): CrmTask {
  return {
    id,
    workspaceId: 'ws_a',
    title: `Task ${id}`,
    description: null,
    type: 'call',
    status: 'open',
    priority: 'normal',
    dueAt: null,
    remindAt: null,
    ownerId: 'u_1',
    related: [deal],
    createdBy: 'u_1',
    createdAt: '2026-10-01T10:00:00.000Z',
    updatedAt: '2026-10-01T10:00:00.000Z',
    completedAt: null,
    version: 1,
    deletedAt: null,
    ...overrides,
  }
}

function event(objectId: string, action: CrmWorkAuditEvent['action']): CrmWorkAuditEvent {
  return {
    id: `cae_${objectId}_${action}`,
    workspaceId: 'ws_a',
    at: '2026-10-01T10:00:00.000Z',
    actorId: 'u_1',
    origin: 'user',
    correlationId: null,
    action,
    objectType: 'task',
    objectId,
    before: null,
    after: { title: 'x' },
  }
}

type Harness = { store: CrmWorkStore; events: CrmWorkAuditEvent[] }

const harnesses: [string, () => Promise<Harness & { close: () => Promise<void> }>][] = [
  [
    'memory',
    async () => {
      const events: CrmWorkAuditEvent[] = []
      const store = new MemoryCrmWorkStore(async (items) => {
        events.push(...items)
      })
      return { store, events, close: async () => {} }
    },
  ],
  [
    'postgres',
    async () => {
      const { db, close } = await createPgliteDb()
      await db.insert(workspaces).values(
        ['ws_a', 'ws_b'].map((id) => ({
          id,
          name: id,
          baseCurrency: 'RUB',
          timezone: 'Europe/Moscow',
          locale: 'ru-RU',
        })),
      )
      const events: CrmWorkAuditEvent[] = []
      const store = new DrizzleCrmWorkStore(db, async (_tx, items) => {
        events.push(...items)
      })
      return { store, events, close }
    },
  ],
]

describe.each(harnesses)('CRM work store parity (%s)', (_name, make) => {
  let h: Harness & { close: () => Promise<void> }

  beforeAll(async () => {
    h = await make()
    const { store } = h
    await store.insertTask(task('tsk_a', { dueAt: '2026-10-03T09:00:00.000Z' }), [
      event('tsk_a', 'created'),
    ])
    await store.insertTask(task('tsk_b', { dueAt: '2026-10-02T09:00:00.000Z' }), [])
    await store.insertTask(task('tsk_c', { related: [contact], title: 'Отправить КП 50%' }), [])
    await store.insertTask(
      task('tsk_d', { dueAt: '2026-10-02T09:00:00.000Z', ownerId: 'u_2', status: 'done' }),
      [],
    )
    await store.insertTask(task('tsk_e', { deletedAt: '2026-10-02T00:00:00.000Z' }), [])
    await store.insertTask(task('tsk_x', { workspaceId: 'ws_b' }), [])
  })

  afterAll(async () => {
    await h.close()
  })

  it('writes history with the change', () => {
    expect(h.events.map((item) => item.id)).toContain('cae_tsk_a_created')
  })

  it('never returns another workspace’s task', async () => {
    expect(await h.store.getTask('ws_a', 'tsk_x')).toBeUndefined()
    const all = await h.store.listTasks('ws_a', { sort: 'created', cursor: null, limit: 50 })
    expect(all.items.map((item) => item.id)).not.toContain('tsk_x')
  })

  it('sorts by due date with undated tasks last and pages by cursor', async () => {
    const first = await h.store.listTasks('ws_a', { sort: 'due', cursor: null, limit: 2 })
    expect(first.items.map((item) => item.id)).toEqual(['tsk_b', 'tsk_d'])
    const second = await h.store.listTasks('ws_a', {
      sort: 'due',
      cursor: first.nextCursor,
      limit: 2,
    })
    expect(second.items.map((item) => item.id)).toEqual(['tsk_a', 'tsk_c'])
    expect(second.nextCursor).toBeNull()
  })

  it('filters by status, owner, record, text, due window and bin', async () => {
    const ids = async (query: Partial<Parameters<CrmWorkStore['listTasks']>[1]>) =>
      (
        await h.store.listTasks('ws_a', { sort: 'due', cursor: null, limit: 50, ...query })
      ).items.map((item) => item.id)
    expect(await ids({ status: 'open' })).toEqual(['tsk_b', 'tsk_a', 'tsk_c'])
    expect(await ids({ ownerId: 'u_2' })).toEqual(['tsk_d'])
    expect(await ids({ related: contact })).toEqual(['tsk_c'])
    expect(await ids({ text: '50%' })).toEqual(['tsk_c'])
    expect(await ids({ text: 'sk__' })).toEqual([])
    expect(await ids({ status: 'open', dueBefore: '2026-10-03T00:00:00.000Z' })).toEqual(['tsk_b'])
    expect(await ids({ dueFrom: '2026-10-03T00:00:00.000Z' })).toEqual(['tsk_a'])
    expect(await ids({ withoutDue: true })).toEqual(['tsk_c'])
    expect(await ids({ deleted: 'only' })).toEqual(['tsk_e'])
  })

  it('updates only from the expected version', async () => {
    const current = (await h.store.getTask('ws_a', 'tsk_a'))!
    const next = { ...current, title: 'Позвонить', version: current.version + 1 }
    const ok = await h.store.updateTask(next, current.version, [event('tsk_a', 'updated')])
    expect(ok).toMatchObject({ kind: 'ok', value: { title: 'Позвонить', version: 2 } })
    const stale = await h.store.updateTask({ ...next, title: 'Старое' }, 1, [
      event('tsk_a', 'completed'),
    ])
    expect(stale).toMatchObject({ kind: 'conflict', current: { title: 'Позвонить' } })
    expect(h.events.map((item) => item.id)).not.toContain('cae_tsk_a_completed')
    expect(await h.store.updateTask({ ...next, id: 'tsk_none' }, 1, [])).toEqual({
      kind: 'missing',
    })
  })

  it('keeps notes per record, pinned first', async () => {
    const note = {
      workspaceId: 'ws_a',
      related: [deal],
      authorId: 'u_1',
      updatedAt: '2026-10-01T10:00:00.000Z',
      version: 1,
      deletedAt: null,
    }
    await h.store.insertNote(
      { ...note, id: 'nte_1', body: 'old', pinned: true, createdAt: '2026-10-01T10:00:00.000Z' },
      [],
    )
    await h.store.insertNote(
      { ...note, id: 'nte_2', body: 'new', pinned: false, createdAt: '2026-10-02T10:00:00.000Z' },
      [],
    )
    expect((await h.store.listNotes('ws_a', deal, 10)).map((item) => item.id)).toEqual([
      'nte_1',
      'nte_2',
    ])
    expect(await h.store.listNotes('ws_a', contact, 10)).toEqual([])
    expect(await h.store.listNotes('ws_b', deal, 10)).toEqual([])
  })

  it('finds every piece of work linked to a record, deleted ones included', async () => {
    await h.store.insertEngagement(
      {
        id: 'eng_1',
        workspaceId: 'ws_a',
        kind: 'call',
        related: [deal, contact],
        occurredAt: '2026-10-01T12:00:00.000Z',
        direction: 'outbound',
        outcome: 'Договорились о встрече',
        durationSec: 300,
        subject: null,
        body: null,
        authorId: 'u_1',
        createdAt: '2026-10-01T12:00:00.000Z',
        updatedAt: '2026-10-01T12:00:00.000Z',
        version: 1,
        deletedAt: null,
      },
      [],
    )
    const linked = await h.store.listLinkedWork('ws_a', contact)
    expect(linked).toEqual(
      expect.arrayContaining([
        { objectType: 'task', objectId: 'tsk_c' },
        { objectType: 'engagement', objectId: 'eng_1' },
      ]),
    )
    expect(linked).toHaveLength(2)
    const dealWork = await h.store.listLinkedWork('ws_a', deal)
    expect(dealWork).toContainEqual({ objectType: 'task', objectId: 'tsk_e' })
  })
})
