import { MemoryServiceDeskStore } from '@aera/db'
import { DEFAULT_SERVICE_TOPICS, type ServiceTopic } from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { HttpError, type Env } from './http'
import { registerServiceDeskRoutes } from './service-desk'

const WS = 'ws_tags'
const NOW = new Date('2026-10-22T09:00:00.000Z')

function store(role: 'owner' | 'member' = 'owner'): TenantStore {
  return {
    listMemberships: async () => [{ workspaceId: WS, role, status: 'active' }],
    forWorkspace: async () => ({
      getWorkspace: async () => ({ id: WS, name: 'A', status: 'active' }),
    }),
  } as never
}

function app(input: {
  role?: 'owner' | 'member'
  classify?: (catalog: readonly ServiceTopic[]) => Promise<ServiceTopic | null>
  desk?: MemoryServiceDeskStore
}) {
  const desk = input.desk ?? new MemoryServiceDeskStore()
  const hono = new Hono<Env>()
  hono.onError((error, c) =>
    error instanceof HttpError
      ? c.json({ code: error.code, fields: error.fields ?? null }, error.status)
      : c.json({ code: 'INTERNAL' }, 500),
  )
  registerServiceDeskRoutes(hono, {
    auth: { resolveAccess: async () => ({ userId: 'u1' }) } as never,
    store: store(input.role ?? 'owner'),
    profiles: {
      getUser: async () => ({
        id: 'u1',
        email: 'olga@aera.invalid',
        displayName: 'Ольга',
        disabled: false,
      }),
    },
    desk,
    now: () => NOW,
    ...(input.classify
      ? {
          classifyTopic: async ({ catalog }: { catalog: readonly ServiceTopic[] }) =>
            input.classify!(catalog),
        }
      : {}),
  })
  return hono
}

async function json(hono: Hono<Env>, path: string, init: RequestInit = {}) {
  const response = await hono.request(path, {
    ...init,
    headers: {
      authorization: 'Bearer t',
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...init.headers,
    },
  })
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

describe('help-desk topic catalog', () => {
  it('starts with the built-in catalog and lets a manager replace it', async () => {
    const desk = new MemoryServiceDeskStore()
    const owner = app({ desk })
    const listed = await json(owner, `/workspaces/${WS}/service/topics`)
    expect(listed.status).toBe(200)
    expect(listed.body).toMatchObject({ source: 'default' })
    expect(Array.isArray(listed.body['items']) ? listed.body['items'].length : 0).toBe(
      DEFAULT_SERVICE_TOPICS.length,
    )

    const member = app({ role: 'member', desk })
    expect(
      (
        await json(member, `/workspaces/${WS}/service/topics`, {
          method: 'PUT',
          body: JSON.stringify({ topics: [{ id: 'plan', label: 'Тариф' }] }),
        })
      ).status,
    ).toBe(403)

    const saved = await json(owner, `/workspaces/${WS}/service/topics`, {
      method: 'PUT',
      body: JSON.stringify({ topics: [{ id: 'plan', label: 'Тариф' }] }),
    })
    expect(saved.body).toMatchObject({
      source: 'workspace',
      items: [{ id: 'plan', label: 'Тариф' }],
    })

    expect(
      (
        await json(owner, `/workspaces/${WS}/service/topics`, {
          method: 'PUT',
          body: JSON.stringify({ topics: [{ id: 'Nope', label: 'X' }] }),
        })
      ).status,
    ).toBe(400)
  })
})

describe('auto-tags', () => {
  it('applies a catalog topic from the model and does not invent one', async () => {
    const tagged = await json(
      app({
        classify: async (catalog) => catalog.find((topic) => topic.id === 'billing') ?? null,
      }),
      `/workspaces/${WS}/service/tickets`,
      {
        method: 'POST',
        body: JSON.stringify({
          subject: 'Не проходит оплата, пишет ivan@firma.ru',
          description: 'Телефон +7 916 000-00-00',
        }),
      },
    )
    expect(tagged.status).toBe(201)
    expect(tagged.body['ticket']).toMatchObject({
      tags: ['Оплата'],
      tagsOrigin: 'ai',
      topicId: 'billing',
    })

    const skipped = await json(
      app({ classify: async () => ({ id: 'скидка', label: 'Скидка' }) }),
      `/workspaces/${WS}/service/tickets`,
      { method: 'POST', body: JSON.stringify({ subject: 'Хотим скидку' }) },
    )
    expect(skipped.body['ticket']).toMatchObject({ tags: [], tagsOrigin: null, topicId: null })
  })

  it('keeps a manual tag and does not call the model', async () => {
    let called = 0
    const created = await json(
      app({
        classify: async () => {
          called += 1
          return null
        },
      }),
      `/workspaces/${WS}/service/tickets`,
      {
        method: 'POST',
        body: JSON.stringify({ subject: 'Вопрос по тарифу', tags: ['Тариф'] }),
      },
    )
    expect(called).toBe(0)
    expect(created.body['ticket']).toMatchObject({
      tags: ['Тариф'],
      tagsOrigin: 'user',
      topicId: 'plan',
    })
  })
})
