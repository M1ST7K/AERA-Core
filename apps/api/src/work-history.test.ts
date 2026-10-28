import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let token: string
let clock: Date
let seq = 0
const base = `/v1/workspaces/${DEMO_WORKSPACE_ID}`

beforeEach(async () => {
  clock = new Date('2026-10-22T12:00:00.000Z')
  ctx = await bootstrapDemoApi({ now: () => clock })
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  token = ((await session.json()) as AuthSessionDto).accessToken
})

async function call(method: string, path: string, body?: unknown) {
  const response = await ctx.app.request(`${base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'idempotency-key': `history-test-key-${String(++seq).padStart(6, '0')}`,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as Reply }
}

type Reply = {
  task: { id: string; origin: string }
  note: { id: string }
  activity: { origin: string; correlationId: string | null }
  items: { type: string; summary: string }[]
  error: { fields: Record<string, string> }
}

const deal = [{ entityType: 'deal', entityId: 'deal_history_1' }]

async function timeline() {
  const res = await call('GET', '/activities?entityType=deal&entityId=deal_history_1')
  return res.body.items.map(
    (item: { type: string; summary: string }) => `${item.type}:${item.summary}`,
  )
}

describe('work history on the record timeline', () => {
  it('keeps every step of a task and its notes on the record, even after deletion', async () => {
    const task = (await call('POST', '/tasks', { title: 'Позвонить', associations: deal })).body
      .task
    await call('PATCH', `/tasks/${task.id}`, { version: 1, dueAt: '2026-10-23T09:00:00Z' })
    await call('PATCH', `/tasks/${task.id}`, { version: 2, status: 'completed' })
    await call('PATCH', `/tasks/${task.id}`, { version: 3, status: 'open' })
    const note = (
      await call('POST', '/notes', { body: 'Клиент просит скидку', associations: deal })
    ).body.note
    await call('DELETE', `/notes/${note.id}`, {
      confirmation: { acknowledged: true, consequence: 'Заметка исчезнет из карточки' },
    })
    await call('DELETE', `/tasks/${task.id}`, {
      confirmation: { acknowledged: true, consequence: 'Задача исчезнет из списка' },
    })
    expect((await timeline()).sort()).toEqual(
      [
        'task:created',
        'task:updated: dueAt',
        'task:completed',
        'task:reopened',
        'note:Клиент просит скидку',
        'note:deleted',
        'task:deleted',
      ].sort(),
    )
  })

  it('never lets a request body claim an AI or workflow origin', async () => {
    const task = await call('POST', '/tasks', {
      title: 'Под видом автоматизации',
      origin: 'AI',
      associations: deal,
    })
    expect(task.body.task.origin).toBe('user')
    const logged = await call('POST', '/activities', {
      type: 'call',
      origin: 'workflow',
      correlationId: 'run_fake',
      summary: 'Звонок',
      associations: deal,
    })
    expect(logged.status).toBe(201)
    expect(logged.body.activity).toMatchObject({ origin: 'user', correlationId: null })
  })

  it('assigns tasks only to members of the workspace', async () => {
    const res = await call('POST', '/tasks', { title: 'Чужому', ownerId: 'user_nobody' })
    expect(res.status).toBe(422)
    expect(res.body.error.fields).toEqual({ ownerId: 'NOT_A_MEMBER' })
  })
})
