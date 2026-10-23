import type { AuthSessionDto } from '@aera/contracts'
import { MemoryCrmWorkStore } from '@aera/db'
import type { CrmRecordRef, CrmWorkAuditEvent } from '@aera/domain'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import { registerCrmWorkRoutes, type CrmHistoryEvent } from './crm-tasks'

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let ownerToken: string
let clock: Date
let audit: CrmHistoryEvent[]
const records: (CrmRecordRef & { workspaceId: string })[] = [
  { workspaceId: DEMO_WORKSPACE_ID, objectType: 'deal', objectId: 'dl_1' },
  { workspaceId: DEMO_WORKSPACE_ID, objectType: 'contact', objectId: 'ct_1' },
  { workspaceId: 'ws_other', objectType: 'deal', objectId: 'dl_foreign' },
]
const deal = { objectType: 'deal', objectId: 'dl_1' } as const
const contact = { objectType: 'contact', objectId: 'ct_1' } as const
const base = `/v1/workspaces/${DEMO_WORKSPACE_ID}/crm`

const headers = (token: string, extra: Record<string, string> = {}) => ({
  authorization: `Bearer ${token}`,
  'content-type': 'application/json',
  ...extra,
})

beforeEach(async () => {
  clock = new Date('2026-10-22T09:00:00.000Z') // 12:00 in Moscow
  audit = []
  ctx = await bootstrapDemoApi({ now: () => clock })
  const claims = new Map<string, string>()
  registerCrmWorkRoutes(ctx.app, {
    auth: ctx.auth,
    store: ctx.runtime.store,
    work: new MemoryCrmWorkStore(async (events: readonly CrmWorkAuditEvent[]) => {
      audit.push(...events)
    }),
    records: {
      resolve: async (workspaceId, refs) =>
        records
          .filter(
            (item) =>
              item.workspaceId === workspaceId &&
              refs.some(
                (ref) => ref.objectType === item.objectType && ref.objectId === item.objectId,
              ),
          )
          .map((item) => ({ ...item, title: item.objectId, ownerId: null })),
    },
    history: async (_workspaceId, query) => {
      const items = audit
        .filter((item) =>
          query.refs.some(
            (ref) => ref.objectType === item.objectType && ref.objectId === item.objectId,
          ),
        )
        .sort((a, b) => (a.at === b.at ? (a.id < b.id ? 1 : -1) : a.at < b.at ? 1 : -1))
      const offset = query.cursor ? Number(query.cursor.slice(1)) : 0
      const page = items.slice(offset, offset + query.limit)
      const next = offset + query.limit < items.length ? `o${offset + query.limit}` : null
      return { items: page, nextCursor: next }
    },
    idempotency: {
      claim: async (workspaceId, scope, key, objectId) => {
        const id = `${workspaceId}:${scope}:${key}`
        if (!claims.has(id)) claims.set(id, objectId)
        return claims.get(id)!
      },
    },
    now: () => clock,
  })
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  ownerToken = ((await session.json()) as AuthSessionDto).accessToken
})

async function member(userId: string, role: 'admin' | 'member' = 'member') {
  const at = clock.toISOString()
  await ctx.auth.store.ensureUser({
    id: userId,
    email: `${userId}@example.com`,
    displayName: userId,
    createdAt: at,
    emailVerifiedAt: at,
  })
  await ctx.runtime.store.addMembership({ workspaceId: DEMO_WORKSPACE_ID, userId, role })
  return (await ctx.auth.issueSession(userId, 'test')).accessToken
}

