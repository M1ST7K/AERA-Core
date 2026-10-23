/**
 * Customer commerce: the workspace's own products, quotes, invoices, payments and
 * subscriptions. This book is not AERA SaaS billing (plan, trial, past-due, checkout).
 * Revenue types stay separate. Money is integer minor units. Unknown amounts stay null.
 */

export const CUSTOMER_COMMERCE_CONTRACT = 'customer-commerce.v1' as const

export const CUSTOMER_PAYMENT_STATES = [
  'draft',
  'issued',
  'pending',
  'succeeded',
  'failed',
  'refunded',
  'void',
] as const
export type CustomerPaymentState = (typeof CUSTOMER_PAYMENT_STATES)[number]

export const CUSTOMER_QUOTE_STATUSES = [
  'draft',
  'pending_approval',
  'approved',
  'rejected',
  'accepted',
  'invoiced',
  'void',
] as const
export type CustomerQuoteStatus = (typeof CUSTOMER_QUOTE_STATUSES)[number]

export const CUSTOMER_INVOICE_STATUSES = ['draft', 'issued', 'paid', 'void'] as const
export type CustomerInvoiceStatus = (typeof CUSTOMER_INVOICE_STATUSES)[number]

export const CUSTOMER_SUBSCRIPTION_INTERVALS = ['day', 'week', 'month', 'year'] as const
export type CustomerSubscriptionInterval = (typeof CUSTOMER_SUBSCRIPTION_INTERVALS)[number]

export const CUSTOMER_SUBSCRIPTION_STATUSES = [
  'draft',
  'active',
  'past_due',
  'canceled',
  'expired',
] as const
export type CustomerSubscriptionStatus = (typeof CUSTOMER_SUBSCRIPTION_STATUSES)[number]

export const CATALOG_VALUE_TYPES = ['text', 'integer', 'boolean'] as const
export type CatalogValueType = (typeof CATALOG_VALUE_TYPES)[number]

export const COMMERCE_ERROR_CODES = [
  'VALIDATION',
  'NOT_FOUND',
  'CONFLICT',
  'CONFIRMATION_REQUIRED',
  'IDEMPOTENCY_CONFLICT',
  'PROVIDER_NOT_CONFIGURED',
  'ILLEGAL_TRANSITION',
  'SUBJECT_REJECTED',
] as const
export type CommerceErrorCode = (typeof COMMERCE_ERROR_CODES)[number]

export class CustomerCommerceError extends Error {
  constructor(readonly code: CommerceErrorCode) {
    super(code)
    this.name = 'CustomerCommerceError'
  }
}

const CURRENCY = /^[A-Z]{3}$/
const REF_TOKEN = /^[A-Za-z0-9_-]{1,64}$/
const FIELD_KEY = /^[a-z][a-z0-9_]{0,40}$/
const DOCUMENT_HASH = /^[a-f0-9]{64}$/
const EMAIL = /^[^\s@]+@[^\s@]+$/

export type TypedRef = { type: string; id: string }

export type CatalogField = {
  id: string
  key: string
  label: string
  valueType: CatalogValueType
  required: boolean
  createdAt: string
  updatedAt: string
}

export type ProductRecord = {
  id: string
  name: string
  sku: string | null
  amountMinor: number
  currency: string
  active: boolean
  customFields: Record<string, string | number | boolean | null>
  createdAt: string
  updatedAt: string
}

export type LineItemRecord = {
  id: string
  ownerType: 'quote' | 'invoice'
  ownerId: string
  productId: string | null
  description: string
  quantity: number
  unitAmountMinor: number
  amountMinor: number
  currency: string
  position: number
  createdAt: string
  updatedAt: string
}

export type QuoteRecord = {
  id: string
  status: CustomerQuoteStatus
  customerRef: TypedRef | null
  dealRef: TypedRef | null
  customerName: string | null
  customerEmail: string | null
  currency: string
  /** Typed EXPECTED_REVENUE figure for this quote. Never a blend of other revenue types. */
  expectedAmountMinor: number | null
  expectedRevenueType: 'EXPECTED_REVENUE'
  decisionNote: string | null
  decidedBy: string | null
  decidedAt: string | null
  acceptance: { actor: string; at: string; documentHash: string } | null
  createdAt: string
  updatedAt: string
}

export type InvoiceRecord = {
  id: string
  quoteId: string | null
  status: CustomerInvoiceStatus
  customerRef: TypedRef | null
  customerName: string | null
  customerEmail: string | null
  currency: string
  amountMinor: number | null
  issuedAt: string | null
  dueAt: string | null
  createdAt: string
  updatedAt: string
}

export type PaymentRecord = {
  id: string
  invoiceId: string | null
  state: CustomerPaymentState
  amountMinor: number
  currency: string
  origin: 'unspecified' | 'manual' | 'provider_event'
  /** True only when a person explicitly recorded the payment. Never implied. */
  manual: boolean
  providerEventId: string | null
  revenueType: 'VERIFIED_PAID_REVENUE' | 'REFUNDED_REVENUE' | null
  createdAt: string
  updatedAt: string
}

export type SubscriptionRecord = {
  id: string
  /** Always the workspace's customer. AERA plan subjects are rejected. */
  subject: 'customer'
  customerRef: TypedRef | null
  customerName: string | null
  amountMinor: number
  currency: string
  interval: CustomerSubscriptionInterval
  status: CustomerSubscriptionStatus
  periodStart: string
  periodEnd: string
  createdAt: string
  updatedAt: string
}

export type PaymentLinkRecord = {
  id: string
  invoiceId: string
  status: 'provider_not_configured' | 'paid'
  providerConfigured: false
  amountMinor: number | null
  currency: string
  paymentId: string | null
  createdAt: string
  updatedAt: string
}

export type BuyerTokenRecord = {
  id: string
  tokenHash: string
  customerRef: TypedRef
  expiresAt: string
  revokedAt: string | null
  createdAt: string
}

export type ProviderEventRecord = {
  id: string
  paymentId: string
  externalEventId: string
  outcome: 'succeeded' | 'failed'
  receivedAt: string
}

export type IdempotencyRecord = {
  scope: string
  key: string
  requestHash: string
  statusCode: number
  response: unknown
  createdAt: string
}

