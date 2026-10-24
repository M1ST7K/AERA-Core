import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import {
  COMMERCE_SORT_FIELDS,
  type CommerceAuditOrigin,
  type CommerceListQuery,
  type CommerceSortField,
  type CommerceBookStore,
  type CommerceBookTx,
} from '@aera/db'
import {
  addInterval,
  BILLING_INTERVALS,
  buildLines,
  COMMERCE_ID_PREFIX,
  COMMERCE_LIMITS,
  effectiveQuoteStatus,
  INVOICE_STATUSES,
  INVOICE_TRANSITIONS,
  invoiceBalanceMinor,
  invoiceStatusForPayments,
  isCalendarDate,
  isInvoiceOverdue,
  monthlyRecurringMinor,
  PAYMENT_METHODS,
  PRODUCT_UNITS,
  QUOTE_STATUSES,
  QUOTE_TRANSITIONS,
  COMMERCE_SUBSCRIPTION_STATUSES,
  TAX_MODES,
  CUSTOMER_COMMERCE_CONTRACT,
  workspaceRoleHasPermission,
  type BillingInterval,
  type Buyer,
  type CommerceObjectOf,
  type CommerceObjectType,
  type CrmLinks,
  type CustomerSubscription,
  type Invoice,
  type InvoiceAction,
  type LineItemInput,
  type CommercePayment,
  type Product,
  type ProductPrice,
  type Quote,
  type QuoteAction,
  type TaxMode,
  type WorkspacePermission,
} from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, jsonObject, type Env } from './http'

/**
 * Checks that a CRM record the user links to exists in this workspace. Until the CRM objects
 * exist in Core there is no checker, and a link is refused instead of stored unverified.
 */
export type CommerceCrmLinks = {
  exists(workspaceId: string, type: 'deal' | 'company' | 'contact', id: string): Promise<boolean>
  /** Sets the deal amount from an accepted quote, audited by the CRM with origin `system`. */
  setDealAmountFromQuote?(input: {
    workspaceId: string
    dealId: string
    amountMinor: number
    currency: string
    quoteId: string
    correlationId: string
  }): Promise<void>
}

export type CommerceRouteDeps = {
  auth: AuthService
  store: Pick<TenantStore, 'listMemberships' | 'forWorkspace' | 'findLifecyclePortal'>
  commerce: CommerceBookStore
  crm?: CommerceCrmLinks
  now?: () => Date
}

type Actor = { workspaceId: string; userId: string; today: string }

const CURRENCY = /^[A-Z]{3}$/
const PREFIX = '/workspaces/:workspaceId/commerce'

const invalid = (field: string, problem = 'INVALID'): never => {
  throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { [field]: problem })
}

function text(
  body: Record<string, unknown>,
  key: string,
  options: { max?: number; required?: boolean } = {},
): string | null {
  const value = body[key]
  if (value === undefined || value === null) {
    if (options.required) invalid(key, 'REQUIRED')
    return null
  }
  if (typeof value !== 'string') return invalid(key)
  const trimmed = value.trim()
  if (trimmed.length > (options.max ?? COMMERCE_LIMITS.name)) return invalid(key, 'TOO_LONG')
  if (!trimmed) {
    if (options.required) invalid(key, 'REQUIRED')
    return null
  }
  return trimmed
}

function integer(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
    return invalid(field)
  return value
}

function oneOf<T extends string>(value: unknown, field: string, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value))
    return invalid(field)
  return value as T
}

function day(body: Record<string, unknown>, key: string): string | null {
  const value = body[key]
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || !isCalendarDate(value)) return invalid(key)
  return value
}

function currencyField(value: unknown, field = 'currency'): string {
  if (typeof value !== 'string' || !CURRENCY.test(value)) return invalid(field)
  return value
}

function taxRate(value: unknown, field: string): number | null {
  if (value === null || value === undefined) return null
  return integer(value, field, 0, 10_000)
}

function versionField(body: Record<string, unknown>): number {
  return integer(body['version'], 'version', 1, Number.MAX_SAFE_INTEGER)
}

/** Cabinet forms still post the customer-commerce.v1 body. The book stores Claude documents. */
function adaptLegacyCommerceBody(body: Record<string, unknown>) {
  if (
    body['prices'] === undefined &&
    typeof body['amountMinor'] === 'number' &&
    typeof body['currency'] === 'string'
  ) {
    body['prices'] = [{ currency: body['currency'], unitPriceMinor: body['amountMinor'] }]
  }
  if (
    body['buyer'] === undefined &&
    (body['customerName'] !== undefined || body['customerEmail'] !== undefined)
  ) {
    const name =
      typeof body['customerName'] === 'string' && body['customerName'].trim()
        ? body['customerName'].trim()
        : 'Покупатель'
    body['buyer'] = {
      name,
      email: typeof body['customerEmail'] === 'string' ? body['customerEmail'] : null,
      taxId: null,
      address: null,
    }
  }
  const dealRef = body['dealRef']
  if (
    body['dealId'] === undefined &&
    dealRef &&
    typeof dealRef === 'object' &&
    !Array.isArray(dealRef) &&
    typeof (dealRef as { id?: unknown }).id === 'string'
  ) {
    body['dealId'] = (dealRef as { id: string }).id
  }
  if (Array.isArray(body['lines'])) {
    body['lines'] = body['lines'].map((raw) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
      const line = { ...(raw as Record<string, unknown>) }
      if (line['quantityMilli'] === undefined && typeof line['quantity'] === 'number')
        line['quantityMilli'] = line['quantity'] * 1000
      if (line['unitPriceMinor'] === undefined && typeof line['unitAmountMinor'] === 'number')
        line['unitPriceMinor'] = line['unitAmountMinor']
      if (line['name'] === undefined && typeof line['description'] === 'string')
        line['name'] = line['description']
      return line
    })
  }
  if (typeof body['periodStart'] === 'string' && body['startDate'] === undefined)
    body['startDate'] = body['periodStart'].slice(0, 10)
  if (
    body['lines'] === undefined &&
    body['buyer'] !== undefined &&
    typeof body['amountMinor'] === 'number'
  ) {
    body['lines'] = [
      {
        productId: null,
        name: 'Позиция',
        unit: 'pcs',
        quantityMilli: 1000,
        unitPriceMinor: body['amountMinor'],
      },
    ]
  }
}

function buyerField(value: unknown): Buyer {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid('buyer')
  const body = value as Record<string, unknown>
  const email = text(body, 'email', { max: 254 })
  if (email !== null && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) invalid('buyer.email')
  const taxId = text(body, 'taxId', { max: 32 })
  if (taxId !== null && !/^[0-9A-Za-z-]{4,32}$/.test(taxId)) invalid('buyer.taxId')
  return {
    name: text(body, 'name', { required: true })!,
    email,
    taxId,
    address: text(body, 'address', { max: 500 }),
  }
}

const newId = (type: CommerceObjectType) =>
  `${COMMERCE_ID_PREFIX[type]}${randomUUID().replaceAll('-', '')}`
const lineId = () => `li_${randomUUID().replaceAll('-', '')}`

function todayIn(timezone: string, at: Date): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(at)
  } catch {
    return at.toISOString().slice(0, 10)
  }
}

/** Machine-readable denial that also names the permission, so the UI can say who may do it. */
function denied(permission: WorkspacePermission): never {
  throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', { requires: permission })
}

const notFound = (): never => {
  throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
}

const invalidState = (status: string): never => {
  throw new HttpError(409, 'INVALID_STATE', 'errors.commerce.invalidState', { status })
}

const conflict = (version: number): never => {
  throw new HttpError(409, 'VERSION_CONFLICT', 'errors.commerce.versionConflict', {
    version: String(version),
  })
}

/** Derived, read-only fields the UI must not recompute. */
export function presentQuote(quote: Quote, today: string) {
  return { ...quote, effectiveStatus: effectiveQuoteStatus(quote, today) }
}

export function presentInvoice(invoice: Invoice, today: string) {
  return {
    ...invoice,
    balanceMinor: invoiceBalanceMinor(invoice),
    overdue: isInvoiceOverdue(invoice, today),
  }
}

export function presentSubscription(subscription: CustomerSubscription) {
  return { ...subscription, mrrMinor: monthlyRecurringMinor(subscription) }
}

