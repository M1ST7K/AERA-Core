/**
 * Commerce: the user's own products, quotes, invoices, payments and customer subscriptions.
 * Never the AERA subscription billing (`billing.ts`); the two share no type or table.
 * Money is integer minor units, quantity is thousandths, rates are basis points.
 */

export const COMMERCE_OBJECT_TYPES = [
  'product',
  'quote',
  'invoice',
  'payment',
  'subscription',
] as const
export type CommerceObjectType = (typeof COMMERCE_OBJECT_TYPES)[number]

export const COMMERCE_ID_PREFIX: Readonly<Record<CommerceObjectType, string>> = {
  product: 'prd_',
  quote: 'quo_',
  invoice: 'inv_',
  payment: 'pay_',
  subscription: 'sub_',
}

export const PRODUCT_UNITS = ['pcs', 'hour', 'day', 'month', 'service', 'kg', 'other'] as const
export type ProductUnit = (typeof PRODUCT_UNITS)[number]

export const BILLING_INTERVALS = ['month', 'quarter', 'year'] as const
export type BillingInterval = (typeof BILLING_INTERVALS)[number]

export const TAX_MODES = ['exclusive', 'inclusive'] as const
export type TaxMode = (typeof TAX_MODES)[number]

export const QUOTE_STATUSES = ['draft', 'sent', 'accepted', 'declined', 'expired'] as const
export type QuoteStatus = (typeof QUOTE_STATUSES)[number]

export const INVOICE_STATUSES = ['draft', 'issued', 'partially_paid', 'paid', 'void'] as const
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number]

export const CUSTOMER_SUBSCRIPTION_STATUSES = ['active', 'paused', 'cancelled'] as const
export type CustomerSubscriptionStatus = (typeof CUSTOMER_SUBSCRIPTION_STATUSES)[number]

export const PAYMENT_KINDS = ['payment', 'refund'] as const
export type PaymentKind = (typeof PAYMENT_KINDS)[number]

export const PAYMENT_METHODS = ['bank_transfer', 'card', 'cash', 'other'] as const
export type PaymentMethod = (typeof PAYMENT_METHODS)[number]

/** Upper bounds keep every product of price × quantity inside a safe integer. */
export const COMMERCE_LIMITS = {
  unitPriceMinor: 1_000_000_000_000,
  quantityMilli: 1_000_000_000,
  lines: 200,
  name: 200,
  text: 2_000,
} as const

export type ProductPrice = { currency: string; unitPriceMinor: number }

export type Product = {
  id: string
  name: string
  sku: string | null
  description: string | null
  unit: ProductUnit
  prices: ProductPrice[]
  /** `null` is "no VAT", not a zero rate. */
  taxRateBp: number | null
  billing: 'one_time' | 'recurring'
  interval: BillingInterval | null
  archived: boolean
  version: number
  createdAt: string
  updatedAt: string
}

export type LineItemInput = {
  productId: string | null
  name: string
  sku: string | null
  unit: ProductUnit
  quantityMilli: number
  unitPriceMinor: number
  discountBp: number
  taxRateBp: number | null
}

export type LineItem = LineItemInput & {
  id: string
  position: number
  subtotalMinor: number
  discountMinor: number
  taxMinor: number
  totalMinor: number
}

export type DocumentTotals = {
  subtotalMinor: number
  discountMinor: number
  taxMinor: number
  totalMinor: number
}

export type Buyer = {
  name: string
  email: string | null
  taxId: string | null
  address: string | null
}

export type CrmLinks = {
  dealId: string | null
  companyId: string | null
  contactId: string | null
}

type CommerceDocument = CrmLinks & {
  id: string
  currency: string
  taxMode: TaxMode
  buyer: Buyer
  notes: string | null
  lines: LineItem[]
  totals: DocumentTotals
  ownerId: string
  version: number
  createdAt: string
  updatedAt: string
}

export type Quote = CommerceDocument & {
  number: number
  status: QuoteStatus
  issueDate: string | null
  validUntil: string | null
  invoiceId: string | null
}

export type Invoice = CommerceDocument & {
  /** Assigned when the invoice is issued; drafts have none. */
  number: number | null
  status: InvoiceStatus
  quoteId: string | null
  subscriptionId: string | null
  issueDate: string | null
  dueDate: string | null
  paidMinor: number
  refundedMinor: number
}

export type CommercePayment = {
  id: string
  invoiceId: string
  kind: PaymentKind
  amountMinor: number
  currency: string
  receivedAt: string
  method: PaymentMethod
  reference: string | null
  /** A manual record is what the user typed, not a bank-confirmed fact. */
  origin: 'manual' | 'integration'
  recordedBy: string
  voidedAt: string | null
  version: number
  createdAt: string
  updatedAt: string
}

export type CustomerSubscription = CrmLinks & {
  id: string
  status: CustomerSubscriptionStatus
  buyer: Buyer
  currency: string
  taxMode: TaxMode
  interval: BillingInterval
  startDate: string
  nextInvoiceDate: string | null
  cancelledAt: string | null
  notes: string | null
  lines: LineItem[]
  totals: DocumentTotals
  ownerId: string
  version: number
  createdAt: string
  updatedAt: string
}

export type CommerceObject = Product | Quote | Invoice | CommercePayment | CustomerSubscription
export type CommerceObjectOf<T extends CommerceObjectType> = {
  product: Product
  quote: Quote
  invoice: Invoice
  payment: CommercePayment
  subscription: CustomerSubscription
}[T]