export type CommerceAudit = {
  id: string
  actorId: string
  action: 'customer_commerce_changed'
  targetType: string
  targetId: string
  at: string
  details: Record<string, string | number | boolean | null>
}

export type CommerceSnapshot = {
  catalogFields: CatalogField[]
  products: ProductRecord[]
  lineItems: LineItemRecord[]
  quotes: QuoteRecord[]
  invoices: InvoiceRecord[]
  payments: PaymentRecord[]
  subscriptions: SubscriptionRecord[]
  paymentLinks: PaymentLinkRecord[]
  buyerTokens: BuyerTokenRecord[]
  providerEvents: ProviderEventRecord[]
  idempotency: IdempotencyRecord[]
  audit: CommerceAudit[]
}

export function emptyCommerceSnapshot(): CommerceSnapshot {
  return {
    catalogFields: [],
    products: [],
    lineItems: [],
    quotes: [],
    invoices: [],
    payments: [],
    subscriptions: [],
    paymentLinks: [],
    buyerTokens: [],
    providerEvents: [],
    idempotency: [],
    audit: [],
  }
}

export type CommerceResult<T> = {
  snapshot: CommerceSnapshot
  statusCode: number
  body: T
  replayed: boolean
}

export type PageQuery = {
  limit: number
  cursor: string | null
  sort: 'createdAt' | 'amountMinor'
  direction: 'asc' | 'desc'
  status: string | null
  currency: string | null
  q: string | null
}

export type CommercePage<T> = { items: T[]; nextCursor: string | null }

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

function fail(code: CommerceErrorCode): never {
  throw new CustomerCommerceError(code)
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

const isIso = (value: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return false
  return !Number.isNaN(Date.parse(value))
}

const money = (value: unknown, field: string): number => {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > 1_000_000_000_000
  )
    fail('VALIDATION')
  void field
  return value
}

const currencyOf = (value: unknown): string => {
  if (typeof value !== 'string' || !CURRENCY.test(value)) fail('VALIDATION')
  return value
}

const textOf = (value: unknown, max: number): string => {
  if (typeof value !== 'string') fail('VALIDATION')
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > max) fail('VALIDATION')
  return trimmed
}

const optionalText = (value: unknown, max: number): string | null => {
  if (value === null || value === undefined || value === '') return null
  return textOf(value, max)
}

const optionalEmail = (value: unknown): string | null => {
  if (value === null || value === undefined || value === '') return null
  if (typeof value !== 'string' || value.length > 200 || !EMAIL.test(value)) fail('VALIDATION')
  return value
}

export function parseTypedRef(value: unknown): TypedRef | null {
  if (value === null || value === undefined) return null
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('VALIDATION')
  const body = value as Record<string, unknown>
  if (typeof body['type'] !== 'string' || !REF_TOKEN.test(body['type'])) fail('VALIDATION')
  if (typeof body['id'] !== 'string' || !REF_TOKEN.test(body['id'])) fail('VALIDATION')
  return { type: body['type'], id: body['id'] }
}

const requireConfirm = (confirm: unknown) => {
  if (confirm !== true) fail('CONFIRMATION_REQUIRED')
}

const audit = (
  snapshot: CommerceSnapshot,
  input: {
    id: string
    actorId: string
    targetType: string
    targetId: string
    at: string
    operation: string
    extra?: Record<string, string | number | boolean | null>
  },
) => {
  snapshot.audit.push({
    id: input.id,
    actorId: input.actorId,
    action: 'customer_commerce_changed',
    targetType: input.targetType,
    targetId: input.targetId,
    at: input.at,
    details: { operation: input.operation, ...(input.extra ?? {}) },
  })
}

export function replayOrRun<T>(
  snapshot: CommerceSnapshot,
  input: { scope: string; key: string; requestHash: string; now: string },
  run: (snapshot: CommerceSnapshot) => { snapshot: CommerceSnapshot; statusCode: number; body: T },
): CommerceResult<T> {
  if (!input.key || input.key.length > 128) fail('VALIDATION')
  const existing = snapshot.idempotency.find(
    (row) => row.scope === input.scope && row.key === input.key,
  )
  if (existing) {
    if (existing.requestHash !== input.requestHash) fail('IDEMPOTENCY_CONFLICT')
    return {
      snapshot,
      statusCode: existing.statusCode,
      body: existing.response as T,
      replayed: true,
    }
  }
  const result = run(clone(snapshot))
  result.snapshot.idempotency.push({
    scope: input.scope,
    key: input.key,
    requestHash: input.requestHash,
    statusCode: result.statusCode,
    response: clone(result.body),
    createdAt: input.now,
  })
  return { ...result, replayed: false }
}

const findQuote = (snapshot: CommerceSnapshot, id: string): QuoteRecord => {
  const quote = snapshot.quotes.find((row) => row.id === id)
  if (!quote) fail('NOT_FOUND')
  return quote
}

const findInvoice = (snapshot: CommerceSnapshot, id: string): InvoiceRecord => {
  const invoice = snapshot.invoices.find((row) => row.id === id)
  if (!invoice) fail('NOT_FOUND')
  return invoice
}

const findPayment = (snapshot: CommerceSnapshot, id: string): PaymentRecord => {
  const payment = snapshot.payments.find((row) => row.id === id)
  if (!payment) fail('NOT_FOUND')
  return payment
}

const linesFor = (snapshot: CommerceSnapshot, ownerType: 'quote' | 'invoice', ownerId: string) =>
  snapshot.lineItems
    .filter((row) => row.ownerType === ownerType && row.ownerId === ownerId)
    .sort((a, b) => a.position - b.position)

const sumLines = (rows: readonly LineItemRecord[]): number | null => {
  if (rows.length === 0) return null
  const total = rows.reduce((sum, row) => sum + row.amountMinor, 0)
  if (!Number.isSafeInteger(total)) fail('VALIDATION')
  return total
}

const syncQuoteExpected = (snapshot: CommerceSnapshot, quote: QuoteRecord, now: string) => {
  quote.expectedAmountMinor = sumLines(linesFor(snapshot, 'quote', quote.id))
  quote.expectedRevenueType = 'EXPECTED_REVENUE'
  quote.updatedAt = now
}

