import { describe, expect, it } from 'vitest'
import {
  addInterval,
  buildLines,
  computeLine,
  effectiveQuoteStatus,
  invoiceBalanceMinor,
  invoiceStatusForPayments,
  isCalendarDate,
  isInvoiceOverdue,
  monthlyRecurringMinor,
  type CustomerSubscription,
  type Invoice,
  type LineItemInput,
  type Quote,
} from './commerce-book'

const line = (patch: Partial<LineItemInput> = {}): LineItemInput => ({
  productId: null,
  name: 'Консультация',
  sku: null,
  unit: 'hour',
  quantityMilli: 1000,
  unitPriceMinor: 100_000,
  discountBp: 0,
  taxRateBp: null,
  ...patch,
})

describe('commerce line arithmetic', () => {
  it('multiplies fractional quantities exactly and rounds half up once per line', () => {
    // 1.5 h × 333.33 ₽ = 499.995 ₽ → 500.00 ₽
    expect(computeLine(line({ quantityMilli: 1500, unitPriceMinor: 33_333 }), 'exclusive')).toEqual(
      {
        subtotalMinor: 50_000,
        discountMinor: 0,
        taxMinor: 0,
        totalMinor: 50_000,
      },
    )
  })

  it('adds VAT on top in exclusive mode and extracts it in inclusive mode', () => {
    expect(computeLine(line({ taxRateBp: 2000 }), 'exclusive')).toMatchObject({
      taxMinor: 20_000,
      totalMinor: 120_000,
    })
    // 1200 ₽ including 20 % VAT holds 200 ₽ of VAT.
    expect(
      computeLine(line({ unitPriceMinor: 120_000, taxRateBp: 2000 }), 'inclusive'),
    ).toMatchObject({
      taxMinor: 20_000,
      totalMinor: 120_000,
    })
  })

  it('applies the discount before tax', () => {
    expect(computeLine(line({ discountBp: 1000, taxRateBp: 2000 }), 'exclusive')).toEqual({
      subtotalMinor: 100_000,
      discountMinor: 10_000,
      taxMinor: 18_000,
      totalMinor: 108_000,
    })
  })

  it('treats "no VAT" (null) and a 0 % rate the same in money but keeps them distinct', () => {
    const lines = buildLines([line(), line({ taxRateBp: 0 })], 'exclusive', () => 'li_x')
    expect(lines.totals.taxMinor).toBe(0)
    expect(lines.lines.map((item) => item.taxRateBp)).toEqual([null, 0])
  })

  it('sums the document from its lines and numbers positions', () => {
    let n = 0
    const result = buildLines(
      [line(), line({ quantityMilli: 2000 })],
      'exclusive',
      () => `li_${++n}`,
    )
    expect(result.totals.totalMinor).toBe(300_000)
    expect(result.lines.map((item) => [item.id, item.position])).toEqual([
      ['li_1', 0],
      ['li_2', 1],
    ])
  })

  it('does not lose precision on large values', () => {
    const big = computeLine(
      line({ unitPriceMinor: 999_999_999_999, quantityMilli: 3 }),
      'exclusive',
    )
    expect(big.subtotalMinor).toBe(3_000_000_000)
  })
})

describe('commerce dates and states', () => {
  it('validates calendar dates', () => {
    expect(isCalendarDate('2026-02-28')).toBe(true)
    expect(isCalendarDate('2026-02-30')).toBe(false)
    expect(isCalendarDate('26-02-01')).toBe(false)
  })

  it('moves billing periods and clamps to the month end', () => {
    expect(addInterval('2026-01-31', 'month')).toBe('2026-02-28')
    expect(addInterval('2026-11-15', 'quarter')).toBe('2027-02-15')
    expect(addInterval('2028-02-29', 'year')).toBe('2029-02-28')
  })

  const quote = { status: 'sent', validUntil: '2026-10-20' } as Quote
  it('reads a sent quote past validity as expired', () => {
    expect(effectiveQuoteStatus(quote, '2026-10-21')).toBe('expired')
    expect(effectiveQuoteStatus(quote, '2026-10-20')).toBe('sent')
    expect(effectiveQuoteStatus({ ...quote, status: 'accepted' }, '2026-10-21')).toBe('accepted')
  })

  const invoice = {
    status: 'issued',
    dueDate: '2026-10-20',
    totals: { subtotalMinor: 1000, discountMinor: 0, taxMinor: 0, totalMinor: 1000 },
    paidMinor: 0,
    refundedMinor: 0,
  } as Invoice
  it('derives paid status, balance and overdue from recorded money', () => {
    expect(invoiceStatusForPayments({ ...invoice, paidMinor: 400 })).toBe('partially_paid')
    expect(invoiceStatusForPayments({ ...invoice, paidMinor: 1000 })).toBe('paid')
    expect(invoiceStatusForPayments({ ...invoice, paidMinor: 1000, refundedMinor: 1000 })).toBe(
      'issued',
    )
    expect(invoiceBalanceMinor({ ...invoice, paidMinor: 400 })).toBe(600)
    expect(invoiceBalanceMinor({ ...invoice, status: 'draft' })).toBe(0)
    expect(isInvoiceOverdue(invoice, '2026-10-21')).toBe(true)
    expect(isInvoiceOverdue({ ...invoice, paidMinor: 1000, status: 'paid' }, '2026-10-21')).toBe(
      false,
    )
  })

  it('normalises MRR to a month and counts only active subscriptions', () => {
    const subscription = {
      status: 'active',
      interval: 'year',
      taxMode: 'exclusive',
      totals: { subtotalMinor: 120_000, discountMinor: 0, taxMinor: 24_000, totalMinor: 144_000 },
    } as CustomerSubscription
    expect(monthlyRecurringMinor(subscription)).toBe(10_000)
    expect(monthlyRecurringMinor({ ...subscription, status: 'paused' })).toBe(0)
    expect(
      monthlyRecurringMinor({
        ...subscription,
        interval: 'month',
        taxMode: 'inclusive',
        totals: { subtotalMinor: 12_000, discountMinor: 0, taxMinor: 2_000, totalMinor: 12_000 },
      }),
    ).toBe(10_000)
  })
})
