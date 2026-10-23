import { createHash } from 'node:crypto'
import {
  createPgliteDb,
  DrizzleCommerceStore,
  MemoryCommerceStore,
  workspaces,
  commerceMutations as m,
  type CommerceWorkspace,
} from './index'
import {
  CustomerCommerceError,
  commerceAnalytics,
  completePaymentLink,
  type CommerceSnapshot,
} from '@aera/domain'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const NOW = '2026-10-22T12:00:00.000Z'
const HASH = 'a'.repeat(64)
const TOKEN_HASH = createHash('sha256').update('portal-token').digest('hex')

const byId = <T extends { id: string }>(rows: T[]) =>
  [...rows].sort((a, b) => a.id.localeCompare(b.id))

const normalize = (snapshot: CommerceSnapshot) => ({
  ...snapshot,
  catalogFields: byId(snapshot.catalogFields),
  products: byId(snapshot.products),
  lineItems: byId(snapshot.lineItems),
  quotes: byId(snapshot.quotes),
  invoices: byId(snapshot.invoices),
  payments: byId(snapshot.payments),
  subscriptions: byId(snapshot.subscriptions),
  paymentLinks: byId(snapshot.paymentLinks),
  buyerTokens: byId(snapshot.buyerTokens),
  providerEvents: byId(snapshot.providerEvents),
  audit: [...snapshot.audit].sort((a, b) => a.id.localeCompare(b.id)),
  idempotency: [...snapshot.idempotency].sort((a, b) => a.scope.localeCompare(b.scope)),
})

async function runScript(book: CommerceWorkspace) {
  const actor = { now: NOW, actorId: 'user_1' }
  await book.mutate((snapshot) =>
    m.addCatalogField(snapshot, {
      ...actor,
      id: 'field_1',
      auditId: 'aud_field',
      key: 'color',
      label: 'Цвет',
      valueType: 'text',
      required: true,
    }),
  )
  await book.mutate((snapshot) =>
    m.addProduct(snapshot, {
      ...actor,
      id: 'prod_1',
      auditId: 'aud_prod',
      name: 'Внедрение',
      sku: 'IMP-1',
      amountMinor: 19950,
      currency: 'RUB',
      active: true,
      customFields: { color: 'ink' },
    }),
  )
  await book.mutate((snapshot) =>
    m.addQuote(snapshot, {
      ...actor,
      id: 'quote_1',
      auditId: 'aud_quote',
      currency: 'RUB',
      customerRef: { type: 'customer', id: 'cust_1' },
      dealRef: { type: 'deal', id: 'deal_1' },
      customerName: 'Север',
      customerEmail: 'north@example.com',
      lines: [
        {
          id: 'line_1',
          productId: 'prod_1',
          description: null,
          quantity: 2,
          unitAmountMinor: 19950,
        },
      ],
    }),
  )
  await book.mutate((snapshot) =>
    m.decideQuote(snapshot, {
      ...actor,
      auditId: 'aud_req',
      quoteId: 'quote_1',
      action: 'request',
      note: null,
    }),
  )
  await book.mutate((snapshot) =>
    m.decideQuote(snapshot, {
      ...actor,
      auditId: 'aud_ok',
      quoteId: 'quote_1',
      action: 'approve',
      note: 'ok',
    }),
  )
  await book.mutate((snapshot) =>
    m.acceptQuote(snapshot, {
      ...actor,
      auditId: 'aud_accept',
      quoteId: 'quote_1',
      actor: 'Север',
      documentHash: HASH,
      confirm: true,
      customerRef: null,
    }),
  )
  await book.mutate((snapshot) =>
    m.addInvoiceFromQuote(snapshot, {
      ...actor,
      id: 'inv_1',
      auditId: 'aud_inv',
      quoteId: 'quote_1',
      dueAt: '2026-11-01T00:00:00.000Z',
    }),
  )
  await book.mutate((snapshot) =>
    m.addPaymentLink(snapshot, { ...actor, id: 'link_1', auditId: 'aud_link', invoiceId: 'inv_1' }),
  )
  expect(() => completePaymentLink()).toThrow(CustomerCommerceError)
  await book.mutate((snapshot) =>
    m.addPayment(snapshot, {
      ...actor,
      id: 'pay_1',
      auditId: 'aud_pay',
      invoiceId: 'inv_1',
      amountMinor: 39900,
      currency: 'RUB',
    }),
  )
  await book.mutate((snapshot) =>
    m.transitionPayment(snapshot, {
      ...actor,
      auditId: 'aud_issue',
      paymentId: 'pay_1',
      command: { action: 'issue' },
    }),
  )
  const manual = await book.mutate((snapshot) =>
    m.replayOrRun(
      snapshot,
      { scope: 'payments.transition:pay_1', key: 'manual-1', requestHash: 'hash-manual', now: NOW },
      (state) =>
        m.transitionPayment(state, {
          ...actor,
          auditId: 'aud_manual',
          paymentId: 'pay_1',
          command: { action: 'record_manual_success', confirm: true },
        }),
    ),
  )
  const replay = await book.mutate((snapshot) =>
    m.replayOrRun(
      snapshot,
      { scope: 'payments.transition:pay_1', key: 'manual-1', requestHash: 'hash-manual', now: NOW },
      () => {
        throw new Error('replay must not run')
      },
    ),
  )
  expect(replay.replayed).toBe(true)
  expect(replay.body).toEqual(manual.body)
  await expect(
    book.mutate((snapshot) =>
      m.replayOrRun(
        snapshot,
        { scope: 'payments.transition:pay_1', key: 'manual-1', requestHash: 'other', now: NOW },
        (state) => state as never,
      ),
    ),
  ).rejects.toBeInstanceOf(CustomerCommerceError)
  await book.mutate((snapshot) =>
    m.transitionPayment(snapshot, {
      ...actor,
      auditId: 'aud_refund',
      paymentId: 'pay_1',
      command: { action: 'refund', confirm: true },
    }),
  )
  await expect(
    book.mutate((snapshot) =>
      m.transitionPayment(snapshot, {
        ...actor,
        auditId: 'aud_void_paid',
        paymentId: 'pay_1',
        command: { action: 'void', confirm: true },
      }),
    ),
  ).rejects.toBeInstanceOf(CustomerCommerceError)
  await book.mutate((snapshot) =>
    m.addSubscription(snapshot, {
      ...actor,
      id: 'sub_1',
      auditId: 'aud_sub',
      subject: 'customer',
      customerRef: { type: 'customer', id: 'cust_1' },
      customerName: 'Север',
      amountMinor: 5000,
      currency: 'RUB',
      interval: 'month',
      status: 'active',
      periodStart: '2026-10-01T00:00:00.000Z',
      periodEnd: '2026-11-01T00:00:00.000Z',
    }),
  )
  await expect(
    book.mutate((snapshot) =>
      m.addSubscription(snapshot, {
        ...actor,
        id: 'sub_bad',
        auditId: 'aud_bad',
        subject: 'aera_plan',
        customerRef: null,
        customerName: null,
        amountMinor: 100,
        currency: 'RUB',
        interval: 'month',
        status: 'active',
        periodStart: '2026-10-01T00:00:00.000Z',
        periodEnd: '2026-11-01T00:00:00.000Z',
      }),
    ),
  ).rejects.toMatchObject({ code: 'SUBJECT_REJECTED' })
  await book.mutate((snapshot) =>
    m.addBuyerToken(snapshot, {
      ...actor,
      id: 'tok_1',
      auditId: 'aud_tok',
      tokenHash: TOKEN_HASH,
      customerRef: { type: 'customer', id: 'cust_1' },
      expiresAt: '2026-12-01T00:00:00.000Z',
    }),
  )
  const snapshot = await book.snapshot()
  const analytics = commerceAnalytics(snapshot, {
    currency: 'RUB',
    periodStart: '2026-10-01T00:00:00.000Z',
    periodEnd: '2026-11-01T00:00:00.000Z',
    generatedAt: NOW,
  })
  return { snapshot: normalize(snapshot), analytics }
}