const succeededSum = (snapshot: CommerceSnapshot, invoiceId: string, currency: string): number =>
  snapshot.payments
    .filter(
      (row) =>
        row.invoiceId === invoiceId &&
        row.currency === currency &&
        row.state === 'succeeded' &&
        row.revenueType === 'VERIFIED_PAID_REVENUE',
    )
    .reduce((sum, row) => sum + row.amountMinor, 0)

const syncInvoiceStatus = (snapshot: CommerceSnapshot, invoice: InvoiceRecord, now: string) => {
  if (invoice.status === 'draft' || invoice.status === 'void') return
  const lines = linesFor(snapshot, 'invoice', invoice.id)
  invoice.amountMinor = sumLines(lines)
  if (invoice.amountMinor === null) {
    invoice.status = 'issued'
  } else {
    const paid = succeededSum(snapshot, invoice.id, invoice.currency)
    invoice.status = paid === invoice.amountMinor ? 'paid' : 'issued'
  }
  invoice.updatedAt = now
}

const syncLinks = (snapshot: CommerceSnapshot, invoiceId: string, now: string) => {
  const succeeded = snapshot.payments.find(
    (row) =>
      row.invoiceId === invoiceId &&
      row.state === 'succeeded' &&
      (row.manual || row.providerEventId !== null),
  )
  for (const link of snapshot.paymentLinks) {
    if (link.invoiceId !== invoiceId) continue
    if (succeeded) {
      link.status = 'paid'
      link.paymentId = succeeded.id
    } else {
      link.status = 'provider_not_configured'
      link.paymentId = null
    }
    link.providerConfigured = false
    link.updatedAt = now
  }
}

const customFieldsOf = (
  snapshot: CommerceSnapshot,
  value: unknown,
): Record<string, string | number | boolean | null> => {
  if (value === undefined) value = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('VALIDATION')
  const input = value as Record<string, unknown>
  const known = new Map(snapshot.catalogFields.map((field) => [field.key, field]))
  for (const key of Object.keys(input)) {
    if (!known.has(key)) fail('VALIDATION')
  }
  const stored: Record<string, string | number | boolean | null> = {}
  for (const field of snapshot.catalogFields) {
    const raw = input[field.key]
    if (raw === undefined || raw === null) {
      if (field.required) fail('VALIDATION')
      if (raw === null) stored[field.key] = null
      continue
    }
    if (field.valueType === 'text') {
      if (typeof raw !== 'string' || raw.length > 500) fail('VALIDATION')
      stored[field.key] = raw
    } else if (field.valueType === 'integer') {
      if (typeof raw !== 'number' || !Number.isInteger(raw)) fail('VALIDATION')
      stored[field.key] = raw
    } else if (typeof raw !== 'boolean') fail('VALIDATION')
    else stored[field.key] = raw
  }
  return stored
}

export type LineDraft = {
  id: string
  productId: string | null
  description: string | null
  quantity: number
  unitAmountMinor: number
}

const lineFromDraft = (
  snapshot: CommerceSnapshot,
  draft: LineDraft,
  ownerType: 'quote' | 'invoice',
  ownerId: string,
  currency: string,
  position: number,
  now: string,
): LineItemRecord => {
  if (!Number.isInteger(draft.quantity) || draft.quantity < 1 || draft.quantity > 1_000_000)
    fail('VALIDATION')
  const unitAmountMinor = money(draft.unitAmountMinor, 'unitAmountMinor')
  const amountMinor = draft.quantity * unitAmountMinor
  if (!Number.isSafeInteger(amountMinor)) fail('VALIDATION')
  let description = draft.description
  if (draft.productId) {
    const product = snapshot.products.find((row) => row.id === draft.productId)
    if (!product || product.currency !== currency) fail('VALIDATION')
    description = description ?? product.name
  }
  if (!description) fail('VALIDATION')
  return {
    id: draft.id,
    ownerType,
    ownerId,
    productId: draft.productId,
    description: textOf(description, 300),
    quantity: draft.quantity,
    unitAmountMinor,
    amountMinor,
    currency,
    position,
    createdAt: now,
    updatedAt: now,
  }
}

export function addCatalogField(
  snapshot: CommerceSnapshot,
  input: {
    id: string
    key: string
    label: string
    valueType: string
    required: boolean
    now: string
    actorId: string
    auditId: string
  },
): CommerceResult<CatalogField> {
  const next = clone(snapshot)
  if (!FIELD_KEY.test(input.key)) fail('VALIDATION')
  if (!CATALOG_VALUE_TYPES.includes(input.valueType as CatalogValueType)) fail('VALIDATION')
  if (next.catalogFields.some((field) => field.key === input.key)) fail('CONFLICT')
  const field: CatalogField = {
    id: input.id,
    key: input.key,
    label: textOf(input.label, 80),
    valueType: input.valueType as CatalogValueType,
    required: input.required,
    createdAt: input.now,
    updatedAt: input.now,
  }
  next.catalogFields.push(field)
  audit(next, {
    id: input.auditId,
    actorId: input.actorId,
    targetType: 'catalog_field',
    targetId: field.id,
    at: input.now,
    operation: 'catalog_field.create',
  })
  return { snapshot: next, statusCode: 201, body: field, replayed: false }
}

export function addProduct(
  snapshot: CommerceSnapshot,
  input: {
    id: string
    name: string
    sku: string | null
    amountMinor: number
    currency: string
    active: boolean
    customFields: unknown
    now: string
    actorId: string
    auditId: string
  },
): CommerceResult<ProductRecord> {
  const next = clone(snapshot)
  const product: ProductRecord = {
    id: input.id,
    name: textOf(input.name, 200),
    sku: optionalText(input.sku, 64),
    amountMinor: money(input.amountMinor, 'amountMinor'),
    currency: currencyOf(input.currency),
    active: input.active,
    customFields: customFieldsOf(next, input.customFields),
    createdAt: input.now,
    updatedAt: input.now,
  }
  next.products.push(product)
  audit(next, {
    id: input.auditId,
    actorId: input.actorId,
    targetType: 'product',
    targetId: product.id,
    at: input.now,
    operation: 'product.create',
  })
  return { snapshot: next, statusCode: 201, body: product, replayed: false }
}

