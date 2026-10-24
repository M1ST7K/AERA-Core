import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import {
  createPgliteDb,
  DrizzleCommerceBookStore,
  MemoryCommerceBookStore,
  workspaces,
  type CommerceBookStore,
} from '@aera/db'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let owner: string
let clock: Date

const base = `/v1/workspaces/${DEMO_WORKSPACE_ID}/commerce`
const headers = (token: string, extra: Record<string, string> = {}) => ({
  authorization: `Bearer ${token}`,
  'content-type': 'application/json',
  ...extra,
})

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

async function call(
  method: string,
  path: string,
  body?: unknown,
  token = owner,
  extra: Record<string, string> = {},
): Promise<{ status: number; json: Json }> {
  const response = await ctx.app.request(`${base}${path}`, {
    method,
    headers: headers(token, extra),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { status: response.status, json: (await response.json()) as Json }
}

/** Moves the clock; the old access token would expire, so sign in again. */
async function travel(iso: string) {
  clock = new Date(iso)
  owner = (await ctx.auth.issueSession(DEMO_USER_ID, 'test')).accessToken
}

async function member(id: string, role: 'admin' | 'member'): Promise<string> {
  const at = clock.toISOString()
  await ctx.auth.store.ensureUser({
    id,
    email: `${id}@example.com`,
    displayName: id,
    createdAt: at,
    emailVerifiedAt: at,
  })
  const added = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/members`, {
    method: 'POST',
    headers: headers(owner),
    body: JSON.stringify({ email: `${id}@example.com`, role }),
  })
  expect(added.status).toBeLessThan(300)
  return (await ctx.auth.issueSession(id, 'test')).accessToken
}

const buyer = { name: 'ООО «Ромашка»', email: 'buy@romashka.example', taxId: '7701234567' }

async function product() {
  const created = await call('POST', '/products', {
    name: 'Аудит воронки',
    sku: 'AUD-1',
    unit: 'service',
    taxRateBp: 2000,
    prices: [
      { currency: 'RUB', unitPriceMinor: 5_000_000 },
      { currency: 'USD', unitPriceMinor: 60_000 },
    ],
  })
  expect(created.status).toBe(201)
  return created.json
}

const closers: Array<() => Promise<void>> = []
afterEach(async () => {
  while (closers.length) await closers.pop()!()
})

/** The memory store (demo) and PostgreSQL must answer every scenario the same way. */
async function storeFor(kind: 'memory' | 'postgres'): Promise<CommerceBookStore> {
  if (kind === 'memory') return new MemoryCommerceBookStore()
  const pg = await createPgliteDb()
  closers.push(pg.close)
  await pg.db.insert(workspaces).values({
    id: DEMO_WORKSPACE_ID,
    name: 'Demo',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru-RU',
  })
  return new DrizzleCommerceBookStore(pg.db)
}

describe.each(['memory', 'postgres'] as const)('commerce on %s', (kind) => {
  beforeEach(async () => {
    clock = new Date('2026-10-22T12:00:00.000Z')
    ctx = await bootstrapDemoApi({ now: () => clock, commerceStore: await storeFor(kind) })
    const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
    owner = ((await session.json()) as AuthSessionDto).accessToken
  })

  describe('commerce: products', () => {
    it('creates, edits with a version and archives a catalog product', async () => {
      const p = await product()
      expect(p.id).toMatch(/^prd_/)
      expect(p.version).toBe(1)
      const edited = await call('PATCH', `/products/${p.id}`, { version: 1, name: 'Аудит продаж' })
      expect(edited.status).toBe(200)
      expect(edited.json).toMatchObject({ name: 'Аудит продаж', version: 2, sku: 'AUD-1' })
      const stale = await call('PATCH', `/products/${p.id}`, { version: 1, name: 'x' })
      expect(stale.status).toBe(409)
      expect(stale.json.error.code).toBe('VERSION_CONFLICT')
      const archived = await call('POST', `/products/${p.id}/archive`, { version: 2 })
      expect(archived.json.archived).toBe(true)
      const list = await call('GET', '/products?status=active')
      expect(list.json.items).toHaveLength(0)
      const history = await call('GET', `/products/${p.id}/history`)
      expect(history.json.items.map((event: Json) => event.action)).toEqual([
        'archived',
        'updated',
        'created',
      ])
      expect(history.json.items[0]).toMatchObject({ origin: 'user', objectType: 'product' })
    })

    it('rejects invalid input field by field', async () => {
      const bad = await call('POST', '/products', { name: '', prices: [] })
      expect(bad.status).toBe(400)
      expect(bad.json.error).toMatchObject({
        code: 'VALIDATION_FAILED',
        fields: { name: 'REQUIRED' },
      })
      const dup = await call('POST', '/products', {
        name: 'x',
        prices: [
          { currency: 'RUB', unitPriceMinor: 1 },
          { currency: 'RUB', unitPriceMinor: 2 },
        ],
      })
      expect(dup.json.error.fields).toEqual({ prices: 'DUPLICATE_CURRENCY' })
    })

    it('lets members read the catalog but only owners and admins change it', async () => {
      await product()
      const token = await member('usr_seller', 'member')
      expect((await call('GET', '/products', undefined, token)).json.items).toHaveLength(1)
      const denied = await call('POST', '/products', { name: 'x', prices: [] }, token)
      expect(denied.status).toBe(403)
      expect(denied.json.error).toMatchObject({
        code: 'PERMISSION_DENIED',
        fields: { requires: 'commerce.manage' },
      })
      const admin = await member('usr_admin', 'admin')
      expect((await call('POST', '/products', { name: 'y', prices: [] }, admin)).status).toBe(201)
    })

    it('keeps workspaces apart and requires a session', async () => {
      const p = await product()
      const at = clock.toISOString()
      await ctx.auth.store.ensureUser({
        id: 'usr_outsider',
        email: 'outsider@example.com',
        displayName: 'outsider',
        createdAt: at,
        emailVerifiedAt: at,
      })
      const outsider = (await ctx.auth.issueSession('usr_outsider', 'test')).accessToken
      // Another account sees neither the list nor a record by its id.
      expect((await call('GET', '/products', undefined, outsider)).status).toBe(404)
      expect((await call('GET', `/products/${p.id}`, undefined, outsider)).status).toBe(404)
      expect(
        (await call('PATCH', `/products/${p.id}`, { version: 1, name: 'x' }, outsider)).status,
      ).toBe(404)
      const anonymous = await ctx.app.request(`${base}/products`)
      expect(anonymous.status).toBe(401)
    })
  })

  describe('commerce: quote → invoice → payment', () => {
    async function sentQuote() {
      const p = await product()
      const quote = await call('POST', '/quotes', {
        currency: 'RUB',
        buyer,
        validUntil: '2026-11-01',
        lines: [
          { productId: p.id, quantityMilli: 2000, discountBp: 1000 },
          { name: 'Выезд', unit: 'day', quantityMilli: 1000, unitPriceMinor: 1_000_000 },
        ],
      })
      expect(quote.status).toBe(201)
      // Catalog line: 2 × 50 000 ₽ − 10 % = 90 000 ₽ + 20 % VAT = 108 000 ₽; free line 10 000 ₽, no VAT.
      expect(quote.json.totals).toEqual({
        subtotalMinor: 11_000_000,
        discountMinor: 1_000_000,
        taxMinor: 1_800_000,
        totalMinor: 11_800_000,
      })
      expect(quote.json.lines[0]).toMatchObject({
        name: 'Аудит воронки',
        sku: 'AUD-1',
        taxRateBp: 2000,
      })
      expect(quote.json.number).toBe(1)
      const sent = await call('POST', `/quotes/${quote.json.id}/send`, { version: 1 })
      expect(sent.json).toMatchObject({ status: 'sent', issueDate: '2026-10-22', version: 2 })
      return sent.json
    }

    it('runs the whole flow and keeps the history', async () => {
      const quote = await sentQuote()
      expect(
        (await call('PATCH', `/quotes/${quote.id}`, { version: 2, notes: 'x' })).json.error.code,
      ).toBe('INVALID_STATE')
      const accepted = await call('POST', `/quotes/${quote.id}/accept`, { version: 2 })
      expect(accepted.json.status).toBe('accepted')

      const invoiceFromQuote = await call('POST', `/quotes/${quote.id}/invoice`, {
        version: 3,
        dueDate: '2026-11-05',
      })
      expect(invoiceFromQuote.status).toBe(201)
      const invoice = invoiceFromQuote.json
      expect(invoice).toMatchObject({
        status: 'draft',
        number: null,
        quoteId: quote.id,
        balanceMinor: 0,
      })
      expect(invoice.totals.totalMinor).toBe(11_800_000)
      // A second invoice from the same quote is refused.
      expect(
        (await call('POST', `/quotes/${quote.id}/invoice`, { version: 4 })).json.error.code,
      ).toBe('INVALID_STATE')

      const issued = await call('POST', `/invoices/${invoice.id}/issue`, { version: 1 })
      expect(issued.json).toMatchObject({ status: 'issued', number: 1, balanceMinor: 11_800_000 })
      // Issued invoices are immutable.
      expect(
        (await call('PATCH', `/invoices/${invoice.id}`, { version: 2, notes: 'x' })).status,
      ).toBe(409)

      const part = await call('POST', `/invoices/${invoice.id}/payments`, {
        amountMinor: 5_000_000,
        method: 'bank_transfer',
        reference: 'п/п 15',
        receivedAt: '2026-10-22T09:00:00.000Z',
      })
      expect(part.status).toBe(201)
      expect(part.json.payment).toMatchObject({ origin: 'manual', currency: 'RUB' })
      expect(part.json.invoice).toMatchObject({ status: 'partially_paid', balanceMinor: 6_800_000 })

      const over = await call('POST', `/invoices/${invoice.id}/payments`, {
        amountMinor: 6_800_001,
      })
      expect(over.json.error.code).toBe('OVERPAYMENT')
      const wrongCurrency = await call('POST', `/invoices/${invoice.id}/payments`, {
        amountMinor: 1,
        currency: 'USD',
      })
      expect(wrongCurrency.json.error.code).toBe('CURRENCY_MISMATCH')

      const rest = await call('POST', `/invoices/${invoice.id}/payments`, {
        amountMinor: 6_800_000,
      })
      expect(rest.json.invoice).toMatchObject({ status: 'paid', balanceMinor: 0 })
      expect(
        (await call('POST', `/invoices/${invoice.id}/void`, { version: 4 })).json.error,
      ).toMatchObject({
        code: 'INVALID_STATE',
        fields: { status: 'paid' },
      })

      const refund = await call('POST', `/invoices/${invoice.id}/payments`, {
        kind: 'refund',
        amountMinor: 1_000_000,
      })
      expect(refund.json.invoice).toMatchObject({
        status: 'partially_paid',
        balanceMinor: 1_000_000,
      })

      const voided = await call('POST', `/payments/${part.json.payment.id}/void`, { version: 1 })
      expect(voided.json.invoice).toMatchObject({ status: 'partially_paid', paidMinor: 6_800_000 })

      const detail = await call('GET', `/invoices/${invoice.id}`)
      expect(detail.json.payments).toHaveLength(3)
      const history = await call('GET', `/invoices/${invoice.id}/history`)
      expect(history.json.items.map((event: Json) => event.action).reverse()).toEqual([
        'created',
        'issued',
        'payments_changed',
        'payments_changed',
        'payments_changed',
        'payments_changed',
      ])
    })

    it('reads a sent quote past its validity as expired and refuses to accept it', async () => {
      const quote = await sentQuote()
      await travel('2026-11-03T12:00:00.000Z')
      const read = await call('GET', `/quotes/${quote.id}`)
      expect(read.json).toMatchObject({ status: 'sent', effectiveStatus: 'expired' })
      expect((await call('GET', '/quotes?status=expired')).json.total).toBe(1)
      const accept = await call('POST', `/quotes/${quote.id}/accept`, { version: 2 })
      expect(accept.json.error).toMatchObject({
        code: 'INVALID_STATE',
        fields: { status: 'expired' },
      })
    })

    it('numbers issued invoices without gaps; drafts take no number', async () => {
      const draft = (await call('POST', '/invoices', { currency: 'RUB', buyer, lines: [] })).json
      expect(
        (await call('POST', `/invoices/${draft.id}/issue`, { version: 1 })).json.error.fields,
      ).toEqual({
        lines: 'REQUIRED',
      })
      const lines = [{ name: 'Работа', quantityMilli: 1000, unitPriceMinor: 100 }]
      const a = (await call('POST', '/invoices', { currency: 'RUB', buyer, lines })).json
      const b = (await call('POST', '/invoices', { currency: 'RUB', buyer, lines })).json
      expect((await call('POST', `/invoices/${b.id}/issue`, { version: 1 })).json.number).toBe(1)
      expect((await call('POST', `/invoices/${a.id}/issue`, { version: 1 })).json.number).toBe(2)
    })

    it('returns the first answer for a repeated Idempotency-Key and refuses a reused key', async () => {
      const body = { currency: 'RUB', buyer, lines: [] }
      const key = { 'idempotency-key': 'create-invoice-0001' }
      const first = await call('POST', '/invoices', body, owner, key)
      const again = await call('POST', '/invoices', body, owner, key)
      expect(again.status).toBe(201)
      expect(again.json.id).toBe(first.json.id)
      expect((await call('GET', '/invoices')).json.total).toBe(1)
      const reused = await call('POST', '/invoices', { ...body, notes: 'other' }, owner, key)
      expect(reused.json.error.code).toBe('IDEMPOTENCY_KEY_REUSED')
    })

    it('writes an accepted quote total onto the CRM deal', async () => {
      const authHeaders = headers(owner, { 'idempotency-key': 'deal-for-quote-0001' })
      const pipeline = await ctx.app.request(
        `/v1/workspaces/${DEMO_WORKSPACE_ID}/records/pipelines`,
        {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ name: 'Продажи', stages: [{ name: 'Новые' }] }),
        },
      )
      expect(pipeline.status).toBe(201)
      const pipe = (await pipeline.json()) as { id: string; stages: Array<{ id: string }> }
      const created = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/records/deals`, {
        method: 'POST',
        headers: headers(owner, { 'idempotency-key': 'deal-for-quote-0002' }),
        body: JSON.stringify({
          name: 'Север',
          pipelineId: pipe.id,
          stageId: pipe.stages[0]?.id,
          currency: 'RUB',
          amountMinor: 100,
        }),
      })
      expect(created.status).toBe(201)
      const dealId = ((await created.json()) as { id: string }).id
      const quoted = await call('POST', '/quotes', {
        currency: 'RUB',
        buyer,
        dealId,
        lines: [{ name: 'Аудит', quantityMilli: 1000, unitPriceMinor: 8800 }],
      })
      expect(quoted.status).toBe(201)
      expect((await call('POST', `/quotes/${quoted.json.id}/send`, { version: 1 })).status).toBe(
        200,
      )
      expect((await call('POST', `/quotes/${quoted.json.id}/accept`, { version: 2 })).status).toBe(
        200,
      )
      const deal = await ctx.app.request(
        `/v1/workspaces/${DEMO_WORKSPACE_ID}/records/deals/${dealId}`,
        {
          headers: { authorization: `Bearer ${owner}` },
        },
      )
      expect(deal.status).toBe(200)
      expect((await deal.json()) as { amountMinor: number }).toMatchObject({ amountMinor: 8800 })
      const crmDeal = await ctx.app.request(
        `/v1/workspaces/${DEMO_WORKSPACE_ID}/crm/deals/${dealId}`,
        {
          headers: { authorization: `Bearer ${owner}` },
        },
      )
      expect(crmDeal.status).toBe(200)
      const crmBody = (await crmDeal.json()) as { record: { amountMinor: number } }
      expect(crmBody.record.amountMinor).toBe(8800)
    })

    it('refuses a quote linked to a deal that is not in the CRM', async () => {
      const response = await call('POST', '/quotes', {
        currency: 'RUB',
        buyer,
        lines: [],
        dealId: 'dl_missing',
      })
      expect(response.status).toBe(400)
      expect(response.json.error.code).toBe('VALIDATION_FAILED')
      expect(response.json.error.fields).toMatchObject({ dealId: 'NOT_FOUND' })
    })

    it('lets a member draft and send but not record money', async () => {
      const token = await member('usr_seller', 'member')
      const lines = [{ name: 'Работа', quantityMilli: 1000, unitPriceMinor: 100 }]
      const invoice = (await call('POST', '/invoices', { currency: 'RUB', buyer, lines }, token))
        .json
      expect(invoice.ownerId).toBe('usr_seller')
      await call('POST', `/invoices/${invoice.id}/issue`, { version: 1 }, token)
      const pay = await call(
        'POST',
        `/invoices/${invoice.id}/payments`,
        { amountMinor: 100 },
        token,
      )
      expect(pay.json.error.fields).toEqual({ requires: 'commerce.manage' })
    })

    it('pages, filters and sorts on the server', async () => {
      for (const amount of [300, 100, 200])
        await call('POST', '/invoices', {
          currency: 'RUB',
          buyer: { name: `Клиент ${amount}` },
          lines: [{ name: 'x', quantityMilli: 1000, unitPriceMinor: amount }],
        })
      const page = await call('GET', '/invoices?sort=totalMinor:asc&limit=2')
      expect(page.json.items.map((item: Json) => item.totals.totalMinor)).toEqual([100, 200])
      expect(page.json.total).toBe(3)
      const next = await call(
        'GET',
        `/invoices?sort=totalMinor:asc&limit=2&cursor=${page.json.nextCursor}`,
      )
      expect(next.json.items.map((item: Json) => item.totals.totalMinor)).toEqual([300])
      expect(next.json.nextCursor).toBeNull()
      expect((await call('GET', '/invoices?q=клиент 2')).json.total).toBe(1)
      expect((await call('GET', '/invoices?sort=bogus')).status).toBe(400)
      expect((await call('GET', '/invoices?status=overdue,paid')).status).toBe(400)
    })
  })

  describe('commerce: customer subscriptions and summary', () => {
    it('bills the next period, pauses, cancels, and reports MRR per currency', async () => {
      const created = await call('POST', '/subscriptions', {
        currency: 'RUB',
        buyer,
        interval: 'month',
        startDate: '2026-10-31',
        lines: [
          { name: 'Поддержка', unit: 'month', quantityMilli: 1000, unitPriceMinor: 3_000_000 },
        ],
      })
      expect(created.status).toBe(201)
      const subscription = created.json
      expect(subscription).toMatchObject({
        status: 'active',
        nextInvoiceDate: '2026-10-31',
        mrrMinor: 3_000_000,
      })
      const billed = await call('POST', `/subscriptions/${subscription.id}/invoice`, {
        version: 1,
        dueDate: '2026-11-10',
      })
      expect(billed.json).toMatchObject({
        period: '2026-10-31',
        subscription: { nextInvoiceDate: '2026-11-30' },
      })
      expect(billed.json.invoice).toMatchObject({
        subscriptionId: subscription.id,
        status: 'draft',
      })
      await call('POST', `/invoices/${billed.json.invoice.id}/issue`, { version: 1 })

      await call('POST', '/subscriptions', {
        currency: 'USD',
        buyer,
        interval: 'year',
        startDate: '2026-10-01',
        lines: [{ name: 'Support', quantityMilli: 1000, unitPriceMinor: 120_000 }],
      })

      const summary = await call('GET', '/summary?from=2026-10-01&to=2026-10-31')
      expect(summary.json.currencies.map((row: Json) => row.currency)).toEqual(['RUB', 'USD'])
      const rub = summary.json.currencies[0]
      expect(rub.subscriptions).toEqual({ active: 1, mrrMinor: 3_000_000 })
      expect(rub.invoices.issued).toEqual({ count: 1, totalMinor: 3_000_000 })
      expect(rub.invoices.outstandingMinor).toBe(3_000_000)
      expect(rub.quotes.acceptanceRate).toBeNull()
      expect(summary.json.currencies[1].subscriptions.mrrMinor).toBe(10_000)
      expect(summary.json.trust.payments).toBe('UNAVAILABLE')

      const paused = await call('POST', `/subscriptions/${subscription.id}/pause`, { version: 2 })
      expect(paused.json).toMatchObject({ status: 'paused', mrrMinor: 0 })
      expect(
        (await call('POST', `/subscriptions/${subscription.id}/invoice`, { version: 3 })).status,
      ).toBe(409)
      const cancelled = await call('POST', `/subscriptions/${subscription.id}/cancel`, {
        version: 3,
      })
      expect(cancelled.json).toMatchObject({ status: 'cancelled', nextInvoiceDate: null })
    })

    it('applies canonical payment validation, replay and audit to the cabinet alias', async () => {
      const invoice = (
        await call('POST', '/invoices', {
          currency: 'RUB',
          buyer,
          lines: [{ name: 'Audit', quantityMilli: 1000, unitPriceMinor: 1000 }],
        })
      ).json
      const body = { invoiceId: invoice.id, amountMinor: 400, currency: 'RUB' }
      const extra = { 'idempotency-key': 'cabinet-payment-retry' }
      const pay = (value: unknown, headers: Record<string, string> = extra) =>
        call('POST', '/payments', value, owner, headers)
      expect((await pay(body, {})).status).toBe(400)
      expect((await pay(body)).status).toBe(409)
      expect((await call('GET', `/invoices/${invoice.id}`)).json.status).toBe('draft')
      await call('POST', `/invoices/${invoice.id}/issue`, { version: 1 })
      expect((await pay({ ...body, currency: 'USD' })).status).toBe(409)
      expect((await pay({ ...body, amountMinor: 1001 })).status).toBe(409)
      const concurrentRetries = await Promise.all(Array.from({ length: 8 }, () => pay(body)))
      const first = concurrentRetries[0]!
      expect(first.status).toBe(201)
      for (const reply of concurrentRetries) {
        expect(reply.status).toBe(201)
        expect(reply.json.id).toBe(first.json.id)
      }
      const retry = await pay(body)
      expect(retry.status).toBe(201)
      expect(retry.json.id).toBe(first.json.id)
      expect((await pay({ ...body, amountMinor: 500 })).status).toBe(409)
      const stored = (await call('GET', `/invoices/${invoice.id}`)).json
      expect(stored.paidMinor).toBe(400)
      expect(stored.payments).toHaveLength(1)
      const history = (await call('GET', `/payments/${first.json.id}/history`)).json
      expect(history.items.filter((row: Json) => row.action === 'payment_recorded')).toHaveLength(1)
      const overview = (await call('GET', '?currency=RUB')).json
      expect(overview.payments.items[0]).toMatchObject({
        id: first.json.id,
        manual: true,
        trust: 'OBSERVED',
        revenueType: null,
        version: 1,
      })
      expect(overview.analytics.figures.verifiedPaid.amountMinor).toBeNull()
      expect(overview.analytics.figures.verifiedPaid.recordIds).toEqual([])
      expect(overview.analytics.recordedPayments).toMatchObject({
        amountMinor: 400,
        trust: 'OBSERVED',
        recordIds: [first.json.id],
      })
      const partial = await pay(
        { ...body, amountMinor: 601 },
        { 'idempotency-key': 'cabinet-overpayment-after' },
      )
      expect(partial.status).toBe(409)
    })

    it('binds portal grants to canonical customers, expires and revokes them without exposing other buyers', async () => {
      const contact = async (name: string) => {
        const response = await ctx.app.request(
          `/v1/workspaces/${DEMO_WORKSPACE_ID}/records/contacts`,
          {
            method: 'POST',
            headers: headers(owner, { 'idempotency-key': `contact-portal-${name}` }),
            body: JSON.stringify({ displayName: name }),
          },
        )
        expect(response.status).toBe(201)
        return (await response.json()) as Json
      }
      const a = await contact('BuyerA')
      const b = await contact('BuyerB')
      const foreignWorkspace = `ws_portal_other_${kind}`
      const sourceWorkspace = await (
        await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
      ).getWorkspace()
      await ctx.runtime.store.createOwnedWorkspace(
        { ...sourceWorkspace, id: foreignWorkspace, isDemo: false },
        DEMO_USER_ID,
      )
      const foreignContactResponse = await ctx.app.request(
        `/v1/workspaces/${foreignWorkspace}/records/contacts`,
        {
          method: 'POST',
          headers: headers(owner, { 'idempotency-key': 'foreign-portal-contact' }),
          body: JSON.stringify({ displayName: 'Other tenant' }),
        },
      )
      expect(foreignContactResponse.status).toBe(201)
      const foreignContact = (await foreignContactResponse.json()) as Json
      const make = async (contactId: string) =>
        (
          await call('POST', '/invoices', {
            currency: 'RUB',
            buyer,
            contactId,
            lines: [{ name: 'Synthetic', quantityMilli: 1000, unitPriceMinor: 1000 }],
          })
        ).json
      const issued = await make(a.id)
      await call('POST', `/invoices/${issued.id}/issue`, { version: 1 })
      await make(a.id) // A buyer's draft is still private.
      const foreignBuyer = await make(b.id)
      await call('POST', `/invoices/${foreignBuyer.id}/issue`, { version: 1 })
      expect((await call('POST', '/buyer-tokens', {})).status).toBe(400)
      expect(
        (
          await call('POST', '/buyer-tokens', {
            customerRef: { type: 'contact', id: 'not_in_workspace' },
          })
        ).status,
      ).toBe(400)
      const created = await call('POST', '/buyer-tokens', {
        customerRef: { type: 'contact', id: a.id },
      })
      expect(created.status).toBe(201)
      expect(
        (
          await call('POST', '/buyer-tokens', {
            customerRef: { type: 'contact', id: foreignContact.id },
          })
        ).status,
      ).toBe(400)
      const foreignRevoke = await ctx.app.request(
        `/v1/workspaces/${foreignWorkspace}/commerce/buyer-tokens/${created.json.grantId}/revoke`,
        { method: 'POST', headers: headers(owner), body: '{}' },
      )
      expect(foreignRevoke.status).toBe(404)
      const read = () => ctx.app.request(`/v1/commerce/portal/${created.json.token}`)
      const visible = await read()
      expect(visible.status).toBe(200)
      expect(visible.headers.get('cache-control')).toBe('no-store')
      const result = (await visible.json()) as Json
      expect(result.invoices.map((row: Json) => row.id)).toEqual([issued.id])
      expect(result.workspaceId).toBeUndefined()
      const sharedPortal = await ctx.app.request(`/v1/portal/${created.json.token}/articles`)
      expect(sharedPortal.status).toBe(404)
      expect((await call('POST', `/buyer-tokens/${created.json.grantId}/revoke`, {})).status).toBe(
        200,
      )
      expect((await read()).status).toBe(404)
      const expiring = await call('POST', '/buyer-tokens', {
        customerRef: { type: 'contact', id: a.id },
      })
      await travel('2026-10-24T12:00:00.000Z')
      expect((await ctx.app.request(`/v1/commerce/portal/${expiring.json.token}`)).status).toBe(404)
    })

    it('marks manual payments as observed, not verified, and flags overdue balances', async () => {
      const lines = [{ name: 'x', quantityMilli: 1000, unitPriceMinor: 1000 }]
      const invoice = (
        await call('POST', '/invoices', { currency: 'RUB', buyer, lines, dueDate: '2026-10-25' })
      ).json
      await call('POST', `/invoices/${invoice.id}/issue`, { version: 1 })
      await call('POST', `/invoices/${invoice.id}/payments`, { amountMinor: 400 })
      await travel('2026-10-28T12:00:00.000Z')
      const summary = await call('GET', '/summary')
      expect(summary.json.trust).toMatchObject({ payments: 'OBSERVED', manualPayments: 1 })
      expect(summary.json.currencies[0].invoices.overdue).toEqual({ count: 1, balanceMinor: 600 })
      expect(summary.json.currencies[0].payments).toMatchObject({
        receivedMinor: 400,
        netMinor: 400,
      })
      expect((await call('GET', '/invoices?status=overdue')).json.total).toBe(1)
    })
  })
})
