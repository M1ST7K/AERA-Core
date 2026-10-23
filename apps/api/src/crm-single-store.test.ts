import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let token: string

beforeEach(async () => {
  ctx = await bootstrapDemoApi()
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  token = ((await session.json()) as AuthSessionDto).accessToken
})

const headers = () => ({
  authorization: `Bearer ${token}`,
  'content-type': 'application/json',
  'idempotency-key': `idem_${Math.random().toString(36).slice(2, 12)}`,
})

describe('one CRM store', () => {
  it('shows a cabinet contact in crm_* and keeps the import path on that store', async () => {
    const created = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/records/contacts`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ displayName: 'Ада Ловлейс', email: 'ada@example.com' }),
    })
    expect(created.status).toBe(201)
    const body = (await created.json()) as { id: string; displayName: string }
    const listed = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/crm/contacts`, {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(listed.status).toBe(200)
    const page = (await listed.json()) as {
      items: Array<{ id: string; email: string | null; displayName: string }>
    }
    expect(page.items).toEqual([
      expect.objectContaining({
        id: body.id,
        email: 'ada@example.com',
        displayName: 'Ада Ловлейс',
      }),
    ])
    expect(DEMO_USER_ID.length).toBeGreaterThan(0)
  })
})