const parseLines = (value: unknown): LineDraft[] => {
  if (!Array.isArray(value) || value.length > 100) fail('VALIDATION')
  return value.map((row, index) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) fail('VALIDATION')
    const body = row as Record<string, unknown>
    const productId = body['productId']
    return {
      id: typeof body['id'] === 'string' ? body['id'] : `line_${index}`,
      productId: typeof productId === 'string' ? productId : null,
      description: typeof body['description'] === 'string' ? body['description'] : null,
      quantity: typeof body['quantity'] === 'number' ? body['quantity'] : Number.NaN,
      unitAmountMinor:
        typeof body['unitAmountMinor'] === 'number' ? body['unitAmountMinor'] : Number.NaN,
    }
  })
}

export function addQuote(
  snapshot: CommerceSnapshot,
  input: {
    id: string
    lines: LineDraft[]
    customerRef: TypedRef | null
    dealRef: TypedRef | null
    customerName: string | null
    customerEmail: string | null
    currency: string
    now: string
    actorId: string
    auditId: string
  },
): CommerceResult<QuoteRecord> {
  const next = clone(snapshot)
  const quote: QuoteRecord = {
    id: input.id,
    status: 'draft',
    customerRef: input.customerRef,
    dealRef: input.dealRef,
    customerName: optionalText(input.customerName, 200),
    customerEmail: optionalEmail(input.customerEmail),
    currency: currencyOf(input.currency),
    expectedAmountMinor: null,
    expectedRevenueType: 'EXPECTED_REVENUE',
    decisionNote: null,
    decidedBy: null,
    decidedAt: null,
    acceptance: null,
    createdAt: input.now,
    updatedAt: input.now,
  }
  next.quotes.push(quote)
  input.lines.forEach((draft, position) => {
    next.lineItems.push(
      lineFromDraft(next, draft, 'quote', quote.id, quote.currency, position, input.now),
    )
  })
  syncQuoteExpected(next, quote, input.now)
  audit(next, {
    id: input.auditId,
    actorId: input.actorId,
    targetType: 'quote',
    targetId: quote.id,
    at: input.now,
    operation: 'quote.create',
    extra: { expectedAmountMinor: quote.expectedAmountMinor },
  })
  return { snapshot: next, statusCode: 201, body: publicQuote(next, quote), replayed: false }
}

const publicQuote = (snapshot: CommerceSnapshot, quote: QuoteRecord) => ({
  ...quote,
  lineItems: linesFor(snapshot, 'quote', quote.id),
})

const publicInvoice = (snapshot: CommerceSnapshot, invoice: InvoiceRecord) => ({
  ...invoice,
  lineItems: linesFor(snapshot, 'invoice', invoice.id),
})

export function decideQuote(
  snapshot: CommerceSnapshot,
  input: {
    quoteId: string
    action: 'request' | 'approve' | 'reject'
    note: string | null
    now: string
    actorId: string
    auditId: string
  },
): CommerceResult<QuoteRecord> {
  const next = clone(snapshot)
  const quote = findQuote(next, input.quoteId)
  const from = quote.status
  if (input.action === 'request' && from !== 'draft') fail('ILLEGAL_TRANSITION')
  if ((input.action === 'approve' || input.action === 'reject') && from !== 'pending_approval')
    fail('ILLEGAL_TRANSITION')
  quote.status =
    input.action === 'request'
      ? 'pending_approval'
      : input.action === 'approve'
        ? 'approved'
        : 'rejected'
  quote.decisionNote = optionalText(input.note, 500)
  quote.decidedBy = input.action === 'request' ? null : input.actorId
  quote.decidedAt = input.action === 'request' ? null : input.now
  quote.updatedAt = input.now
  audit(next, {
    id: input.auditId,
    actorId: input.actorId,
    targetType: 'quote',
    targetId: quote.id,
    at: input.now,
    operation: `quote.${input.action}`,
    extra: { from, to: quote.status },
  })
  return { snapshot: next, statusCode: 200, body: publicQuote(next, quote), replayed: false }
}

export function acceptQuote(
  snapshot: CommerceSnapshot,
  input: {
    quoteId: string
    actor: string
    documentHash: string
    confirm: unknown
    customerRef: TypedRef | null
    now: string
    actorId: string
    auditId: string
  },
): CommerceResult<QuoteRecord> {
  requireConfirm(input.confirm)
  if (!DOCUMENT_HASH.test(input.documentHash)) fail('VALIDATION')
  const next = clone(snapshot)
  const quote = findQuote(next, input.quoteId)
  if (quote.status !== 'approved') fail('ILLEGAL_TRANSITION')
  if (input.customerRef) {
    if (
      !quote.customerRef ||
      quote.customerRef.type !== input.customerRef.type ||
      quote.customerRef.id !== input.customerRef.id
    )
      fail('NOT_FOUND')
  }
  quote.status = 'accepted'
  quote.acceptance = {
    actor: textOf(input.actor, 200),
    at: input.now,
    documentHash: input.documentHash,
  }
  quote.updatedAt = input.now
  audit(next, {
    id: input.auditId,
    actorId: input.actorId,
    targetType: 'quote',
    targetId: quote.id,
    at: input.now,
    operation: 'quote.accept',
    extra: { documentHash: input.documentHash, actor: quote.acceptance.actor },
  })
  return { snapshot: next, statusCode: 200, body: publicQuote(next, quote), replayed: false }
}

