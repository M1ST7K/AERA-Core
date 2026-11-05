import type { AuthSessionDto, SyncedRecordsDto } from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let token: string

beforeEach(async () => {
  ctx = await bootstrapDemoApi()
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  token = ((await session.json()) as AuthSessionDto).accessToken
})

const get = (query: string, access: string | null = token) =>
  ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/records/synced${query}`, {
    headers: access ? { authorization: `Bearer ${access}` } : {},
  })

describe('synced records', () => {
  it('lists source deals read-only, newest first, with expected value kept apart from paid', async () => {
    const response = await get('?object=deal&limit=5')
    expect(response.status).toBe(200)
    const body = (await response.json()) as SyncedRecordsDto
    expect(body.object).toBe('deal')
    expect(body.total).toBeGreaterThan(0)
    expect(body.items.length).toBeLessThanOrEqual(5)
    const times = body.items.map((item) => item.updatedAt)
    expect([...times].sort().reverse()).toEqual(times)
    for (const item of body.items) {
      expect(item.object).toBe('deal')
      expect(item.connection.name).toBeTruthy()
      expect(Object.keys(item)).not.toContain('amount')
      expect(item).toHaveProperty('counterparty')
    }
    // Deals that the source links to a client carry that client's own name and number.
    const all = (await (await get('?object=deal&limit=100')).json()) as SyncedRecordsDto
    const linked = all.items.find((item) => item.counterparty)
    expect(linked?.counterparty?.sourceRecordId).toBeTruthy()
    if (body.total > 5) {
      expect(body.page.nextCursor).toBe('5')
      const next = (await (await get(`?object=deal&limit=5&cursor=5`)).json()) as SyncedRecordsDto
      expect(next.items[0]?.id).not.toBe(body.items[0]?.id)
    }
  })

  it('separates contacts and rejects bad queries and anonymous calls', async () => {
    const contacts = (await (await get('?object=contact')).json()) as SyncedRecordsDto
    expect(contacts.items.every((item) => item.object === 'contact')).toBe(true)
    expect((await get('?object=payment')).status).toBe(400)
    expect((await get('?limit=500')).status).toBe(400)
    expect((await get('?cursor=abc')).status).toBe(400)
    expect((await get('', null)).status).toBe(401)
  })
})