/** Half-up division of non-negative bigints. */
function divRound(numerator: bigint, denominator: bigint): bigint {
  return (numerator * 2n + denominator) / (denominator * 2n)
}

/** Deterministic line arithmetic; rounding happens once per line, never on the document. */
export function computeLine(input: LineItemInput, taxMode: TaxMode): DocumentTotals {
  const gross = divRound(BigInt(input.unitPriceMinor) * BigInt(input.quantityMilli), 1000n)
  const discount = divRound(gross * BigInt(input.discountBp), 10_000n)
  const net = gross - discount
  const rate = BigInt(input.taxRateBp ?? 0)
  const tax =
    rate === 0n
      ? 0n
      : taxMode === 'exclusive'
        ? divRound(net * rate, 10_000n)
        : divRound(net * rate, 10_000n + rate)
  const total = taxMode === 'exclusive' ? net + tax : net
  return {
    subtotalMinor: Number(gross),
    discountMinor: Number(discount),
    taxMinor: Number(tax),
    totalMinor: Number(total),
  }
}

export function buildLines(
  inputs: readonly LineItemInput[],
  taxMode: TaxMode,
  newId: () => string,
): { lines: LineItem[]; totals: DocumentTotals } {
  const totals: DocumentTotals = { subtotalMinor: 0, discountMinor: 0, taxMinor: 0, totalMinor: 0 }
  const lines = inputs.map((input, position) => {
    const line = computeLine(input, taxMode)
    totals.subtotalMinor += line.subtotalMinor
    totals.discountMinor += line.discountMinor
    totals.taxMinor += line.taxMinor
    totals.totalMinor += line.totalMinor
    return { ...input, id: newId(), position, ...line }
  })
  if (!Number.isSafeInteger(totals.totalMinor) || !Number.isSafeInteger(totals.subtotalMinor))
    throw new RangeError('COMMERCE_TOTAL_OVERFLOW')
  return { lines, totals }
}

/** Monthly recurring revenue of a subscription, from its pre-tax net, in minor units. */
export function monthlyRecurringMinor(subscription: CustomerSubscription): number {
  if (subscription.status !== 'active') return 0
  const net =
    subscription.totals.subtotalMinor -
    subscription.totals.discountMinor -
    (subscription.taxMode === 'inclusive' ? subscription.totals.taxMinor : 0)
  const months = { month: 1, quarter: 3, year: 12 }[subscription.interval]
  return Math.round(net / months)
}

/** `YYYY-MM-DD` of the next billing period, clamped to the month end (31 Jan → 28/29 Feb). */
export function addInterval(date: string, interval: BillingInterval): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number]
  const months = { month: 1, quarter: 3, year: 12 }[interval]
  const target = new Date(Date.UTC(y, m - 1 + months, 1))
  const lastDay = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate()
  target.setUTCDate(Math.min(d, lastDay))
  return target.toISOString().slice(0, 10)
}

const DAY = /^\d{4}-\d{2}-\d{2}$/
export function isCalendarDate(value: string): boolean {
  if (!DAY.test(value)) return false
  const parsed = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

/** A sent quote past its `validUntil` reads as expired; the stored status stays `sent`. */
export function effectiveQuoteStatus(quote: Quote, today: string): QuoteStatus {
  return quote.status === 'sent' && quote.validUntil !== null && quote.validUntil < today
    ? 'expired'
    : quote.status
}

export function invoiceBalanceMinor(invoice: Invoice): number {
  if (invoice.status === 'draft' || invoice.status === 'void') return 0
  return invoice.totals.totalMinor - invoice.paidMinor + invoice.refundedMinor
}

export function isInvoiceOverdue(invoice: Invoice, today: string): boolean {
  return (
    (invoice.status === 'issued' || invoice.status === 'partially_paid') &&
    invoice.dueDate !== null &&
    invoice.dueDate < today &&
    invoiceBalanceMinor(invoice) > 0
  )
}

/** Paid status follows the recorded money: net paid against the invoice total. */
export function invoiceStatusForPayments(invoice: Invoice): InvoiceStatus {
  if (invoice.status === 'draft' || invoice.status === 'void') return invoice.status
  const net = invoice.paidMinor - invoice.refundedMinor
  if (net <= 0) return 'issued'
  return net >= invoice.totals.totalMinor ? 'paid' : 'partially_paid'
}

export type QuoteAction = 'edit' | 'send' | 'accept' | 'decline' | 'invoice'
export type InvoiceAction = 'edit' | 'issue' | 'void' | 'pay' | 'refund'

/** Which stored statuses each action starts from; anything else is `INVALID_STATE`. */
export const QUOTE_TRANSITIONS: Readonly<Record<QuoteAction, readonly QuoteStatus[]>> = {
  edit: ['draft'],
  send: ['draft'],
  accept: ['sent'],
  decline: ['sent'],
  invoice: ['accepted'],
}

export const INVOICE_TRANSITIONS: Readonly<Record<InvoiceAction, readonly InvoiceStatus[]>> = {
  edit: ['draft'],
  issue: ['draft'],
  // A paid invoice is voided only after its payments are refunded or voided.
  void: ['draft', 'issued'],
  pay: ['issued', 'partially_paid'],
  refund: ['partially_paid', 'paid'],
}