export function addInvoiceFromQuote(
  snapshot: CommerceSnapshot,
  input: {
    id: string
    quoteId: string
    dueAt: string | null
    now: string
    actorId: string
    auditId: string
  },
): CommerceResult<InvoiceRecord> {
  const next = clone(snapshot)
  const quote = findQuote(next, input.quoteId)
  if (quote.status !== 'approved' && quote.status !== 'accepted') fail('ILLEGAL_TRANSITION')
  if (next.invoices.some((row) => row.quoteId === quote.id && row.status !== 'void'))
    fail('CONFLICT')
  const source = linesFor(next, 'quote', quote.id)
  if (source.length === 0) fail('VALIDATION')
  const invoice: InvoiceRecord = {
    id: input.id,
    quoteId: quote.id,
    status: 'issued',
    customerRef: quote.customerRef,
    customerName: quote.customerName,
    customerEmail: quote.customerEmail,
    currency: quote.currency,
    amountMinor: null,
    issuedAt: input.now,
    dueAt: input.dueAt && isIso(input.dueAt) ? input.dueAt : null,
    createdAt: input.now,
    updatedAt: input.now,
  }
  if (input.dueAt && !invoice.dueAt) fail('VALIDATION')
  next.invoices.push(invoice)
  source.forEach((line, position) => {
    next.lineItems.push({
      ...clone(line),
      id: `${invoice.id}_line_${position}`,
      ownerType: 'invoice',
      ownerId: invoice.id,
      position,
      createdAt: input.now,
      updatedAt: input.now,
    })
  })
  quote.status = 'invoiced'
  quote.updatedAt = input.now
  syncInvoiceStatus(next, invoice, input.now)
  audit(next, {
    id: input.auditId,
    actorId: input.actorId,
    targetType: 'invoice',
    targetId: invoice.id,
    at: input.now,
    operation: 'invoice.create_from_quote',
    extra: { quoteId: quote.id, amountMinor: invoice.amountMinor },
  })
  return { snapshot: next, statusCode: 201, body: publicInvoice(next, invoice), replayed: false }
}

export function addInvoice(
  snapshot: CommerceSnapshot,
  input: {
    id: string
    lines: LineDraft[]
    customerRef: TypedRef | null
    customerName: string | null
    customerEmail: string | null
    currency: string
    dueAt: string | null
    now: string
    actorId: string
    auditId: string
  },
): CommerceResult<InvoiceRecord> {
  const next = clone(snapshot)
  if (input.dueAt && !isIso(input.dueAt)) fail('VALIDATION')
  const invoice: InvoiceRecord = {
    id: input.id,
    quoteId: null,
    status: 'issued',
    customerRef: input.customerRef,
    customerName: optionalText(input.customerName, 200),
    customerEmail: optionalEmail(input.customerEmail),
    currency: currencyOf(input.currency),
    amountMinor: null,
    issuedAt: input.now,
    dueAt: input.dueAt,
    createdAt: input.now,
    updatedAt: input.now,
  }
  next.invoices.push(invoice)
  if (input.lines.length === 0) fail('VALIDATION')
  input.lines.forEach((draft, position) => {
    next.lineItems.push(
      lineFromDraft(next, draft, 'invoice', invoice.id, invoice.currency, position, input.now),
    )
  })
  syncInvoiceStatus(next, invoice, input.now)
  audit(next, {
    id: input.auditId,
    actorId: input.actorId,
    targetType: 'invoice',
    targetId: invoice.id,
    at: input.now,
    operation: 'invoice.create',
    extra: { amountMinor: invoice.amountMinor },
  })
  return { snapshot: next, statusCode: 201, body: publicInvoice(next, invoice), replayed: false }
}

export function addPayment(
  snapshot: CommerceSnapshot,
  input: {
    id: string
    invoiceId: string | null
    amountMinor: number
    currency: string
    now: string
    actorId: string
    auditId: string
  },
): CommerceResult<PaymentRecord> {
  const next = clone(snapshot)
  if (input.invoiceId) {
    const invoice = findInvoice(next, input.invoiceId)
    if (invoice.status === 'void' || invoice.currency !== currencyOf(input.currency))
      fail('VALIDATION')
  }
  const payment: PaymentRecord = {
    id: input.id,
    invoiceId: input.invoiceId,
    state: 'draft',
    amountMinor: money(input.amountMinor, 'amountMinor'),
    currency: currencyOf(input.currency),
    origin: 'unspecified',
    manual: false,
    providerEventId: null,
    revenueType: null,
    createdAt: input.now,
    updatedAt: input.now,
  }
  if (payment.amountMinor < 1) fail('VALIDATION')
  next.payments.push(payment)
  audit(next, {
    id: input.auditId,
    actorId: input.actorId,
    targetType: 'payment',
    targetId: payment.id,
    at: input.now,
    operation: 'payment.create',
  })
  return { snapshot: next, statusCode: 201, body: payment, replayed: false }
}

export type PaymentAction =
  | { action: 'issue' }
  | { action: 'mark_pending' }
  | { action: 'fail' }
  | { action: 'record_manual_success'; confirm: unknown }
  | {
      action: 'record_provider_event'
      eventId: string
      outcome: 'succeeded' | 'failed'
      eventRowId: string
    }
  | { action: 'refund'; confirm: unknown }
  | { action: 'void'; confirm: unknown }

export function transitionPayment(
  snapshot: CommerceSnapshot,
  input: {
    paymentId: string
    command: PaymentAction
    now: string
    actorId: string
    auditId: string
  },
): CommerceResult<PaymentRecord> {
  const next = clone(snapshot)
  const payment = findPayment(next, input.paymentId)
  const from = payment.state
  const command = input.command
  const move = (state: CustomerPaymentState) => {
    payment.state = state
    payment.updatedAt = input.now
  }
  if (command.action === 'issue') {
    if (from !== 'draft') fail('ILLEGAL_TRANSITION')
    move('issued')
  } else if (command.action === 'mark_pending') {
    if (from !== 'issued') fail('ILLEGAL_TRANSITION')
    move('pending')
  } else if (command.action === 'fail') {
    if (from !== 'issued' && from !== 'pending') fail('ILLEGAL_TRANSITION')
    move('failed')
    payment.revenueType = null
  } else if (command.action === 'record_manual_success') {
    requireConfirm(command.confirm)
    if (from !== 'issued' && from !== 'pending') fail('ILLEGAL_TRANSITION')
    move('succeeded')
    payment.origin = 'manual'
    payment.manual = true
    payment.revenueType = 'VERIFIED_PAID_REVENUE'
  } else if (command.action === 'record_provider_event') {
    if (from !== 'issued' && from !== 'pending') fail('ILLEGAL_TRANSITION')
    if (!REF_TOKEN.test(command.eventId)) fail('VALIDATION')
    const duplicate = next.providerEvents.find((row) => row.externalEventId === command.eventId)
    if (duplicate && (duplicate.paymentId !== payment.id || duplicate.outcome !== command.outcome))
      fail('CONFLICT')
    if (!duplicate) {
      next.providerEvents.push({
        id: command.eventRowId,
        paymentId: payment.id,
        externalEventId: command.eventId,
        outcome: command.outcome,
        receivedAt: input.now,
      })
    }
    move(command.outcome === 'succeeded' ? 'succeeded' : 'failed')
    payment.origin = 'provider_event'
    payment.manual = false
    payment.providerEventId = command.eventId
    payment.revenueType = command.outcome === 'succeeded' ? 'VERIFIED_PAID_REVENUE' : null
  } else if (command.action === 'refund') {
    requireConfirm(command.confirm)
    if (from !== 'succeeded') fail('ILLEGAL_TRANSITION')
    move('refunded')
    payment.revenueType = 'REFUNDED_REVENUE'
  } else if (command.action === 'void') {
    requireConfirm(command.confirm)
    if (from !== 'draft' && from !== 'issued' && from !== 'pending' && from !== 'failed')
      fail('ILLEGAL_TRANSITION')
    move('void')
    payment.revenueType = null
  } else fail('ILLEGAL_TRANSITION')

  if (payment.invoiceId) {
    const invoice = next.invoices.find((row) => row.id === payment.invoiceId)
    if (invoice) syncInvoiceStatus(next, invoice, input.now)
    syncLinks(next, payment.invoiceId, input.now)
  }
  audit(next, {
    id: input.auditId,
    actorId: input.actorId,
    targetType: 'payment',
    targetId: payment.id,
    at: input.now,
    operation: `payment.${command.action}`,
    extra: {
      from,
      to: payment.state,
      manual: payment.manual,
      origin: payment.origin,
      revenueType: payment.revenueType,
    },
  })
  return { snapshot: next, statusCode: 200, body: payment, replayed: false }
}

