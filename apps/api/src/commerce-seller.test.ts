import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let owner: string

async function call(method: string, body?: unknown) {
  const response = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/commerce/seller`, {
    method,
    headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { status: response.status, body: (await response.json()) as Json }
}

beforeEach(async () => {
  ctx = await bootstrapDemoApi({ now: () => new Date('2026-11-11T12:00:00.000Z') })
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  owner = ((await session.json()) as AuthSessionDto).accessToken
})

describe('seller requisites', () => {
  it('starts empty, validates shape and stores what is printed on documents', async () => {
    expect((await call('GET')).body).toEqual({ seller: null })
    const bad = await call('PUT', { legalName: '', taxId: '123', bik: '04452597' })
    expect(bad.status).toBe(400)
    expect(JSON.stringify(bad.body)).toContain('legalName')
    const saved = await call('PUT', {
      legalName: 'ИП Иванов Иван Иванович',
      taxId: '7707 0838 93',
      bik: '044525974',
      account: '40802810000000000001',
      bankName: 'АО «ТБанк»',
      vatNote: 'Без НДС',
    })
    expect(saved.status).toBe(200)
    expect(saved.body.seller).toMatchObject({ taxId: '7707083893', kpp: null, vatNote: 'Без НДС' })
    expect((await call('GET')).body.seller.legalName).toBe('ИП Иванов Иван Иванович')
  })
})
