import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

let token: string
let app: Awaited<ReturnType<typeof bootstrapDemoApi>>['app']
let authStore: Awaited<ReturnType<typeof bootstrapDemoApi>>['auth']

const key = 'idempotency-key-0001'
const headers = () => ({
  authorization: `Bearer ${token}`,
  'content-type': 'application/json',
  'idempotency-key': key,
})

beforeEach(async () => {
  const ctx = await bootstrapDemoApi()
  app = ctx.app
  authStore = ctx.auth
  const session = await app.request('/v1/auth/demo-session', { method: 'POST' })
  token = ((await session.json()) as AuthSessionDto).accessToken
})

describe('work API', () => {
  it('stores a task, audits it, and replays the same idempotency key', async () => {
    const created = await app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/tasks`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        title: 'Позвонить',
        type: 'call',
        dueAt: '2026-10-23T09:00:00.000Z',
        reminderMinutes: 15,
      }),
    })
    expect(created.status).toBe(201)
    const body = (await created.json()) as {
      task: { id: string; title: string }
      audit: { action: string }
    }
    expect(body.task.title).toBe('Позвонить')
    expect(body.audit.action).toBe('work_task_created')
    const replay = await app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/tasks`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        title: 'Позвонить',
        type: 'call',
        dueAt: '2026-10-23T09:00:00.000Z',
        reminderMinutes: 15,
      }),
    })
    expect(replay.status).toBe(201)
    expect(((await replay.json()) as { task: { id: string } }).task.id).toBe(body.task.id)
    const list = await app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/tasks`, {
      headers: headers(),
    })
    expect(list.status).toBe(200)
    expect(((await list.json()) as { total: number }).total).toBe(1)
  })

  it('gives a task without an owner to its author, and keeps an explicit null unassigned', async () => {
    const create = (body: Record<string, unknown>, idem: string) =>
      app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/tasks`, {
        method: 'POST',
        headers: { ...headers(), 'idempotency-key': idem },
        body: JSON.stringify(body),
      })
    const mine = (await (await create({ title: 'Перезвонить' }, 'owner-default-0001')).json()) as {
      task: { ownerId: string | null }
    }
    expect(mine.task.ownerId).toEqual(expect.any(String))
    const open = (await (
      await create({ title: 'Кто-нибудь', ownerId: null }, 'owner-default-0002')
    ).json()) as { task: { ownerId: string | null } }
    expect(open.task.ownerId).toBeNull()
  })

  it('rejects legacy xls with a stored machine-readable error', async () => {
    const bytes = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0, 0])
    const response = await app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/imports`, {
      method: 'POST',
      headers: { ...headers(), 'idempotency-key': 'idempotency-key-xls1' },
      body: JSON.stringify({
        entityType: 'contact',
        mode: 'entity',
        format: 'xls',
        fileName: 'people.xls',
        mapping: { email: 'email' },
        contentBase64: bytes.toString('base64'),
      }),
    })
    expect(response.status).toBe(201)
    const body = (await response.json()) as {
      job: { status: string; issues: Array<{ code: string }>; acceptedRows: number }
    }
    expect(body.job.status).toBe('failed')
    expect(body.job.acceptedRows).toBe(0)
    expect(body.job.issues[0]?.code).toBe('XLS_UNSUPPORTED')
  })

  it('imports a catalog row and refuses bulk delete without confirmation', async () => {
    const csv = Buffer.from('sku,name\nSKU-1,Desk\n', 'utf8').toString('base64')
    const imported = await app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/imports`, {
      method: 'POST',
      headers: { ...headers(), 'idempotency-key': 'idempotency-key-cat1' },
      body: JSON.stringify({
        entityType: 'catalog',
        mode: 'entity',
        format: 'csv',
        fileName: 'catalog.csv',
        mapping: { sku: 'sku', name: 'name' },
        contentBase64: csv,
      }),
    })
    expect(imported.status).toBe(201)
    expect(
      ((await imported.json()) as { job: { status: string; acceptedRows: number } }).job,
    ).toMatchObject({
      status: 'succeeded',
      acceptedRows: 1,
    })
    const denied = await app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/bulk`, {
      method: 'POST',
      headers: { ...headers(), 'idempotency-key': 'idempotency-key-bulk' },
      body: JSON.stringify({
        entityType: 'catalog',
        action: 'set_tags',
        scope: { mode: 'filter', filter: {} },
        payload: { tags: ['shelf'] },
      }),
    })
    expect(denied.status).toBe(400)
    expect(((await denied.json()) as { error: { code: string } }).error.code).toBe(
      'CONFIRMATION_REQUIRED',
    )
  })

  it('denies a member the bulk permission and hides another workspace', async () => {
    const at = new Date().toISOString()
    await authStore.store.ensureUser({
      id: 'usr_member_work',
      email: 'member-work@example.com',
      displayName: 'Member',
      createdAt: at,
      emailVerifiedAt: at,
    })
    const added = await app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/members`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ email: 'member-work@example.com', role: 'member' }),
    })
    expect(added.status).toBe(201)
    const session = await authStore.issueSession('usr_member_work', 'test')
    const bulk = await app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/bulk`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${session.accessToken}`,
        'content-type': 'application/json',
        'idempotency-key': 'idempotency-key-memb',
      },
      body: JSON.stringify({
        entityType: 'task',
        action: 'complete',
        scope: { mode: 'ids', ids: ['missing_task'] },
        payload: {},
        confirmation: { acknowledged: true, consequence: 'Complete one task' },
      }),
    })
    expect(bulk.status).toBe(403)
    const error = (await bulk.json()) as { error: { fields: { requiredPermission: string } } }
    expect(error.error.fields.requiredPermission).toBe('bulk.apply')
    const other = await app.request('/v1/workspaces/ws_other/tasks', {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(other.status).toBe(404)
  })

  it('projects an imported contact into the native CRM and finds its tasks by that id', async () => {
    const csv = Buffer.from('email,name\nada@example.com,Ada\n', 'utf8').toString('base64')
    const imported = await app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/imports`, {
      method: 'POST',
      headers: { ...headers(), 'idempotency-key': 'idempotency-key-crm1' },
      body: JSON.stringify({
        entityType: 'contact',
        mode: 'entity',
        format: 'csv',
        fileName: 'people.csv',
        mapping: { email: 'email', name: 'name' },
        contentBase64: csv,
      }),
    })
    expect(imported.status).toBe(201)
    const job = (await imported.json()) as { nativeProjected: number }
    expect(job.nativeProjected).toBe(1)
    const listed = await app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/records/contacts`, {
      headers: headers(),
    })
    expect(listed.status).toBe(200)
    const contacts = (await listed.json()) as { items: Array<{ id: string; displayName: string }> }
    expect(contacts.items).toEqual([expect.objectContaining({ displayName: 'Ada' })])
    const contactId = contacts.items[0]?.id
    expect(contactId).toBeTruthy()
    const search = await app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/search?q=Ada&types=contact`,
      { headers: headers() },
    )
    expect(search.status).toBe(200)
    const hits = (await search.json()) as { groups: Array<{ items: Array<{ href: string }> }> }
    expect(hits.groups[0]?.items[0]?.href).toBe(`/records/people/${contactId}`)
    const task = await app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/tasks`, {
      method: 'POST',
      headers: { ...headers(), 'idempotency-key': 'idempotency-key-crm2' },
      body: JSON.stringify({
        title: 'Написать Ada',
        type: 'todo',
        associations: [{ entityType: 'contact', entityId: contactId }],
      }),
    })
    expect(task.status).toBe(201)
    const tasks = await app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/tasks?entityType=contact&entityId=${contactId}`,
      { headers: headers() },
    )
    expect(tasks.status).toBe(200)
    expect(((await tasks.json()) as { total: number }).total).toBe(1)
  })
})