export function addSubscription(
  snapshot: CommerceSnapshot,
  input: {
    id: string
    subject: unknown
    customerRef: TypedRef | null
    customerName: string | null
    amountMinor: number
    currency: string
    interval: string
    status: string
    periodStart: string
    periodEnd: string
    now: string
    actorId: string
    auditId: string
  },
): CommerceResult<SubscriptionRecord> {
  if (input.subject !== 'customer') fail('SUBJECT_REJECTED')
  if (!CUSTOMER_SUBSCRIPTION_INTERVALS.includes(input.interval as CustomerSubscriptionInterval))
    fail('VALIDATION')
  if (!CUSTOMER_SUBSCRIPTION_STATUSES.includes(input.status as CustomerSubscriptionStatus))
    fail('VALIDATION')
  if (!isIso(input.periodStart) || !isIso(input.periodEnd) || input.periodEnd <= input.periodStart)
    fail('VALIDATION')
  const next = clone(snapshot)
  const row: SubscriptionRecord = {
    id: input.id,
    subject: 'customer',
    customerRef: input.customerRef,
    customerName: optionalText(input.customerName, 200),
    amountMinor: money(input.amountMinor, 'amountMinor'),
    currency: currencyOf(input.currency),
    interval: input.interval as CustomerSubscriptionInterval,
    status: input.status as CustomerSubscriptionStatus,
    periodStart: input.periodStart,
    periodEnd: input.periodEnd,
    createdAt: input.now,
    updatedAt: input.now,
  }
  if (row.amountMinor < 1) fail('VALIDATION')
  next.subscriptions.push(row)
  audit(next, {
    id: input.auditId,
    actorId: input.actorId,
    targetType: 'customer_subscription',
    targetId: row.id,
    at: input.now,
    operation: 'subscription.create',
    extra: { subject: 'customer' },
  })
  return { snapshot: next, statusCode: 201, body: row, replayed: false }
}

export function addPaymentLink(
  snapshot: CommerceSnapshot,
  input: { id: string; invoiceId: string; now: string; actorId: string; auditId: string },
): CommerceResult<PaymentLinkRecord> {
  const next = clone(snapshot)
  const invoice = findInvoice(next, input.invoiceId)
  if (invoice.status === 'void' || invoice.status === 'draft') fail('VALIDATION')
  const link: PaymentLinkRecord = {
    id: input.id,
    invoiceId: invoice.id,
    status: 'provider_not_configured',
    providerConfigured: false,
    amountMinor: invoice.amountMinor,
    currency: invoice.currency,
    paymentId: null,
    createdAt: input.now,
    updatedAt: input.now,
  }
  next.paymentLinks.push(link)
  syncLinks(next, invoice.id, input.now)
  audit(next, {
    id: input.auditId,
    actorId: input.actorId,
    targetType: 'payment_link',
    targetId: link.id,
    at: input.now,
    operation: 'payment_link.create',
    extra: { providerConfigured: false },
  })
  return { snapshot: next, statusCode: 201, body: link, replayed: false }
}

/** A link never becomes paid because someone called complete. No acquirer is invented. */
export function completePaymentLink(): never {
  throw new CustomerCommerceError('PROVIDER_NOT_CONFIGURED')
}

export function addBuyerToken(
  snapshot: CommerceSnapshot,
  input: {
    id: string
    tokenHash: string
    customerRef: TypedRef
    expiresAt: string
    now: string
    actorId: string
    auditId: string
  },
): CommerceResult<{ id: string; expiresAt: string; customerRef: TypedRef }> {
  if (!/^[a-f0-9]{64}$/.test(input.tokenHash) || !isIso(input.expiresAt)) fail('VALIDATION')
  const next = clone(snapshot)
  next.buyerTokens.push({
    id: input.id,
    tokenHash: input.tokenHash,
    customerRef: input.customerRef,
    expiresAt: input.expiresAt,
    revokedAt: null,
    createdAt: input.now,
  })
  const body = { id: input.id, expiresAt: input.expiresAt, customerRef: input.customerRef }
  audit(next, {
    id: input.auditId,
    actorId: input.actorId,
    targetType: 'buyer_token',
    targetId: input.id,
    at: input.now,
    operation: 'buyer_token.create',
    extra: { customerRefType: input.customerRef.type, customerRefId: input.customerRef.id },
  })
  return { snapshot: next, statusCode: 201, body, replayed: false }
}

export type BuyerPortal = {
  contract: typeof CUSTOMER_COMMERCE_CONTRACT
  workspaceBound: true
  customerRef: TypedRef
  quotes: Array<ReturnType<typeof publicQuote>>
  invoices: Array<ReturnType<typeof publicInvoice>>
  payments: Array<
    Pick<
      PaymentRecord,
      'id' | 'invoiceId' | 'state' | 'amountMinor' | 'currency' | 'manual' | 'revenueType'
    >
  >
}