describe('customer commerce store parity', () => {
  let pg: Awaited<ReturnType<typeof createPgliteDb>>

  beforeAll(async () => {
    pg = await createPgliteDb()
    await pg.db.insert(workspaces).values({
      id: 'ws_commerce',
      name: 'Commerce',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
    })
    await pg.db.insert(workspaces).values({
      id: 'ws_other',
      name: 'Other',
      baseCurrency: 'EUR',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
    })
  })

  afterAll(async () => {
    await pg.close()
  })

  it('memory and postgres agree, and the books stay separate from blended revenue', async () => {
    const memory = await runScript(await new MemoryCommerceStore().forWorkspace('ws_commerce'))
    const postgres = await runScript(
      await new DrizzleCommerceStore(pg.db).forWorkspace('ws_commerce'),
    )
    expect(postgres.snapshot).toEqual(memory.snapshot)
    expect(postgres.analytics).toEqual(memory.analytics)
    expect(memory.analytics.figures.expected.revenueType).toBe('EXPECTED_REVENUE')
    expect(memory.analytics.figures.expected.amountMinor).toBe(39900)
    expect(memory.analytics.figures.verifiedPaid.amountMinor).toBeNull()
    expect(memory.analytics.figures.refunded.amountMinor).toBe(39900)
    expect(JSON.stringify(memory.analytics)).not.toContain('NET_VERIFIED')
    expect(JSON.stringify(memory.analytics)).not.toContain('"total"')
    const payment = memory.snapshot.payments[0]
    expect(payment?.state).toBe('refunded')
    expect(payment?.manual).toBe(true)
    expect(payment?.revenueType).toBe('REFUNDED_REVENUE')
    expect(memory.snapshot.paymentLinks[0]?.status).toBe('provider_not_configured')
    expect(memory.snapshot.quotes[0]?.acceptance?.documentHash).toBe(HASH)
    expect(memory.snapshot.quotes[0]?.expectedRevenueType).toBe('EXPECTED_REVENUE')
    const other = await new DrizzleCommerceStore(pg.db).forWorkspace('ws_other')
    expect((await other.snapshot()).invoices).toEqual([])
  })
})