function present(
  type: CommerceObjectType,
  object: CommerceObjectOf<CommerceObjectType>,
  today: string,
) {
  if (type === 'quote') return presentQuote(object as Quote, today)
  if (type === 'invoice') return presentInvoice(object as Invoice, today)
  if (type === 'subscription') return presentSubscription(object as CustomerSubscription)
  return object
}

const LIST_TYPES: Record<string, CommerceObjectType> = {
  products: 'product',
  quotes: 'quote',
  invoices: 'invoice',
  payments: 'payment',
  subscriptions: 'subscription',
}

const STATUSES: Record<CommerceObjectType, readonly string[]> = {
  product: ['active', 'archived'],
  quote: QUOTE_STATUSES,
  invoice: [...INVOICE_STATUSES, 'overdue'],
  payment: ['payment', 'refund', 'void'],
  subscription: COMMERCE_SUBSCRIPTION_STATUSES,
}

const MAX_CURSOR_OFFSET = 100_000

function parseList(
  type: CommerceObjectType,
  query: Record<string, string | undefined>,
  today: string,
): CommerceListQuery {
  const limitRaw = query['limit'] === undefined ? 50 : Number(query['limit'])
  if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 100) invalid('limit')
  let offset = 0
  if (query['cursor']) {
    const decoded = Number(Buffer.from(query['cursor'], 'base64url').toString('utf8'))
    if (!Number.isInteger(decoded) || decoded < 0 || decoded > MAX_CURSOR_OFFSET) invalid('cursor')
    offset = decoded
  }
  const [field, direction = 'desc'] = (query['sort'] ?? 'createdAt:desc').split(':')
  if (!(COMMERCE_SORT_FIELDS as readonly string[]).includes(field ?? '')) invalid('sort')
  if (direction !== 'asc' && direction !== 'desc') invalid('sort')
  const result: CommerceListQuery = {
    sort: { field: field as CommerceSortField, direction: direction as 'asc' | 'desc' },
    offset,
    limit: limitRaw,
  }
  const statuses = query['status']?.split(',').filter(Boolean) ?? []
  for (const status of statuses) if (!STATUSES[type].includes(status)) invalid('status')
  // Expired and overdue are read states over stored ones; they cannot mix with other statuses.
  if ((statuses.includes('overdue') || statuses.includes('expired')) && statuses.length > 1)
    invalid('status')
  if (statuses[0] === 'overdue') {
    result.statusIn = ['issued', 'partially_paid']
    result.dueBefore = today
  } else if (statuses[0] === 'expired') {
    result.statusIn = ['sent']
    result.dueBefore = today
  } else if (statuses.length) result.statusIn = statuses
  if (query['currency']) result.currency = currencyField(query['currency'])
  if (query['q']) {
    if (query['q'].length > 200) invalid('q')
    result.q = query['q'].trim().toLowerCase()
  }
  for (const key of ['dealId', 'companyId', 'contactId', 'invoiceId'] as const) {
    const value = query[key]
    if (!value) continue
    if (value.length > 64) invalid(key)
    result[key === 'invoiceId' ? 'parentId' : key] = value
  }
  for (const key of ['from', 'to'] as const) {
    const value = query[key]
    if (!value) continue
    if (!isCalendarDate(value)) invalid(key)
    result[key] = value
  }
  if (result.from && result.to && result.from > result.to) invalid('from')
  return result
}

