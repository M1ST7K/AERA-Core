import type { ApiErrorDto, AuthSessionDto, RevenueSourcesDto } from '@aera/contracts'
import { defineCapabilities, type CanonicalRecord } from '@aera/domain'
import { DEMO_CONNECTIONS, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeAll, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let owner: string
let admin: string
let member: string

const base = `/v1/workspaces/${DEMO_WORKSPACE_ID}/revenue-sources`
// The demo workspace already has sources; two of them are re-purposed as an accounting source and
// a bank, and every payment below sits in one narrow window so demo records never interfere.
const ERP = DEMO_CONNECTIONS.commerce
const BANK = DEMO_CONNECTIONS.booking
const CRM = DEMO_CONNECTIONS.crm
const T0 = Date.now() - 5 * 86_400_000
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString()
const WINDOW = `from=${encodeURIComponent(at(-1))}&to=${encodeURIComponent(at(30))}`

const record = (
  id: string,
  connectionId: string,
  amountMinor: number,
  occurredAt: string,
  patch: Partial<CanonicalRecord> = {},
): CanonicalRecord => ({
  id,
  workspaceId: DEMO_WORKSPACE_ID,
  connectionId,
  canonicalType: 'payment',
  source: { providerEntityType: 'payment', providerEntityId: id },
  mappingVersion: 1,
  attributes: {
    confirmed: true,
    direction: 'incoming',
    amount: { amountMinor, currency: 'RUB' },
  },
  relations: {},
  identifiers: [],
  crossReferences: [],
  presentFields: [],
  occurredAt,
  updatedAt: occurredAt,
  deleted: false,
  provenance: { provider: 'generic', connectorVersion: '1' },
  ...patch,
})

function call(token: string | null, method = 'GET', body?: unknown, url = base) {
  return ctx.app.request(url, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

beforeAll(async () => {
  ctx = await bootstrapDemoApi()
  const res = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  owner = ((await res.json()) as AuthSessionDto).accessToken
  for (const [userId, role] of [
    ['user_rs_admin', 'admin'],
    ['user_rs_member', 'member'],
  ] as const) {
    await ctx.runtime.store.addMembership({ workspaceId: DEMO_WORKSPACE_ID, userId, role })
  }
  admin = (await ctx.auth.issueSession('user_rs_admin', 'test')).accessToken
  member = (await ctx.auth.issueSession('user_rs_member', 'test')).accessToken

  const repo = await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
  for (const [id, category] of [
    [ERP, 'erp'],
    [BANK, 'payments'],
  ] as const) {
    const existing = (await repo.getConnection(id))!
    await repo.saveConnection({
      ...existing,
      category,
      capabilities: defineCapabilities({ payments: true, verifiedRevenue: true }),
      health: { status: 'healthy', errorCount: 0 },
    })
  }
  await repo.saveRecord(record('rs_p1', BANK, 777_00, at(0)))
  await repo.saveRecord(record('rs_p2', ERP, 777_00, at(10)))
  await repo.saveRecord(record('rs_p3', ERP, 123_00, at(15)))
  await repo.saveRecord(record('rs_p4', ERP, 55_00, at(16), { canonicalType: 'order' }))
  await repo.saveRecord(
    record('rs_p5', BANK, 66_00, at(20), {
      attributes: {
        confirmed: true,
        direction: 'refund',
        amount: { amountMinor: 66_00, currency: 'RUB' },
      },
    }),
  )
})

describe('api: revenue sources', () => {
  it('requires authentication', async () => {
    expect((await call(null)).status).toBe(401)
  })

  it('lists payment sources with paid money only and one deduplicated total', async () => {
    const res = await call(member, 'GET', undefined, `${base}?${WINDOW}`)
    expect(res.status).toBe(200)
    const dto = (await res.json()) as RevenueSourcesDto
    const bank = dto.sources.find((s) => s.connectionId === BANK)!
    const erp = dto.sources.find((s) => s.connectionId === ERP)!
    // The order and the refund are not money received.
    expect(bank).toMatchObject({ category: 'payments', paidMinor: 777_00, health: 'ok' })
    expect(erp.paidMinor).toBe(777_00 + 123_00)
    // The same 777.00 seen by the bank and by the ERP counts once.
    expect(dto.total).toMatchObject({
      paidMinor: 777_00 + 123_00, averagePaymentMinor: 450_00,
      previousAveragePaymentMinor: null, duplicatesRemoved: 1,
    })
    expect(bank.averagePaymentMinor).toBe(777_00)
    expect(erp.averagePaymentMinor).toBe(450_00)
    expect(dto.currency).toBe('RUB')
    expect(dto.period.to > dto.period.from).toBe(true)
    expect(dto.sources.some((s) => s.connectionId === CRM)).toBe(false)
  })

  it('defaults to the first bank-category source', async () => {
    const dto = (await (
      await call(member, 'GET', undefined, `${base}?${WINDOW}`)
    ).json()) as RevenueSourcesDto
    expect(dto).toMatchObject({ mainSource: BANK, mainSourceIsDefault: true })
    expect(dto.daily).toEqual([{ date: at(0).slice(0, 10), paidMinor: 777_00 }])
  })

  it('rejects an invalid period like the other revenue endpoints', async () => {
    const res = await call(member, 'GET', undefined, `${base}?days=7777`)
    expect(res.status).toBe(400)
    expect(((await res.json()) as ApiErrorDto).error.code).toBe('INVALID_PERIOD')
  })

  it('lets owners and admins choose the main source; members cannot', async () => {
    const denied = await call(member, 'PUT', { mainSource: 'all' }, `${base}/main`)
    expect(denied.status).toBe(403)

    const chosen = await call(admin, 'PUT', { mainSource: ERP }, `${base}/main?${WINDOW}`)
    expect(chosen.status).toBe(200)
    const dto = (await chosen.json()) as RevenueSourcesDto
    expect(dto).toMatchObject({ mainSource: ERP, mainSourceIsDefault: false })
    expect(dto.daily.reduce((sum, d) => sum + (d.paidMinor ?? 0), 0)).toBe(777_00 + 123_00)

    // The choice is workspace-wide and persisted.
    const read = (await (await call(member)).json()) as RevenueSourcesDto
    expect(read.mainSource).toBe(ERP)

    const all = (await (
      await call(owner, 'PUT', { mainSource: 'all' }, `${base}/main?${WINDOW}`)
    ).json()) as RevenueSourcesDto
    expect(all).toMatchObject({ mainSource: 'all', mainSourceIsDefault: false })
    expect(all.daily.reduce((sum, d) => sum + (d.paidMinor ?? 0), 0)).toBe(all.total.paidMinor)
  })

  it('rejects unknown or non-payment sources and malformed bodies', async () => {
    for (const body of [
      { mainSource: 'nope' },
      { mainSource: 42 },
      {},
      { mainSource: '' },
      { mainSource: CRM },
    ]) {
      const res = await call(owner, 'PUT', body, `${base}/main`)
      expect(res.status).toBe(400)
    }
  })

  it('writes the change to the audit log and falls back when the chosen source is removed', async () => {
    await call(owner, 'PUT', { mainSource: BANK }, `${base}/main`)
    const repo = await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    const audit = await repo.listAudit()
    expect(
      audit.some(
        (e) => e.action === 'workspace_changed' && e.details['mainRevenueSource'] === BANK,
      ),
    ).toBe(true)

    const bank = (await repo.getConnection(BANK))!
    await repo.saveConnection({ ...bank, health: { ...bank.health, status: 'disconnected' } })
    const dto = (await (await call(member)).json()) as RevenueSourcesDto
    expect(dto.sources.some((s) => s.connectionId === BANK)).toBe(false)
    expect(dto.mainSourceIsDefault).toBe(true)
    expect(dto.mainSource).not.toBe(BANK)
  })
})