async function call(token: string, method: string, path: string, body?: unknown, extra = {}) {
  const response = await ctx.app.request(`${base}${path}`, {
    method,
    headers: headers(token, extra),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, body: text ? (JSON.parse(text) as Record<string, any>) : {} }
}

type Task = { id: string; version: number; status: string; dueBucket: string | null }

async function createTask(token: string, body: Record<string, unknown>): Promise<Task> {
  const res = await call(token, 'POST', '/tasks', body)
  expect(res.status).toBe(201)
  return res.body.task as Task
}

describe('CRM tasks', () => {
  it('creates a task for the actor by default and records its history', async () => {
    const task = await createTask(ownerToken, {
      title: '  Позвонить клиенту  ',
      type: 'call',
      dueAt: '2026-10-22T15:00:00+03:00',
      related: [deal, deal],
    })
    expect(task).toMatchObject({
      title: 'Позвонить клиенту',
      type: 'call',
      status: 'open',
      priority: 'normal',
      dueAt: '2026-10-22T12:00:00.000Z',
      related: [deal],
      version: 1,
      dueBucket: 'today',
    })
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({
      action: 'created',
      objectType: 'task',
      objectId: task.id,
      origin: 'user',
      before: null,
    })
  })

  it('rejects empty titles, reminders after the due time, ghost records and outsiders as owners', async () => {
    expect((await call(ownerToken, 'POST', '/tasks', { title: '  ' })).body.error.fields).toEqual({
      title: 'REQUIRED',
    })
    const remind = await call(ownerToken, 'POST', '/tasks', {
      title: 'x',
      dueAt: '2026-10-23T10:00:00Z',
      remindAt: '2026-10-23T11:00:00Z',
    })
    expect(remind.body.error.fields).toEqual({ remindAt: 'AFTER_DUE' })
    const ghost = await call(ownerToken, 'POST', '/tasks', {
      title: 'x',
      related: [{ objectType: 'deal', objectId: 'dl_foreign' }],
    })
    expect(ghost.status).toBe(422)
    expect(ghost.body.error.code).toBe('CRM_RECORD_NOT_FOUND')
    const owner = await call(ownerToken, 'POST', '/tasks', { title: 'x', ownerId: 'user_nobody' })
    expect(owner.body.error.fields).toEqual({ ownerId: 'NOT_A_MEMBER' })
    expect(audit).toHaveLength(0)
  })

  it('replays a create with the same Idempotency-Key instead of making a second task', async () => {
    const key = { 'idempotency-key': 'retry-key-0001' }
    const first = await call(ownerToken, 'POST', '/tasks', { title: 'Один раз' }, key)
    const second = await call(ownerToken, 'POST', '/tasks', { title: 'Один раз' }, key)
    expect(first.status).toBe(201)
    expect(second.status).toBe(200)
    expect(second.body.task.id).toBe(first.body.task.id)
    const list = await call(ownerToken, 'GET', '/tasks')
    expect(list.body.items).toHaveLength(1)
  })

  it('builds the work queue in the workspace calendar', async () => {
    await createTask(ownerToken, { title: 'overdue', dueAt: '2026-10-22T08:00:00Z' })
    await createTask(ownerToken, { title: 'today', dueAt: '2026-10-22T20:00:00Z' })
    await createTask(ownerToken, { title: 'tomorrow', dueAt: '2026-10-22T21:30:00Z' })
    await createTask(ownerToken, { title: 'later', dueAt: '2026-11-15T09:00:00Z' })
    await createTask(ownerToken, { title: 'none' })
    const titles = async (query: string) =>
      (await call(ownerToken, 'GET', `/tasks?${query}`)).body.items.map(
        (item: { title: string }) => item.title,
      )
    expect(await titles('due=overdue')).toEqual(['overdue'])
    expect(await titles('due=today')).toEqual(['today'])
    expect(await titles('due=week')).toEqual(['tomorrow'])
    expect(await titles('due=later')).toEqual(['later'])
    expect(await titles('due=none')).toEqual(['none'])
    expect(await titles('')).toEqual(['overdue', 'today', 'tomorrow', 'later', 'none'])
    const summary = await call(ownerToken, 'GET', '/tasks/summary')
    expect(summary.body).toMatchObject({ open: 5, overdue: 1, today: 1, week: 1, later: 1, none: 1 })
  })

  it('pages with a cursor and refuses a forged one', async () => {
    for (const title of ['a', 'b', 'c']) await createTask(ownerToken, { title })
    const first = await call(ownerToken, 'GET', '/tasks?sort=-createdAt&limit=2')
    expect(first.body.items).toHaveLength(2)
    const second = await call(
      ownerToken,
      'GET',
      `/tasks?sort=-createdAt&limit=2&cursor=${first.body.nextCursor}`,
    )
    expect(second.body.items).toHaveLength(1)
    expect(second.body.nextCursor).toBeNull()
    expect((await call(ownerToken, 'GET', '/tasks?cursor=nonsense')).status).toBe(422)
    expect((await call(ownerToken, 'GET', '/tasks?limit=1000')).status).toBe(422)
  })

  it('completes and reopens with optimistic versions', async () => {
    const task = await createTask(ownerToken, { title: 'КП', related: [deal] })
    const done = await call(ownerToken, 'PATCH', `/tasks/${task.id}`, {
      expectedVersion: 1,
      status: 'done',
    })
    expect(done.body.task).toMatchObject({
      status: 'done',
      completedAt: clock.toISOString(),
      version: 2,
    })
    const stale = await call(ownerToken, 'PATCH', `/tasks/${task.id}`, {
      expectedVersion: 1,
      title: 'Старое',
    })
    expect(stale.status).toBe(409)
    expect(stale.body.error).toMatchObject({ code: 'VERSION_CONFLICT', fields: { currentVersion: '2' } })
    const reopened = await call(ownerToken, 'PATCH', `/tasks/${task.id}`, {
      expectedVersion: 2,
      status: 'open',
    })
    expect(reopened.body.task).toMatchObject({ status: 'open', completedAt: null, version: 3 })
    expect(audit.map((item) => item.action)).toEqual(['created', 'completed', 'reopened'])
    expect(audit[1]).toMatchObject({ before: { status: 'open' }, after: { status: 'done' } })
  })

  it('lets members work but keeps deleting other people’s tasks to admins', async () => {
    const memberToken = await member('user_member')
    const ownersTask = await createTask(ownerToken, { title: 'Чужая' })
    const own = await createTask(memberToken, { title: 'Своя' })
    const denied = await call(memberToken, 'DELETE', `/tasks/${ownersTask.id}?expectedVersion=1`)
    expect(denied.status).toBe(403)
    expect(denied.body.error).toMatchObject({
      code: 'PERMISSION_DENIED',
      fields: { required: 'crm.delete' },
    })
    expect((await call(memberToken, 'DELETE', `/tasks/${own.id}?expectedVersion=1`)).status).toBe(
      204,
    )
    const bin = await call(memberToken, 'GET', '/tasks?deleted=only')
    expect(bin.body.items.map((item: Task) => item.id)).toEqual([own.id])
    const restored = await call(memberToken, 'POST', `/tasks/${own.id}/restore`, {
      expectedVersion: 2,
    })
    expect(restored.body.task).toMatchObject({ deletedAt: null, version: 3 })
    const adminToken = await member('user_admin', 'admin')
    expect(
      (await call(adminToken, 'DELETE', `/tasks/${ownersTask.id}?expectedVersion=1`)).status,
    ).toBe(204)
  })

  it('hides the workspace from outsiders', async () => {
    await createTask(ownerToken, { title: 'secret' })
    const outsider = (await ctx.auth.issueSession('user_outsider', 'test')).accessToken
    expect((await call(outsider, 'GET', '/tasks')).status).toBe(404)
    const res = await ctx.app.request('/v1/workspaces/ws_other/crm/tasks', {
      headers: headers(ownerToken),
    })
    expect(res.status).toBe(404)
  })
})

describe('CRM notes, logged calls and the timeline', () => {
  it('keeps notes per record, pinned first, editable by their author', async () => {
    const memberToken = await member('user_member')
    const first = await call(ownerToken, 'POST', '/notes', { body: 'Первая', related: [deal] })
    const pinned = await call(ownerToken, 'POST', '/notes', {
      body: 'Важно',
      related: [deal],
      pinned: true,
    })
    expect(first.status).toBe(201)
    expect((await call(ownerToken, 'POST', '/notes', { body: 'x' })).status).toBe(422)
    const list = await call(memberToken, 'GET', '/notes?objectType=deal&objectId=dl_1')
    expect(list.body.items.map((item: { body: string }) => item.body)).toEqual(['Важно', 'Первая'])
    const foreign = await call(memberToken, 'PATCH', `/notes/${pinned.body.note.id}`, {
      expectedVersion: 1,
      body: 'Чужая правка',
    })
    expect(foreign.status).toBe(403)
    const edited = await call(ownerToken, 'PATCH', `/notes/${pinned.body.note.id}`, {
      expectedVersion: 1,
      body: 'Важно!',
    })
    expect(edited.body.note).toMatchObject({ body: 'Важно!', version: 2 })
  })

  it('logs a call but not one from the future', async () => {
    const future = await call(ownerToken, 'POST', '/engagements', {
      kind: 'call',
      related: [contact],
      occurredAt: '2026-10-30T10:00:00Z',
    })
    expect(future.body.error.fields).toEqual({ occurredAt: 'IN_FUTURE' })
    const logged = await call(ownerToken, 'POST', '/engagements', {
      kind: 'call',
      related: [contact, deal],
      occurredAt: '2026-10-22T08:30:00Z',
      direction: 'outbound',
      outcome: 'Перезвонить',
      durationSec: 120,
    })
    expect(logged.status).toBe(201)
    expect(logged.body.engagement).toMatchObject({ kind: 'call', durationSec: 120 })
  })

  it('shows a record’s history with its tasks, notes and calls, newest first', async () => {
    audit.push({
      id: 'cae_record',
      at: '2026-10-20T10:00:00.000Z',
      actorId: 'user_demo',
      origin: 'user',
      correlationId: null,
      action: 'created',
      objectType: 'deal',
      objectId: 'dl_1',
      before: null,
      after: { name: 'Сделка' },
    })
    await createTask(ownerToken, { title: 'Позвонить', related: [deal] })
    clock = new Date('2026-10-22T09:05:00.000Z')
    await call(ownerToken, 'POST', '/notes', { body: 'Заметка', related: [deal] })
    await createTask(ownerToken, { title: 'Другое', related: [contact] })
    const timeline = await call(ownerToken, 'GET', '/timeline?objectType=deal&objectId=dl_1')
    expect(
      timeline.body.items.map((item: CrmHistoryEvent) => `${item.objectType}:${item.action}`),
    ).toEqual(['note:created', 'task:created', 'deal:created'])
    expect(
      (await call(ownerToken, 'GET', '/timeline?objectType=deal&objectId=dl_foreign')).status,
    ).toBe(422)
  })
})