export function registerCommerceBookRoutes(app: Hono<Env>, deps: CommerceRouteDeps): void {
  const now = deps.now ?? (() => new Date())
  const commerce = deps.commerce

  const access = async (c: Context<Env>, permission: WorkspacePermission): Promise<Actor> => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId')
    const membership = (await deps.store.listMemberships(userId)).find(
      (item) => item.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, permission)) denied(permission)
    const workspace = await (await deps.store.forWorkspace(workspaceId)).getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return { workspaceId, userId, today: todayIn(workspace.timezone, now()) }
  }

  const linksField = async (
    actor: Actor,
    body: Record<string, unknown>,
    fallback?: CrmLinks,
  ): Promise<CrmLinks> => {
    const links: CrmLinks = {
      dealId: fallback?.dealId ?? null,
      companyId: fallback?.companyId ?? null,
      contactId: fallback?.contactId ?? null,
    }
    const fields = [
      ['dealId', 'deal'],
      ['companyId', 'company'],
      ['contactId', 'contact'],
    ] as const
    for (const [key, type] of fields) {
      if (!(key in body)) continue
      const value = body[key]
      if (value === null) {
        links[key] = null
        continue
      }
      if (typeof value !== 'string' || !value || value.length > 64) invalid(key)
      if (!deps.crm)
        throw new HttpError(400, 'CRM_LINKS_UNAVAILABLE', 'errors.commerce.crmUnavailable', {
          [key]: 'UNAVAILABLE',
        })
      if (!(await deps.crm.exists(actor.workspaceId, type, value as string)))
        invalid(key, 'NOT_FOUND')
      links[key] = value as string
    }
    return links
  }

  /** Lines either copy a catalog product (price for the document currency) or are free-form. */
  const linesField = async (
    tx: CommerceBookTx,
    value: unknown,
    currency: string,
  ): Promise<LineItemInput[]> => {
    if (!Array.isArray(value)) return invalid('lines')
    if (value.length > COMMERCE_LIMITS.lines) invalid('lines', 'TOO_MANY')
    const lines: LineItemInput[] = []
    for (const [index, raw] of value.entries()) {
      const field = `lines.${index}`
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid(field)
      const line = raw as Record<string, unknown>
      let product: Product | undefined
      if (line['productId'] !== undefined && line['productId'] !== null) {
        if (typeof line['productId'] !== 'string') invalid(`${field}.productId`)
        product = await tx.get('product', line['productId'] as string)
        if (!product) invalid(`${field}.productId`, 'NOT_FOUND')
        if (product!.archived) invalid(`${field}.productId`, 'ARCHIVED')
      }
      const catalogPrice = product?.prices.find((price) => price.currency === currency)
      const unitPriceMinor =
        line['unitPriceMinor'] === undefined && catalogPrice
          ? catalogPrice.unitPriceMinor
          : integer(
              line['unitPriceMinor'],
              `${field}.unitPriceMinor`,
              0,
              COMMERCE_LIMITS.unitPriceMinor,
            )
      lines.push({
        productId: product?.id ?? null,
        name: text(line, 'name') ?? product?.name ?? invalid(`${field}.name`, 'REQUIRED'),
        sku: line['sku'] === undefined ? (product?.sku ?? null) : text(line, 'sku', { max: 64 }),
        unit:
          line['unit'] === undefined
            ? (product?.unit ?? 'pcs')
            : oneOf(line['unit'], `${field}.unit`, PRODUCT_UNITS),
        quantityMilli: integer(
          line['quantityMilli'],
          `${field}.quantityMilli`,
          1,
          COMMERCE_LIMITS.quantityMilli,
        ),
        unitPriceMinor,
        discountBp:
          line['discountBp'] === undefined
            ? 0
            : integer(line['discountBp'], `${field}.discountBp`, 0, 10_000),
        taxRateBp:
          line['taxRateBp'] === undefined
            ? (product?.taxRateBp ?? null)
            : taxRate(line['taxRateBp'], `${field}.taxRateBp`),
      })
    }
    return lines
  }

  const priced = (inputs: LineItemInput[], taxMode: TaxMode) => {
    try {
      return buildLines(inputs, taxMode, lineId)
    } catch {
      return invalid('lines', 'TOO_LARGE')
    }
  }

  // Audit times strictly increase, so the history of one call reads in the order it was written.
  let lastAuditAt = 0
  const auditAt = () => {
    lastAuditAt = Math.max(now().getTime(), lastAuditAt + 1)
    return new Date(lastAuditAt).toISOString()
  }

  const audit = (
    tx: CommerceBookTx,
    actor: Actor,
    action: string,
    type: CommerceObjectType,
    id: string,
    before: object | null,
    after: object | null,
    correlationId: string,
    origin: CommerceAuditOrigin = 'user',
  ) =>
    tx.audit({
      id: `cae_${randomUUID().replaceAll('-', '')}`,
      at: auditAt(),
      actorId: actor.userId,
      origin,
      correlationId,
      action,
      objectType: type,
      objectId: id,
      before: before as Record<string, unknown> | null,
      after: after as Record<string, unknown> | null,
    })

  const save = async <T extends CommerceObjectType>(
    tx: CommerceBookTx,
    type: T,
    next: CommerceObjectOf<T>,
    expected: number,
  ) => {
    if (!(await tx.update(type, next, expected))) {
      const current = await tx.get(type, next.id)
      conflict(current?.version ?? 0)
    }
  }

  /**
   * Runs a mutation once per `Idempotency-Key`: a retry with the same key and body gets the
   * first answer back; the same key with another body is a 409.
   */
  const mutate = async (
    c: Context<Env>,
    permission: WorkspacePermission,
    fn: (
      tx: CommerceBookTx,
      actor: Actor,
      body: Record<string, unknown>,
      correlationId: string,
    ) => Promise<{ status: 200 | 201; body: unknown }>,
  ) => {
    const actor = await access(c, permission)
    const body =
      c.req.method === 'GET' ? {} : await jsonObject(c).catch(() => ({}) as Record<string, unknown>)
    adaptLegacyCommerceBody(body)
    const key = c.req.header('idempotency-key')?.trim()
    if (key !== undefined && (key.length < 8 || key.length > 128))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        idempotencyKey: 'INVALID',
      })
    const requestHash = createHash('sha256')
      .update(`${c.req.method} ${c.req.path}\n${JSON.stringify(body)}`)
      .digest('hex')
    const correlationId = c.get('requestId') ?? randomUUID()
    const result = await commerce.transact(actor.workspaceId, async (tx) => {
      if (key) {
        const seen = await tx.getIdempotent(actor.userId, key)
        if (seen) {
          if (seen.requestHash !== requestHash)
            throw new HttpError(409, 'IDEMPOTENCY_KEY_REUSED', 'errors.commerce.idempotencyReused')
          return { status: seen.status as 200 | 201, body: seen.body }
        }
      }
      const outcome = await fn(tx, actor, body, correlationId)
      if (key)
        await tx.putIdempotent(actor.userId, key, { requestHash, ...outcome }, now().toISOString())
      return outcome
    })
    return c.json(result.body as object, result.status)
  }

  const load = async <T extends CommerceObjectType>(
    tx: CommerceBookTx,
    type: T,
    id: string | undefined,
  ) => (id ? await tx.get(type, id) : undefined) ?? notFound()

  // --- lists, reads, history ---------------------------------------------------------------

  for (const [path, type] of Object.entries(LIST_TYPES)) {
    app.get(`${PREFIX}/${path}`, async (c) => {
      const actor = await access(c, 'commerce.read')
      const query = parseList(type, c.req.query(), actor.today)
      const { items, total } = await commerce.list(actor.workspaceId, type, query)
      const next = query.offset + items.length
      return c.json({
        items: items.map((item) => present(type, item, actor.today)),
        total,
        nextCursor: next < total ? Buffer.from(String(next)).toString('base64url') : null,
      })
    })

    app.get(`${PREFIX}/${path}/:id`, async (c) => {
      const actor = await access(c, 'commerce.read')
      const item = (await commerce.get(actor.workspaceId, type, c.req.param('id'))) ?? notFound()
      if (type === 'invoice') {
        const payments = (
          await commerce.list(actor.workspaceId, 'payment', {
            parentId: item.id,
            sort: { field: 'createdAt', direction: 'asc' },
            offset: 0,
            limit: 1_000,
          })
        ).items
        return c.json({ ...present(type, item, actor.today), payments })
      }
      return c.json(present(type, item, actor.today))
    })

    app.get(`${PREFIX}/${path}/:id/history`, async (c) => {
      const actor = await access(c, 'commerce.read')
      if (!(await commerce.get(actor.workspaceId, type, c.req.param('id')))) notFound()
      const events = await commerce.history(actor.workspaceId, type, c.req.param('id'))
      return c.json({
        // Newest first.
        items: events
          .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
          .map(({ workspaceId: _ws, ...event }) => event),
      })
    })
  }

  // --- products ----------------------------------------------------------------------------

  const productFields = (body: Record<string, unknown>, current?: Product) => {
    const pricesRaw = body['prices'] ?? current?.prices
    if (!Array.isArray(pricesRaw) || pricesRaw.length > 10) invalid('prices')
    const prices: ProductPrice[] = (pricesRaw as unknown[]).map((raw, index) => {
      if (!raw || typeof raw !== 'object') return invalid(`prices.${index}`)
      const price = raw as Record<string, unknown>
      return {
        currency: currencyField(price['currency'], `prices.${index}.currency`),
        unitPriceMinor: integer(
          price['unitPriceMinor'],
          `prices.${index}.unitPriceMinor`,
          0,
          COMMERCE_LIMITS.unitPriceMinor,
        ),
      }
    })
    if (new Set(prices.map((price) => price.currency)).size !== prices.length)
      invalid('prices', 'DUPLICATE_CURRENCY')
    const billing =
      body['billing'] === undefined
        ? (current?.billing ?? 'one_time')
        : oneOf(body['billing'], 'billing', ['one_time', 'recurring'] as const)
    const interval =
      billing === 'one_time'
        ? null
        : body['interval'] === undefined && current?.interval
          ? current.interval
          : oneOf(body['interval'], 'interval', BILLING_INTERVALS)
    const keep = <K extends keyof Product>(key: K, parse: () => Product[K]): Product[K] =>
      body[key] === undefined && current ? current[key] : parse()
    return {
      name: keep('name', () => text(body, 'name', { required: true })!),
      sku: keep('sku', () => text(body, 'sku', { max: 64 })),
      description: keep('description', () =>
        text(body, 'description', { max: COMMERCE_LIMITS.text }),
      ),
      unit: keep('unit', () =>
        body['unit'] === undefined ? 'pcs' : oneOf(body['unit'], 'unit', PRODUCT_UNITS),
      ),
      taxRateBp: keep('taxRateBp', () => taxRate(body['taxRateBp'], 'taxRateBp')),
      prices,
      billing,
      interval,
    }
  }

  app.post(`${PREFIX}/products`, (c) =>
    mutate(c, 'commerce.manage', async (tx, actor, body, correlationId) => {
      const at = now().toISOString()
      const product: Product = {
        id: newId('product'),
        ...productFields(body),
        archived: false,
        version: 1,
        createdAt: at,
        updatedAt: at,
      }
      await tx.insert('product', product)
      await audit(tx, actor, 'created', 'product', product.id, null, product, correlationId)
      return { status: 201, body: product }
    }),
  )

  app.patch(`${PREFIX}/products/:id`, (c) =>
    mutate(c, 'commerce.manage', async (tx, actor, body, correlationId) => {
      const current = await load(tx, 'product', c.req.param('id'))
      const expected = versionField(body)
      if (expected !== current.version) conflict(current.version)
      const next: Product = {
        ...current,
        ...productFields(body, current),
        version: current.version + 1,
        updatedAt: now().toISOString(),
      }
      await save(tx, 'product', next, expected)
      await audit(tx, actor, 'updated', 'product', next.id, current, next, correlationId)
      return { status: 200, body: next }
    }),
  )

  for (const [action, archived] of [
    ['archive', true],
    ['unarchive', false],
  ] as const) {
    app.post(`${PREFIX}/products/:id/${action}`, (c) =>
      mutate(c, 'commerce.manage', async (tx, actor, body, correlationId) => {
        const current = await load(tx, 'product', c.req.param('id'))
        const expected = versionField(body)
        if (expected !== current.version) conflict(current.version)
        const next = {
          ...current,
          archived,
          version: current.version + 1,
          updatedAt: now().toISOString(),
        }
        await save(tx, 'product', next, expected)
        await audit(
          tx,
          actor,
          action === 'archive' ? 'archived' : 'restored',
          'product',
          next.id,
          current,
          next,
          correlationId,
        )
        return { status: 200, body: next }
      }),
    )
  }

  // --- quotes ------------------------------------------------------------------------------

  const documentHeader = (
    body: Record<string, unknown>,
    current?: { currency: string; taxMode: TaxMode; buyer: Buyer; notes: string | null },
  ) => ({
    currency:
      body['currency'] === undefined && current
        ? current.currency
        : currencyField(body['currency']),
    taxMode:
      body['taxMode'] === undefined
        ? (current?.taxMode ?? 'exclusive')
        : oneOf(body['taxMode'], 'taxMode', TAX_MODES),
    buyer: body['buyer'] === undefined && current ? current.buyer : buyerField(body['buyer']),
    notes:
      body['notes'] === undefined && current
        ? current.notes
        : text(body, 'notes', { max: COMMERCE_LIMITS.text }),
  })

  const quoteFrom = async (
    tx: CommerceBookTx,
    actor: Actor,
    body: Record<string, unknown>,
    current?: Quote,
  ) => {
    const header = documentHeader(body, current)
    const links = await linksField(actor, body, current)
    const inputs =
      body['lines'] === undefined && current
        ? current.lines.map(
            ({
              id: _id,
              position: _p,
              subtotalMinor: _s,
              discountMinor: _d,
              taxMinor: _t,
              totalMinor: _tt,
              ...input
            }) => input,
          )
        : await linesField(tx, body['lines'], header.currency)
    const validUntil =
      body['validUntil'] === undefined && current ? current.validUntil : day(body, 'validUntil')
    return { ...header, ...links, ...priced(inputs, header.taxMode), validUntil }
  }

  app.post(`${PREFIX}/quotes`, (c) =>
    mutate(c, 'commerce.write', async (tx, actor, body, correlationId) => {
      const at = now().toISOString()
      const quote: Quote = {
        id: newId('quote'),
        number: await tx.nextNumber('quote'),
        status: 'draft',
        issueDate: null,
        invoiceId: null,
        ...(await quoteFrom(tx, actor, body)),
        ownerId: actor.userId,
        version: 1,
        createdAt: at,
        updatedAt: at,
      }
      await tx.insert('quote', quote)
      await audit(tx, actor, 'created', 'quote', quote.id, null, quote, correlationId)
      return { status: 201, body: presentQuote(quote, actor.today) }
    }),
  )

  app.patch(`${PREFIX}/quotes/:id`, (c) =>
    mutate(c, 'commerce.write', async (tx, actor, body, correlationId) => {
      const current = await load(tx, 'quote', c.req.param('id'))
      const expected = versionField(body)
      if (expected !== current.version) conflict(current.version)
      if (!QUOTE_TRANSITIONS.edit.includes(current.status)) invalidState(current.status)
      const next: Quote = {
        ...current,
        ...(await quoteFrom(tx, actor, body, current)),
        version: current.version + 1,
        updatedAt: now().toISOString(),
      }
      await save(tx, 'quote', next, expected)
      await audit(tx, actor, 'updated', 'quote', next.id, current, next, correlationId)
      return { status: 200, body: presentQuote(next, actor.today) }
    }),
  )

  const quoteAction = (action: Exclude<QuoteAction, 'edit' | 'invoice'>, path: string = action) =>
    app.post(`${PREFIX}/quotes/:id/${path}`, (c) =>
      mutate(c, 'commerce.write', async (tx, actor, body, correlationId) => {
        const current = await load(tx, 'quote', c.req.param('id'))
        const expected = body['version'] === undefined ? current.version : versionField(body)
        if (expected !== current.version) conflict(current.version)
        if (!QUOTE_TRANSITIONS[action].includes(current.status)) invalidState(current.status)
        if (action !== 'send' && effectiveQuoteStatus(current, actor.today) === 'expired')
          invalidState('expired')
        if (action === 'send' && current.lines.length === 0) invalid('lines', 'REQUIRED')
        const status = { send: 'sent', accept: 'accepted', decline: 'declined' }[
          action
        ] as Quote['status']
        const next: Quote = {
          ...current,
          status,
          issueDate: action === 'send' ? actor.today : current.issueDate,
          version: current.version + 1,
          updatedAt: now().toISOString(),
        }
        await save(tx, 'quote', next, expected)
        await audit(
          tx,
          actor,
          { send: 'sent', accept: 'accepted', decline: 'declined' }[action],
          'quote',
          next.id,
          current,
          next,
          correlationId,
        )
        if (action === 'accept' && next.dealId && deps.crm?.setDealAmountFromQuote)
          await deps.crm.setDealAmountFromQuote({
            workspaceId: actor.workspaceId,
            dealId: next.dealId,
            amountMinor: next.totals.totalMinor,
            currency: next.currency,
            quoteId: next.id,
            correlationId,
          })
        return { status: 200, body: presentQuote(next, actor.today) }
      }),
    )
  quoteAction('send')
  quoteAction('accept')
  quoteAction('decline')
  quoteAction('send', 'request-approval')
  quoteAction('accept', 'approve')
  quoteAction('decline', 'reject')

  const draftInvoice = (
    actor: Actor,
    source: Omit<
      Invoice,
      | 'id'
      | 'number'
      | 'status'
      | 'issueDate'
      | 'paidMinor'
      | 'refundedMinor'
      | 'version'
      | 'createdAt'
      | 'updatedAt'
      | 'ownerId'
    >,
  ): Invoice => {
    const at = now().toISOString()
    return {
      ...source,
      id: newId('invoice'),
      number: null,
      status: 'draft',
      issueDate: null,
      paidMinor: 0,
      refundedMinor: 0,
      ownerId: actor.userId,
      version: 1,
      createdAt: at,
      updatedAt: at,
    }
  }

  const copyLines = (lines: Quote['lines']) => lines.map((line) => ({ ...line, id: lineId() }))

  app.post(`${PREFIX}/quotes/:id/invoice`, (c) =>
    mutate(c, 'commerce.write', async (tx, actor, body, correlationId) => {
      const quote = await load(tx, 'quote', c.req.param('id'))
      const expected = body['version'] === undefined ? quote.version : versionField(body)
      if (expected !== quote.version) conflict(quote.version)
      if (!QUOTE_TRANSITIONS.invoice.includes(quote.status)) invalidState(quote.status)
      if (quote.invoiceId) invalidState('invoiced')
      const invoice = draftInvoice(actor, {
        currency: quote.currency,
        taxMode: quote.taxMode,
        buyer: quote.buyer,
        notes: quote.notes,
        dealId: quote.dealId,
        companyId: quote.companyId,
        contactId: quote.contactId,
        quoteId: quote.id,
        subscriptionId: null,
        dueDate: day(body, 'dueDate'),
        lines: copyLines(quote.lines),
        totals: quote.totals,
      })
      await tx.insert('invoice', invoice)
      const nextQuote = {
        ...quote,
        invoiceId: invoice.id,
        version: quote.version + 1,
        updatedAt: invoice.createdAt,
      }
      await save(tx, 'quote', nextQuote, expected)
      await audit(tx, actor, 'created', 'invoice', invoice.id, null, invoice, correlationId)
      await audit(tx, actor, 'invoiced', 'quote', quote.id, quote, nextQuote, correlationId)
      return { status: 201, body: presentInvoice(invoice, actor.today) }
    }),
  )

  // --- invoices ----------------------------------------------------------------------------

  const invoiceFrom = async (
    tx: CommerceBookTx,
    actor: Actor,
    body: Record<string, unknown>,
    current?: Invoice,
  ) => {
    const header = documentHeader(body, current)
    const links = await linksField(actor, body, current)
    const inputs =
      body['lines'] === undefined && current
        ? current.lines.map(
            ({
              id: _id,
              position: _p,
              subtotalMinor: _s,
              discountMinor: _d,
              taxMinor: _t,
              totalMinor: _tt,
              ...input
            }) => input,
          )
        : await linesField(tx, body['lines'], header.currency)
    const dueDate =
      body['dueDate'] === undefined && current ? current.dueDate : day(body, 'dueDate')
    return { ...header, ...links, ...priced(inputs, header.taxMode), dueDate }
  }

  app.post(`${PREFIX}/invoices`, (c) =>
    mutate(c, 'commerce.write', async (tx, actor, body, correlationId) => {
      if (typeof body['quoteId'] === 'string' && body['lines'] === undefined) {
        const quote = await load(tx, 'quote', body['quoteId'])
        const expected = body['version'] === undefined ? quote.version : versionField(body)
        if (expected !== quote.version) conflict(quote.version)
        if (!QUOTE_TRANSITIONS.invoice.includes(quote.status)) invalidState(quote.status)
        if (quote.invoiceId) invalidState('invoiced')
        const invoice = draftInvoice(actor, {
          currency: quote.currency,
          taxMode: quote.taxMode,
          buyer: quote.buyer,
          notes: quote.notes,
          dealId: quote.dealId,
          companyId: quote.companyId,
          contactId: quote.contactId,
          quoteId: quote.id,
          subscriptionId: null,
          dueDate: day(body, 'dueDate'),
          lines: copyLines(quote.lines),
          totals: quote.totals,
        })
        await tx.insert('invoice', invoice)
        const nextQuote = {
          ...quote,
          invoiceId: invoice.id,
          version: quote.version + 1,
          updatedAt: invoice.createdAt,
        }
        await save(tx, 'quote', nextQuote, expected)
        await audit(tx, actor, 'created', 'invoice', invoice.id, null, invoice, correlationId)
        await audit(tx, actor, 'invoiced', 'quote', quote.id, quote, nextQuote, correlationId)
        return { status: 201, body: presentInvoice(invoice, actor.today) }
      }
      const invoice = draftInvoice(actor, {
        quoteId: null,
        subscriptionId: null,
        ...(await invoiceFrom(tx, actor, body)),
      })
      await tx.insert('invoice', invoice)
      await audit(tx, actor, 'created', 'invoice', invoice.id, null, invoice, correlationId)
      return { status: 201, body: presentInvoice(invoice, actor.today) }
    }),
  )

  app.patch(`${PREFIX}/invoices/:id`, (c) =>
    mutate(c, 'commerce.write', async (tx, actor, body, correlationId) => {
      const current = await load(tx, 'invoice', c.req.param('id'))
      const expected = versionField(body)
      if (expected !== current.version) conflict(current.version)
      if (!INVOICE_TRANSITIONS.edit.includes(current.status)) invalidState(current.status)
      const next: Invoice = {
        ...current,
        ...(await invoiceFrom(tx, actor, body, current)),
        version: current.version + 1,
        updatedAt: now().toISOString(),
      }
      await save(tx, 'invoice', next, expected)
      await audit(tx, actor, 'updated', 'invoice', next.id, current, next, correlationId)
      return { status: 200, body: presentInvoice(next, actor.today) }
    }),
  )

  const invoiceTransition = (
    action: Extract<InvoiceAction, 'issue' | 'void'>,
    permission: WorkspacePermission,
  ) =>
    app.post(`${PREFIX}/invoices/:id/${action}`, (c) =>
      mutate(c, permission, async (tx, actor, body, correlationId) => {
        const current = await load(tx, 'invoice', c.req.param('id'))
        const expected = versionField(body)
        if (expected !== current.version) conflict(current.version)
        if (!INVOICE_TRANSITIONS[action].includes(current.status)) invalidState(current.status)
        if (action === 'void' && current.paidMinor - current.refundedMinor > 0) invalidState('paid')
        if (action === 'issue' && current.lines.length === 0) invalid('lines', 'REQUIRED')
        if (action === 'issue' && current.dueDate && current.dueDate < actor.today)
          invalid('dueDate', 'PAST')
        const next: Invoice =
          action === 'issue'
            ? {
                ...current,
                status: 'issued',
                number: await tx.nextNumber('invoice'),
                issueDate: actor.today,
              }
            : { ...current, status: 'void' }
        next.version = current.version + 1
        next.updatedAt = now().toISOString()
        await save(tx, 'invoice', next, expected)
        await audit(
          tx,
          actor,
          action === 'issue' ? 'issued' : 'voided',
          'invoice',
          next.id,
          current,
          next,
          correlationId,
        )
        return { status: 200, body: presentInvoice(next, actor.today) }
      }),
    )
  invoiceTransition('issue', 'commerce.write')
  invoiceTransition('void', 'commerce.manage')

  // --- payments ----------------------------------------------------------------------------

  const applyPayments = (invoice: Invoice, payments: readonly CommercePayment[]): Invoice => {
    const live = payments.filter((payment) => !payment.voidedAt)
    const sum = (kind: CommercePayment['kind']) =>
      live
        .filter((payment) => payment.kind === kind)
        .reduce((total, payment) => total + payment.amountMinor, 0)
    const next = { ...invoice, paidMinor: sum('payment'), refundedMinor: sum('refund') }
    return { ...next, status: invoiceStatusForPayments(next) }
  }

  const recordInvoicePayment = (c: Context<Env>, fromBody = false) =>
    mutate(c, 'commerce.manage', async (tx, actor, body, correlationId) => {
      if (fromBody && !c.req.header('idempotency-key')?.trim())
        throw new HttpError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'errors.validation')
      const invoiceId = fromBody ? text(body, 'invoiceId', { required: true })! : c.req.param('id')
      const invoice = await load(tx, 'invoice', invoiceId)
      const kind =
        body['kind'] === undefined
          ? 'payment'
          : oneOf(body['kind'], 'kind', ['payment', 'refund'] as const)
      if (!INVOICE_TRANSITIONS[kind === 'payment' ? 'pay' : 'refund'].includes(invoice.status))
        invalidState(invoice.status)
      if (body['currency'] !== undefined && body['currency'] !== invoice.currency)
        throw new HttpError(409, 'CURRENCY_MISMATCH', 'errors.commerce.currencyMismatch', {
          currency: invoice.currency,
        })
      const amountMinor = integer(
        body['amountMinor'],
        'amountMinor',
        1,
        COMMERCE_LIMITS.unitPriceMinor,
      )
      const net = invoice.paidMinor - invoice.refundedMinor
      if (kind === 'payment' && amountMinor > invoice.totals.totalMinor - net)
        throw new HttpError(409, 'OVERPAYMENT', 'errors.commerce.overpayment', {
          balanceMinor: String(invoice.totals.totalMinor - net),
        })
      if (kind === 'refund' && amountMinor > net)
        throw new HttpError(409, 'OVERPAYMENT', 'errors.commerce.overrefund', {
          paidMinor: String(net),
        })
      const receivedRaw = body['receivedAt']
      const receivedAt =
        receivedRaw === undefined
          ? now().toISOString()
          : typeof receivedRaw === 'string' && !Number.isNaN(Date.parse(receivedRaw))
            ? new Date(receivedRaw).toISOString()
            : invalid('receivedAt')
      if (Date.parse(receivedAt) > now().getTime() + 5 * 60_000) invalid('receivedAt', 'FUTURE')
      const at = now().toISOString()
      const payment: CommercePayment = {
        id: newId('payment'),
        invoiceId: invoice.id,
        kind,
        amountMinor,
        currency: invoice.currency,
        receivedAt,
        method:
          body['method'] === undefined
            ? 'bank_transfer'
            : oneOf(body['method'], 'method', PAYMENT_METHODS),
        reference: text(body, 'reference', { max: 200 }),
        origin: 'manual',
        recordedBy: actor.userId,
        voidedAt: null,
        version: 1,
        createdAt: at,
        updatedAt: at,
      }
      await tx.insert('payment', payment)
      const next = applyPayments(invoice, [...(await tx.listPayments(invoice.id))])
      const saved = { ...next, version: invoice.version + 1, updatedAt: at }
      await save(tx, 'invoice', saved, invoice.version)
      await audit(
        tx,
        actor,
        kind === 'payment' ? 'payment_recorded' : 'refund_recorded',
        'payment',
        payment.id,
        null,
        payment,
        correlationId,
      )
      await audit(
        tx,
        actor,
        'payments_changed',
        'invoice',
        invoice.id,
        invoice,
        saved,
        correlationId,
      )
      return {
        status: 201,
        body: fromBody ? payment : { payment, invoice: presentInvoice(saved, actor.today) },
      }
    })

  app.post(`${PREFIX}/invoices/:id/payments`, (c) => recordInvoicePayment(c))
  app.post(`${PREFIX}/payments`, (c) => recordInvoicePayment(c, true))

  app.post(`${PREFIX}/payments/:id/void`, (c) =>
    mutate(c, 'commerce.manage', async (tx, actor, body, correlationId) => {
      const payment = await load(tx, 'payment', c.req.param('id'))
      const expected = versionField(body)
      if (expected !== payment.version) conflict(payment.version)
      if (payment.voidedAt) invalidState('void')
      const invoice = await load(tx, 'invoice', payment.invoiceId)
      const at = now().toISOString()
      const voided = { ...payment, voidedAt: at, version: payment.version + 1, updatedAt: at }
      const others = (await tx.listPayments(invoice.id)).filter((item) => item.id !== payment.id)
      const next = applyPayments(invoice, [...others, voided])
      // Voiding a payment may not leave more refunded than paid.
      if (next.refundedMinor > next.paidMinor) invalidState('refunded')
      await save(tx, 'payment', voided, expected)
      const saved = { ...next, version: invoice.version + 1, updatedAt: at }
      await save(tx, 'invoice', saved, invoice.version)
      await audit(tx, actor, 'voided', 'payment', payment.id, payment, voided, correlationId)
      await audit(
        tx,
        actor,
        'payments_changed',
        'invoice',
        invoice.id,
        invoice,
        saved,
        correlationId,
      )
      return { status: 200, body: { payment: voided, invoice: presentInvoice(saved, actor.today) } }
    }),
  )

  // --- customer subscriptions --------------------------------------------------------------

  const subscriptionFrom = async (
    tx: CommerceBookTx,
    actor: Actor,
    body: Record<string, unknown>,
    current?: CustomerSubscription,
  ) => {
    const header = documentHeader(body, current)
    const links = await linksField(actor, body, current)
    const inputs =
      body['lines'] === undefined && current
        ? current.lines.map(
            ({
              id: _id,
              position: _p,
              subtotalMinor: _s,
              discountMinor: _d,
              taxMinor: _t,
              totalMinor: _tt,
              ...input
            }) => input,
          )
        : await linesField(tx, body['lines'], header.currency)
    if (inputs.length === 0) invalid('lines', 'REQUIRED')
    const interval: BillingInterval =
      body['interval'] === undefined && current
        ? current.interval
        : oneOf(body['interval'], 'interval', BILLING_INTERVALS)
    const startDate =
      body['startDate'] === undefined && current
        ? current.startDate
        : (day(body, 'startDate') ?? invalid('startDate', 'REQUIRED'))
    return { ...header, ...links, ...priced(inputs, header.taxMode), interval, startDate }
  }

  app.post(`${PREFIX}/subscriptions`, (c) =>
    mutate(c, 'commerce.manage', async (tx, actor, body, correlationId) => {
      const at = now().toISOString()
      const fields = await subscriptionFrom(tx, actor, body)
      const subscription: CustomerSubscription = {
        id: newId('subscription'),
        status: 'active',
        ...fields,
        nextInvoiceDate: fields.startDate,
        cancelledAt: null,
        ownerId: actor.userId,
        version: 1,
        createdAt: at,
        updatedAt: at,
      }
      await tx.insert('subscription', subscription)
      await audit(
        tx,
        actor,
        'created',
        'subscription',
        subscription.id,
        null,
        subscription,
        correlationId,
      )
      return { status: 201, body: presentSubscription(subscription) }
    }),
  )

  app.patch(`${PREFIX}/subscriptions/:id`, (c) =>
    mutate(c, 'commerce.manage', async (tx, actor, body, correlationId) => {
      const current = await load(tx, 'subscription', c.req.param('id'))
      const expected = versionField(body)
      if (expected !== current.version) conflict(current.version)
      if (current.status === 'cancelled') invalidState(current.status)
      const fields = await subscriptionFrom(tx, actor, body, current)
      const next: CustomerSubscription = {
        ...current,
        ...fields,
        nextInvoiceDate:
          body['nextInvoiceDate'] === undefined
            ? current.nextInvoiceDate
            : (day(body, 'nextInvoiceDate') ?? invalid('nextInvoiceDate')),
        version: current.version + 1,
        updatedAt: now().toISOString(),
      }
      await save(tx, 'subscription', next, expected)
      await audit(tx, actor, 'updated', 'subscription', next.id, current, next, correlationId)
      return { status: 200, body: presentSubscription(next) }
    }),
  )

  const subscriptionTransitions = {
    pause: { from: ['active'], to: 'paused' },
    resume: { from: ['paused'], to: 'active' },
    cancel: { from: ['active', 'paused'], to: 'cancelled' },
  } as const
  for (const [action, rule] of Object.entries(subscriptionTransitions)) {
    app.post(`${PREFIX}/subscriptions/:id/${action}`, (c) =>
      mutate(c, 'commerce.manage', async (tx, actor, body, correlationId) => {
        const current = await load(tx, 'subscription', c.req.param('id'))
        const expected = versionField(body)
        if (expected !== current.version) conflict(current.version)
        if (!(rule.from as readonly string[]).includes(current.status)) invalidState(current.status)
        const at = now().toISOString()
        const next: CustomerSubscription = {
          ...current,
          status: rule.to,
          cancelledAt: rule.to === 'cancelled' ? at : current.cancelledAt,
          nextInvoiceDate: rule.to === 'cancelled' ? null : current.nextInvoiceDate,
          version: current.version + 1,
          updatedAt: at,
        }
        await save(tx, 'subscription', next, expected)
        await audit(
          tx,
          actor,
          { pause: 'paused', resume: 'resumed', cancel: 'cancelled' }[
            action as keyof typeof subscriptionTransitions
          ],
          'subscription',
          next.id,
          current,
          next,
          correlationId,
        )
        return { status: 200, body: presentSubscription(next) }
      }),
    )
  }

  /** Drafts the invoice for the subscription's next period and moves the period forward. */
  app.post(`${PREFIX}/subscriptions/:id/invoice`, (c) =>
    mutate(c, 'commerce.manage', async (tx, actor, body, correlationId) => {
      const subscription = await load(tx, 'subscription', c.req.param('id'))
      const expected = versionField(body)
      if (expected !== subscription.version) conflict(subscription.version)
      if (subscription.status !== 'active' || !subscription.nextInvoiceDate)
        invalidState(subscription.status)
      const period = subscription.nextInvoiceDate!
      const invoice = draftInvoice(actor, {
        currency: subscription.currency,
        taxMode: subscription.taxMode,
        buyer: subscription.buyer,
        notes: subscription.notes,
        dealId: subscription.dealId,
        companyId: subscription.companyId,
        contactId: subscription.contactId,
        quoteId: null,
        subscriptionId: subscription.id,
        dueDate: day(body, 'dueDate'),
        lines: copyLines(subscription.lines),
        totals: subscription.totals,
      })
      await tx.insert('invoice', invoice)
      const next = {
        ...subscription,
        nextInvoiceDate: addInterval(period, subscription.interval),
        version: subscription.version + 1,
        updatedAt: invoice.createdAt,
      }
      await save(tx, 'subscription', next, expected)
      await audit(tx, actor, 'created', 'invoice', invoice.id, null, invoice, correlationId)
      await audit(
        tx,
        actor,
        'invoiced',
        'subscription',
        subscription.id,
        subscription,
        next,
        correlationId,
      )
      return {
        status: 201,
        body: {
          invoice: presentInvoice(invoice, actor.today),
          subscription: presentSubscription(next),
          period,
        },
      }
    }),
  )

  // --- revenue operations summary ----------------------------------------------------------

  app.get(`${PREFIX}/summary`, async (c) => {
    const actor = await access(c, 'commerce.read')
    const from = c.req.query('from') ?? null
    const to = c.req.query('to') ?? null
    if ((from && !isCalendarDate(from)) || (to && !isCalendarDate(to)) || (from && to && from > to))
      invalid('period')
    const inPeriod = (date: string | null) =>
      date !== null && (!from || date >= from) && (!to || date <= to)
    const [quotes, invoices, payments, subscriptions] = await Promise.all([
      commerce.all(actor.workspaceId, 'quote'),
      commerce.all(actor.workspaceId, 'invoice'),
      commerce.all(actor.workspaceId, 'payment'),
      commerce.all(actor.workspaceId, 'subscription'),
    ])
    type Row = {
      currency: string
      quotes: {
        sent: { count: number; totalMinor: number }
        accepted: { count: number; totalMinor: number }
        declined: { count: number; totalMinor: number }
        acceptanceRate: number | null
      }
      invoices: {
        issued: { count: number; totalMinor: number }
        outstandingMinor: number
        overdue: { count: number; balanceMinor: number }
      }
      payments: { receivedMinor: number; refundedMinor: number; netMinor: number; count: number }
      subscriptions: { active: number; mrrMinor: number }
    }
    const rows = new Map<string, Row>()
    const row = (currency: string): Row => {
      let found = rows.get(currency)
      if (!found) {
        found = {
          currency,
          quotes: {
            sent: { count: 0, totalMinor: 0 },
            accepted: { count: 0, totalMinor: 0 },
            declined: { count: 0, totalMinor: 0 },
            acceptanceRate: null,
          },
          invoices: {
            issued: { count: 0, totalMinor: 0 },
            outstandingMinor: 0,
            overdue: { count: 0, balanceMinor: 0 },
          },
          payments: { receivedMinor: 0, refundedMinor: 0, netMinor: 0, count: 0 },
          subscriptions: { active: 0, mrrMinor: 0 },
        }
        rows.set(currency, found)
      }
      return found
    }
    for (const quote of quotes) {
      // A quote counts in the period it was sent; drafts were never offered.
      if (quote.status === 'draft' || !inPeriod(quote.issueDate)) continue
      const r = row(quote.currency).quotes
      r.sent.count++
      r.sent.totalMinor += quote.totals.totalMinor
      if (quote.status === 'accepted') {
        r.accepted.count++
        r.accepted.totalMinor += quote.totals.totalMinor
      } else if (quote.status === 'declined') {
        r.declined.count++
        r.declined.totalMinor += quote.totals.totalMinor
      }
    }
    for (const r of rows.values()) {
      const decided = r.quotes.accepted.count + r.quotes.declined.count
      r.quotes.acceptanceRate = decided ? r.quotes.accepted.count / decided : null
    }
    for (const invoice of invoices) {
      if (invoice.status === 'draft' || invoice.status === 'void') continue
      const r = row(invoice.currency).invoices
      if (inPeriod(invoice.issueDate)) {
        r.issued.count++
        r.issued.totalMinor += invoice.totals.totalMinor
      }
      // Receivables are a balance as of today, not a period flow.
      r.outstandingMinor += invoiceBalanceMinor(invoice)
      if (isInvoiceOverdue(invoice, actor.today)) {
        r.overdue.count++
        r.overdue.balanceMinor += invoiceBalanceMinor(invoice)
      }
    }
    for (const payment of payments) {
      if (payment.voidedAt || !inPeriod(payment.receivedAt.slice(0, 10))) continue
      const r = row(payment.currency).payments
      r.count++
      if (payment.kind === 'payment') r.receivedMinor += payment.amountMinor
      else r.refundedMinor += payment.amountMinor
      r.netMinor = r.receivedMinor - r.refundedMinor
    }
    for (const subscription of subscriptions) {
      if (subscription.status !== 'active') continue
      const r = row(subscription.currency).subscriptions
      r.active++
      r.mrrMinor += monthlyRecurringMinor(subscription)
    }
    const manual = payments.filter(
      (payment) => !payment.voidedAt && payment.origin === 'manual',
    ).length
    const live = payments.filter((payment) => !payment.voidedAt).length
    return c.json({
      period: { from, to },
      asOf: now().toISOString(),
      today: actor.today,
      currencies: [...rows.values()].sort((a, b) => a.currency.localeCompare(b.currency)),
      trust: {
        // Typed-in payments are observed, not bank-verified; never shown as VERIFIED.
        payments: live === 0 ? 'UNAVAILABLE' : 'OBSERVED',
        manualPayments: manual,
        limitations: ['MANUAL_PAYMENTS_NOT_RECONCILED', 'NO_CROSS_CURRENCY_TOTALS'],
      },
    })
  })

  registerCabinetCommerce(app, deps, commerce, access, now)
}