const sameRef = (left: TypedRef | null, right: TypedRef) =>
  left !== null && left.type === right.type && left.id === right.id

export function readBuyerPortal(
  snapshot: CommerceSnapshot,
  input: { tokenHash: string; now: string },
): BuyerPortal {
  const token = snapshot.buyerTokens.find((row) => row.tokenHash === input.tokenHash)
  if (!token || token.revokedAt || token.expiresAt <= input.now) fail('NOT_FOUND')
  const visibleQuote = new Set(['approved', 'accepted', 'invoiced'])
  const quotes = snapshot.quotes
    .filter((row) => visibleQuote.has(row.status) && sameRef(row.customerRef, token.customerRef))
    .map((row) => publicQuote(snapshot, row))
  const invoices = snapshot.invoices
    .filter(
      (row) =>
        row.status !== 'draft' &&
        row.status !== 'void' &&
        sameRef(row.customerRef, token.customerRef),
    )
    .map((row) => publicInvoice(snapshot, row))
  const invoiceIds = new Set(invoices.map((row) => row.id))
  const payments = snapshot.payments
    .filter(
      (row) => row.invoiceId !== null && invoiceIds.has(row.invoiceId) && row.state !== 'draft',
    )
    .map((row) => ({
      id: row.id,
      invoiceId: row.invoiceId,
      state: row.state,
      amountMinor: row.amountMinor,
      currency: row.currency,
      manual: row.manual,
      revenueType: row.revenueType,
    }))
  return {
    contract: CUSTOMER_COMMERCE_CONTRACT,
    workspaceBound: true,
    customerRef: token.customerRef,
    quotes,
    invoices,
    payments,
  }
}

export type CommerceFigure = {
  revenueType:
    'EXPECTED_REVENUE' | 'COMMITTED_REVENUE' | 'VERIFIED_PAID_REVENUE' | 'REFUNDED_REVENUE'
  amountMinor: number | null
  availability: 'derived' | 'unavailable'
  recordIds: string[]
}

export type CommerceAnalytics = {
  contract: typeof CUSTOMER_COMMERCE_CONTRACT
  currency: string
  period: { start: string; end: string }
  generatedAt: string
  freshness: string | null
  partial: boolean
  excludedOtherCurrency: number
  incompleteRecordIds: string[]
  coverage: {
    quotesInPeriod: number
    quotesWithInvoice: number
    invoicesInPeriod: number
    invoicesWithSucceededPayment: number
    quoteInvoice: { numerator: number; denominator: number } | null
    invoicePayment: { numerator: number; denominator: number } | null
  }
  figures: {
    expected: CommerceFigure
    committed: CommerceFigure
    verifiedPaid: CommerceFigure
    refunded: CommerceFigure
  }
  drilldown: { quoteIds: string[]; invoiceIds: string[]; paymentIds: string[] }
}

const inPeriod = (at: string, start: string, end: string) => at >= start && at < end

const figure = (
  revenueType: CommerceFigure['revenueType'],
  ids: string[],
  amounts: Array<number | null>,
): CommerceFigure => {
  const known = amounts.filter((amount): amount is number => amount !== null)
  if (ids.length === 0 || known.length === 0)
    return { revenueType, amountMinor: null, availability: 'unavailable', recordIds: ids }
  return {
    revenueType,
    amountMinor: known.reduce((sum, amount) => sum + amount, 0),
    availability: 'derived',
    recordIds: ids,
  }
}

export function commerceAnalytics(
  snapshot: CommerceSnapshot,
  input: { currency: string; periodStart: string; periodEnd: string; generatedAt: string },
): CommerceAnalytics {
  const currency = currencyOf(input.currency)
  if (!isIso(input.periodStart) || !isIso(input.periodEnd) || input.periodEnd <= input.periodStart)
    fail('VALIDATION')
  const start = input.periodStart
  const end = input.periodEnd
  const quotes = snapshot.quotes.filter((row) => row.status !== 'void' && row.status !== 'rejected')
  const invoices = snapshot.invoices.filter(
    (row) => row.status !== 'void' && row.status !== 'draft',
  )
  const payments = snapshot.payments.filter((row) => row.state !== 'void' && row.state !== 'draft')
  const excludedOtherCurrency =
    quotes.filter((row) => inPeriod(row.createdAt, start, end) && row.currency !== currency)
      .length +
    invoices.filter((row) => inPeriod(row.createdAt, start, end) && row.currency !== currency)
      .length +
    payments.filter((row) => inPeriod(row.createdAt, start, end) && row.currency !== currency)
      .length
  const periodQuotes = quotes.filter(
    (row) => inPeriod(row.createdAt, start, end) && row.currency === currency,
  )
  const periodInvoices = invoices.filter(
    (row) => inPeriod(row.createdAt, start, end) && row.currency === currency,
  )
  const periodPayments = payments.filter(
    (row) => inPeriod(row.createdAt, start, end) && row.currency === currency,
  )
  const invoicedQuoteIds = new Set(
    snapshot.invoices
      .filter((row) => row.quoteId && row.status !== 'void')
      .map((row) => row.quoteId as string),
  )
  const quotesWithInvoice = periodQuotes.filter((row) => invoicedQuoteIds.has(row.id)).length
  const paidInvoiceIds = new Set(
    snapshot.payments
      .filter((row) => row.state === 'succeeded' && row.invoiceId)
      .map((row) => row.invoiceId as string),
  )
  const invoicesWithSucceededPayment = periodInvoices.filter((row) =>
    paidInvoiceIds.has(row.id),
  ).length
  const incompleteRecordIds = [
    ...periodQuotes.filter((row) => row.expectedAmountMinor === null).map((row) => row.id),
    ...periodInvoices.filter((row) => row.amountMinor === null).map((row) => row.id),
  ]
  const partialPayment = periodInvoices.some((invoice) => {
    if (invoice.amountMinor === null) return false
    const paid = succeededSum(snapshot, invoice.id, currency)
    return paid > 0 && paid !== invoice.amountMinor
  })
  const freshnessCandidates = [...periodQuotes, ...periodInvoices, ...periodPayments].map(
    (row) => row.updatedAt,
  )
  const expectedIds = periodQuotes.map((row) => row.id)
  const committedIds = periodInvoices
    .filter((row) => row.status === 'issued' || row.status === 'paid')
    .map((row) => row.id)
  const verifiedIds = periodPayments.filter((row) => row.state === 'succeeded').map((row) => row.id)
  const refundedIds = periodPayments.filter((row) => row.state === 'refunded').map((row) => row.id)
  return {
    contract: CUSTOMER_COMMERCE_CONTRACT,
    currency,
    period: { start, end },
    generatedAt: input.generatedAt,
    freshness: freshnessCandidates.sort().at(-1) ?? null,
    partial: excludedOtherCurrency > 0 || incompleteRecordIds.length > 0 || partialPayment,
    excludedOtherCurrency,
    incompleteRecordIds,
    coverage: {
      quotesInPeriod: periodQuotes.length,
      quotesWithInvoice,
      invoicesInPeriod: periodInvoices.length,
      invoicesWithSucceededPayment,
      quoteInvoice:
        periodQuotes.length === 0
          ? null
          : { numerator: quotesWithInvoice, denominator: periodQuotes.length },
      invoicePayment:
        periodInvoices.length === 0
          ? null
          : { numerator: invoicesWithSucceededPayment, denominator: periodInvoices.length },
    },
    figures: {
      expected: figure(
        'EXPECTED_REVENUE',
        expectedIds,
        periodQuotes.map((row) => row.expectedAmountMinor),
      ),
      committed: figure(
        'COMMITTED_REVENUE',
        committedIds,
        periodInvoices.map((row) => row.amountMinor),
      ),
      verifiedPaid: figure(
        'VERIFIED_PAID_REVENUE',
        verifiedIds,
        periodPayments.filter((row) => row.state === 'succeeded').map((row) => row.amountMinor),
      ),
      refunded: figure(
        'REFUNDED_REVENUE',
        refundedIds,
        periodPayments.filter((row) => row.state === 'refunded').map((row) => row.amountMinor),
      ),
    },
    drilldown: {
      quoteIds: expectedIds,
      invoiceIds: periodInvoices.map((row) => row.id),
      paymentIds: periodPayments.map((row) => row.id),
    },
  }
}