const portalHash = (token: string) =>
  createHash('sha256').update(`commerce-portal-v1:${token}`).digest('hex')

function registerCabinetCommerce(
  app: Hono<Env>,
  deps: CommerceRouteDeps,
  commerce: CommerceBookStore,
  access: (c: Context<Env>, permission: WorkspacePermission) => Promise<Actor>,
  now: () => Date,
) {
  app.get(PREFIX, async (c) => {
    const actor = await access(c, 'commerce.read')
    const currency = (c.req.query('currency') ?? 'RUB').toUpperCase()
    if (!/^[A-Z]{3}$/.test(currency)) invalid('currency')
    const from = c.req.query('from')?.slice(0, 10) || null
    const to = c.req.query('to')?.slice(0, 10) || null
    const [products, quotes, invoices, payments, subscriptions] = await Promise.all([
      commerce.all(actor.workspaceId, 'product'),
      commerce.all(actor.workspaceId, 'quote'),
      commerce.all(actor.workspaceId, 'invoice'),
      commerce.all(actor.workspaceId, 'payment'),
      commerce.all(actor.workspaceId, 'subscription'),
    ])
    const inPeriod = (day: string | null) => !day || ((!from || day >= from) && (!to || day <= to))
    const money = (rows: Array<{ currency: string; amount: number; id: string }>) => {
      const matched = rows.filter((row) => row.currency === currency)
      const other = rows.length - matched.length
      return {
        amountMinor: matched.length ? matched.reduce((sum, row) => sum + row.amount, 0) : null,
        ids: matched.map((row) => row.id),
        other,
      }
    }
    const expectedRows = quotes
      .filter((quote) => quote.status === 'sent' || quote.status === 'accepted')
      .filter((quote) => inPeriod(quote.issueDate ?? quote.createdAt.slice(0, 10)))
      .map((quote) => ({ currency: quote.currency, amount: quote.totals.totalMinor, id: quote.id }))
    const committedRows = invoices
      .filter((invoice) => invoice.status !== 'draft' && invoice.status !== 'void')
      .filter((invoice) => inPeriod(invoice.issueDate ?? invoice.createdAt.slice(0, 10)))
      .map((invoice) => ({
        currency: invoice.currency,
        amount: invoice.totals.totalMinor,
        id: invoice.id,
      }))
    const paidRows = payments
      .filter((payment) => !payment.voidedAt && payment.kind === 'payment')
      .filter((payment) => inPeriod(payment.receivedAt.slice(0, 10)))
      .map((payment) => ({
        currency: payment.currency,
        amount: payment.amountMinor,
        id: payment.id,
      }))
    const refundRows = payments
      .filter((payment) => !payment.voidedAt && payment.kind === 'refund')
      .filter((payment) => inPeriod(payment.receivedAt.slice(0, 10)))
      .map((payment) => ({
        currency: payment.currency,
        amount: payment.amountMinor,
        id: payment.id,
      }))
    const expected = money(expectedRows)
    const committed = money(committedRows)
    const observed = money(paidRows)
    const verified = { amountMinor: null, ids: [] as string[], other: 0 }
    const refunded = money(refundRows)
    const figure = (revenueType: string, amountMinor: number | null, recordIds: string[]) => ({
      revenueType,
      amountMinor,
      availability: amountMinor === null ? 'unavailable' : 'derived',
      recordIds,
    })
    const quotesInPeriod = quotes.filter((quote) =>
      inPeriod(quote.issueDate ?? quote.createdAt.slice(0, 10)),
    )
    const invoicesInPeriod = invoices.filter((invoice) =>
      inPeriod(invoice.issueDate ?? invoice.createdAt.slice(0, 10)),
    )
    const pageOf = <T>(items: T[]) => ({ items, nextCursor: null as string | null })
    return c.json({
      contract: CUSTOMER_COMMERCE_CONTRACT,
      products: pageOf(
        products.map((product) => ({
          id: product.id,
          name: product.name,
          sku: product.sku,
          amountMinor: product.prices[0]?.unitPriceMinor ?? null,
          currency: product.prices[0]?.currency ?? null,
          active: !product.archived,
        })),
      ),
      quotes: pageOf(
        quotes.map((quote) => ({
          id: quote.id,
          status: quote.status,
          currency: quote.currency,
          customerName: quote.buyer.name,
          customerEmail: quote.buyer.email,
          expectedAmountMinor: quote.totals.totalMinor,
          expectedRevenueType: 'EXPECTED_REVENUE',
          lineItems: quote.lines.map((line) => ({
            id: line.id,
            description: line.name,
            quantity: Math.round(line.quantityMilli / 1000),
            unitAmountMinor: line.unitPriceMinor,
            amountMinor: line.totalMinor,
            currency: quote.currency,
            productId: line.productId,
          })),
          acceptance: null,
        })),
      ),
      invoices: pageOf(
        invoices.map((invoice) => ({
          id: invoice.id,
          quoteId: invoice.quoteId,
          version: invoice.version,
          status: invoice.status,
          currency: invoice.currency,
          amountMinor: invoice.totals.totalMinor,
          customerName: invoice.buyer.name,
          lineItems: invoice.lines.map((line) => ({
            id: line.id,
            description: line.name,
            quantity: Math.round(line.quantityMilli / 1000),
            unitAmountMinor: line.unitPriceMinor,
            amountMinor: line.totalMinor,
            currency: invoice.currency,
            productId: line.productId,
          })),
        })),
      ),
      payments: pageOf(
        payments.map((payment) => ({
          id: payment.id,
          invoiceId: payment.invoiceId,
          state: payment.voidedAt ? 'void' : payment.kind === 'refund' ? 'refunded' : 'succeeded',
          amountMinor: payment.amountMinor,
          currency: payment.currency,
          manual: payment.origin === 'manual',
          trust: 'OBSERVED',
          version: payment.version,
          origin: payment.origin,
          revenueType: payment.kind === 'refund' ? 'REFUNDED_REVENUE' : null,
        })),
      ),
      subscriptions: pageOf(
        subscriptions.map((subscription) => ({
          id: subscription.id,
          subject: 'customer',
          customerName: subscription.buyer.name,
          amountMinor: subscription.totals.totalMinor,
          currency: subscription.currency,
          interval: subscription.interval,
          status: subscription.status,
          periodStart: subscription.startDate,
          periodEnd: subscription.nextInvoiceDate ?? subscription.startDate,
        })),
      ),
      paymentLinks: pageOf([]),
      droppedPlanSubjects: 0,
      analytics: {
        contract: CUSTOMER_COMMERCE_CONTRACT,
        currency,
        period: { start: from ?? actor.today, end: to ?? actor.today },
        generatedAt: now().toISOString(),
        freshness: now().toISOString(),
        partial: expected.other + committed.other + observed.other + refunded.other > 0,
        excludedOtherCurrency: expected.other + committed.other + observed.other + refunded.other,
        coverage: {
          quotesInPeriod: quotesInPeriod.length,
          quotesWithInvoice: quotesInPeriod.filter((quote) => quote.invoiceId).length,
          invoicesInPeriod: invoicesInPeriod.length,
          invoicesWithSucceededPayment: invoicesInPeriod.filter((invoice) => invoice.paidMinor > 0)
            .length,
          quoteInvoice:
            quotesInPeriod.length > 0
              ? {
                  numerator: quotesInPeriod.filter((quote) => quote.invoiceId).length,
                  denominator: quotesInPeriod.length,
                }
              : null,
          invoicePayment:
            invoicesInPeriod.length > 0
              ? {
                  numerator: invoicesInPeriod.filter((invoice) => invoice.paidMinor > 0).length,
                  denominator: invoicesInPeriod.length,
                }
              : null,
        },
        recordedPayments: {
          amountMinor: observed.amountMinor,
          recordIds: observed.ids,
          trust: 'OBSERVED',
          availability: observed.amountMinor === null ? 'unavailable' : 'derived',
        },
        figures: {
          expected: figure('EXPECTED_REVENUE', expected.amountMinor, expected.ids),
          committed: figure('COMMITTED_REVENUE', committed.amountMinor, committed.ids),
          verifiedPaid: figure('VERIFIED_PAID_REVENUE', verified.amountMinor, verified.ids),
          refunded: figure('REFUNDED_REVENUE', refunded.amountMinor, refunded.ids),
        },
        drilldown: {
          quoteIds: expected.ids,
          invoiceIds: committed.ids,
          paymentIds: verified.ids,
        },
      },
    })
  })

  app.post(`${PREFIX}/payment-links`, async (c) => {
    await access(c, 'commerce.manage')
    throw new HttpError(409, 'PROVIDER_NOT_CONFIGURED', 'errors.commerce.providerNotConfigured')
  })
  app.post(`${PREFIX}/payment-links/:linkId/complete`, async (c) => {
    await access(c, 'commerce.manage')
    throw new HttpError(409, 'PROVIDER_NOT_CONFIGURED', 'errors.commerce.providerNotConfigured')
  })

  app.post(`${PREFIX}/buyer-tokens`, async (c) => {
    const actor = await access(c, 'commerce.manage')
    const body = await jsonObject(c)
    const customer = body['customerRef']
    if (!customer || typeof customer !== 'object' || Array.isArray(customer))
      invalid('customerRef', 'REQUIRED')
    const ref = customer as Record<string, unknown>
    const type = ref['type']
    const id = ref['id']
    if (
      (type !== 'contact' && type !== 'company') ||
      typeof id !== 'string' ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(id)
    )
      invalid('customerRef')
    if (
      !deps.crm ||
      !(await deps.crm.exists(actor.workspaceId, type as 'contact' | 'company', id as string))
    )
      invalid('customerRef', 'NOT_FOUND')
    const repo = await deps.store.forWorkspace(actor.workspaceId)
    const token = randomBytes(24).toString('base64url')
    const grantId = `cportal_${randomUUID()}`
    const expiresAt = new Date(now().getTime() + 24 * 60 * 60 * 1000).toISOString()
    await repo.customerLifecycle.savePortalGrant({
      id: grantId,
      customerId: `${type}:${id}`,
      tokenHash: portalHash(token),
      expiresAt,
    })
    await repo.appendAudit({
      id: `audit_${randomUUID()}`,
      actorId: actor.userId,
      action: 'lifecycle_changed',
      targetType: 'commerce_portal_grant',
      targetId: grantId,
      at: now().toISOString(),
      details: { customerType: type as string, customerId: id as string },
    })
    c.header('Cache-Control', 'no-store')
    return c.json({ token, grantId, expiresAt, customerRef: { type, id } }, 201)
  })

  app.post(`${PREFIX}/buyer-tokens/:grantId/revoke`, async (c) => {
    const actor = await access(c, 'commerce.manage')
    const repo = await deps.store.forWorkspace(actor.workspaceId)
    const grantId = c.req.param('grantId')
    if (
      !grantId.startsWith('cportal_') ||
      !(await repo.customerLifecycle.revokePortalGrant(grantId))
    )
      notFound()
    await repo.appendAudit({
      id: `audit_${randomUUID()}`,
      actorId: actor.userId,
      action: 'lifecycle_changed',
      targetType: 'commerce_portal_grant',
      targetId: grantId,
      at: now().toISOString(),
      details: { revoked: true },
    })
    return c.json({ revoked: true })
  })

  app.get('/commerce/portal/:token', async (c) => {
    c.header('Cache-Control', 'no-store')
    c.header('Referrer-Policy', 'no-referrer')
    const token = c.req.param('token')
    if (!/^[A-Za-z0-9_-]{32}$/.test(token)) notFound()
    const grant = (await deps.store.findLifecyclePortal(portalHash(token))) ?? notFound()
    if (
      !Number.isFinite(Date.parse(grant.expiresAt)) ||
      Date.parse(grant.expiresAt) <= now().getTime()
    )
      notFound()
    const match = /^(contact|company):([A-Za-z0-9_-]{1,64})$/.exec(grant.customerId) ?? notFound()
    const type = match[1] as 'contact' | 'company'
    const id = match[2]!
    const repo = await deps.store.forWorkspace(grant.workspaceId)
    const workspace = await repo.getWorkspace()
    if (
      workspace.status !== 'active' ||
      !deps.crm ||
      !(await deps.crm.exists(grant.workspaceId, type, id))
    )
      notFound()
    const belongs = (item: CrmLinks) =>
      type === 'contact' ? item.contactId === id : item.companyId === id
    const invoices = (await commerce.all(grant.workspaceId, 'invoice')).filter(
      (item) => belongs(item) && item.status !== 'draft' && item.status !== 'void',
    )
    const quotes = (await commerce.all(grant.workspaceId, 'quote')).filter(
      (item) => belongs(item) && (item.status === 'sent' || item.status === 'accepted'),
    )
    return c.json({
      invoices: invoices.map((invoice) => ({ id: invoice.id, currency: invoice.currency })),
      quotes: quotes.map((quote) => ({
        id: quote.id,
        currency: quote.currency,
        status: effectiveQuoteStatus(quote, todayIn(workspace.timezone, now())),
      })),
    })
  })
}