const encodeCursor = (value: string, id: string) => `${value}|${id}`

const decodeCursor = (cursor: string): { value: string; id: string } | null => {
  const split = cursor.lastIndexOf('|')
  if (split <= 0) return null
  return { value: cursor.slice(0, split), id: cursor.slice(split + 1) }
}

const amountOf = (row: object): number | null => {
  if ('amountMinor' in row) {
    const amount = (row as { amountMinor: number | null }).amountMinor
    return typeof amount === 'number' ? amount : null
  }
  if ('expectedAmountMinor' in row)
    return (row as { expectedAmountMinor: number | null }).expectedAmountMinor
  return null
}

const statusOf = (row: object): string | null => {
  if ('status' in row && typeof (row as { status: unknown }).status === 'string')
    return (row as { status: string }).status
  if ('state' in row && typeof (row as { state: unknown }).state === 'string')
    return (row as { state: string }).state
  return null
}

const currencyField = (row: object): string | null =>
  'currency' in row && typeof (row as { currency: unknown }).currency === 'string'
    ? (row as { currency: string }).currency
    : null

const haystack = (row: object): string => {
  const parts: string[] = []
  for (const key of ['name', 'sku', 'description', 'customerName', 'customerEmail'] as const) {
    if (key in row) {
      const value = (row as Record<string, unknown>)[key]
      if (typeof value === 'string') parts.push(value)
    }
  }
  return parts.join(' ').toLowerCase()
}

export function pageCommerce<T extends { id: string; createdAt: string }>(
  rows: readonly T[],
  query: PageQuery,
): CommercePage<T> {
  if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 100) fail('VALIDATION')
  const filtered = rows.filter((row) => {
    if (query.status && statusOf(row) !== query.status) return false
    if (query.currency && currencyField(row) !== query.currency) return false
    if (query.q && !haystack(row).includes(query.q.toLowerCase())) return false
    return true
  })
  const direction = query.direction === 'asc' ? 1 : -1
  const sorted = [...filtered].sort((left, right) => {
    const leftValue = query.sort === 'amountMinor' ? (amountOf(left) ?? -1) : left.createdAt
    const rightValue = query.sort === 'amountMinor' ? (amountOf(right) ?? -1) : right.createdAt
    if (leftValue < rightValue) return -1 * direction
    if (leftValue > rightValue) return 1 * direction
    if (left.id < right.id) return -1 * direction
    if (left.id > right.id) return 1 * direction
    return 0
  })
  let start = 0
  if (query.cursor) {
    const decoded = decodeCursor(query.cursor)
    if (!decoded) fail('VALIDATION')
    const index = sorted.findIndex((row) => {
      const value =
        query.sort === 'amountMinor' ? String(amountOf(row) ?? -1).padStart(16, '0') : row.createdAt
      return value === decoded.value && row.id === decoded.id
    })
    if (index === -1) fail('VALIDATION')
    start = index + 1
  }
  const items = sorted.slice(start, start + query.limit)
  const last = items.at(-1)
  const nextCursor =
    last && start + query.limit < sorted.length
      ? encodeCursor(
          query.sort === 'amountMinor'
            ? String(amountOf(last) ?? -1).padStart(16, '0')
            : last.createdAt,
          last.id,
        )
      : null
  return { items, nextCursor }
}

export function parsePageQuery(search: { get(name: string): string | null }): PageQuery {
  const limitRaw = search.get('limit')
  const limit = limitRaw === null ? 50 : Number(limitRaw)
  const sort = search.get('sort') ?? 'createdAt'
  const direction = search.get('direction') ?? 'desc'
  if (sort !== 'createdAt' && sort !== 'amountMinor') fail('VALIDATION')
  if (direction !== 'asc' && direction !== 'desc') fail('VALIDATION')
  const currency = search.get('currency')
  if (currency && !CURRENCY.test(currency)) fail('VALIDATION')
  const q = search.get('q')
  return {
    limit,
    cursor: search.get('cursor'),
    sort,
    direction,
    status: search.get('status'),
    currency,
    q: q && q.trim() ? q.trim().slice(0, 80) : null,
  }
}

export { parseLines }
