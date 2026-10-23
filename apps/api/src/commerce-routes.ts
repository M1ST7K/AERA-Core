import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type { CommerceStore } from '@aera/db'
import { commerceMutations } from '@aera/db'
import {
  CUSTOMER_COMMERCE_CONTRACT,
  CustomerCommerceError,
  canonicalJson,
  completePaymentLink,
  parseLines,
  parsePageQuery,
  parseTypedRef,
  workspaceRoleHasPermission,
  type PageQuery,
  type PaymentAction,
  type TypedRef,
} from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, jsonObject, type Env } from './http'

const mutations = commerceMutations

export type AcceptedQuoteDeal = {
  workspaceId: string
  actorId: string
  now: string
  quoteId: string
  dealRef: TypedRef | null
  expectedAmountMinor: number | null
  currency: string
}

export type CommerceRouteDeps = {
  auth: AuthService
  store: TenantStore
  commerce: CommerceStore
  /** Writes the accepted quote total onto the linked deal. A missing deal is not an error. */
  applyAcceptedQuote?: (input: AcceptedQuoteDeal) => Promise<void>
  now?: () => Date
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex')

function commerceError(error: unknown): never {
  if (error instanceof CustomerCommerceError) {
    const status =
      error.code === 'NOT_FOUND'
        ? 404
        : error.code === 'CONFLICT' ||
            error.code === 'IDEMPOTENCY_CONFLICT' ||
            error.code === 'ILLEGAL_TRANSITION' ||
            error.code === 'PROVIDER_NOT_CONFIGURED'
          ? 409
          : 400
    throw new HttpError(status, error.code, `errors.commerce.${error.code}`)
  }
  if (error && typeof error === 'object' && 'code' in error && error.code === 'NOT_FOUND')
    throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
  throw error
}

function idempotencyKey(c: Context<Env>): string {
  const key =
    c.req.header('idempotency-key')?.trim() || c.req.header('x-aera-idempotency-key')?.trim()
  if (!key || key.length > 128)
    throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
      idempotencyKey: 'REQUIRED',
    })
  return key
}

function linesOf(value: unknown) {
  try {
    return parseLines(value).map((line) => ({ ...line, id: `cline_${randomUUID()}` }))
  } catch (error) {
    commerceError(error)
  }
}

export function registerCommerceRoutes(app: Hono<Env>, deps: CommerceRouteDeps): void {
  const now = () => (deps.now ?? (() => new Date()))().toISOString()

  const authorize = async (c: Context<Env>, permission: 'commerce.read' | 'commerce.manage') => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId')
    const membership = (await deps.store.listMemberships(userId)).find(
      (candidate) => candidate.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, permission))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    const workspace = await (await deps.store.forWorkspace(workspaceId)).getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return { userId, workspaceId, book: await deps.commerce.forWorkspace(workspaceId) }
  }

  const pageQuery = (c: Context<Env>): PageQuery => {
    try {
      return parsePageQuery(new URL(c.req.url).searchParams)
    } catch (error) {
      commerceError(error)
    }
  }

  app.get('/workspaces/:workspaceId/commerce', async (c) => {
    const { book } = await authorize(c, 'commerce.read')
    const snapshot = await book.snapshot()
    const query = pageQuery(c)
    const params = new URL(c.req.url).searchParams
    let analytics = null
    if (params.get('currency') && params.get('from') && params.get('to')) {
      try {
        analytics = await book.analytics({
          currency: params.get('currency') ?? '',
          periodStart: params.get('from') ?? '',
          periodEnd: params.get('to') ?? '',
          generatedAt: now(),
        })
      } catch (error) {
        commerceError(error)
      }
    }
    return c.json({
      contract: CUSTOMER_COMMERCE_CONTRACT,
      catalogFields: snapshot.catalogFields,
      products: book.page(snapshot.products, query),
      quotes: book.page(
        snapshot.quotes.map((quote) => ({
          ...quote,
          lineItems: snapshot.lineItems.filter(
            (line) => line.ownerType === 'quote' && line.ownerId === quote.id,
          ),
        })),
        query,
      ),
      invoices: book.page(
        snapshot.invoices.map((invoice) => ({
          ...invoice,
          lineItems: snapshot.lineItems.filter(
            (line) => line.ownerType === 'invoice' && line.ownerId === invoice.id,
          ),
        })),
        query,
      ),
      payments: book.page(snapshot.payments, query),
      subscriptions: book.page(snapshot.subscriptions, query),
      paymentLinks: book.page(snapshot.paymentLinks, query),
      analytics,
    })
  })

  app.post('/workspaces/:workspaceId/commerce/catalog-fields', async (c) => {
    try {
      const { userId, book } = await authorize(c, 'commerce.manage')
      const body = await jsonObject(c)
      const key = idempotencyKey(c)
      const id = `cfld_${randomUUID()}`
      const result = await book.mutate((snapshot) =>
        mutations.replayOrRun(
          snapshot,
          { scope: 'catalog_fields.create', key, requestHash: canonicalJson(body), now: now() },
          (state) =>
            mutations.addCatalogField(state, {
              id,
              key: String(body['key'] ?? ''),
              label: String(body['label'] ?? ''),
              valueType: String(body['valueType'] ?? ''),
              required: body['required'] === true,
              now: now(),
              actorId: userId,
              auditId: `aud_${randomUUID()}`,
            }),
        ),
      )
      return c.json(result.body, result.statusCode as 201)
    } catch (error) {
      commerceError(error)
    }
  })

  app.post('/workspaces/:workspaceId/commerce/products', async (c) => {
    try {
      const { userId, book } = await authorize(c, 'commerce.manage')
      const body = await jsonObject(c)
      const key = idempotencyKey(c)
      const result = await book.mutate((snapshot) =>
        mutations.replayOrRun(
          snapshot,
          { scope: 'products.create', key, requestHash: canonicalJson(body), now: now() },
          (state) =>
            mutations.addProduct(state, {
              id: `cprod_${randomUUID()}`,
              name: String(body['name'] ?? ''),
              sku: typeof body['sku'] === 'string' ? body['sku'] : null,
              amountMinor:
                typeof body['amountMinor'] === 'number' ? body['amountMinor'] : Number.NaN,
              currency: String(body['currency'] ?? ''),
              active: body['active'] !== false,
              customFields: body['customFields'] ?? {},
              now: now(),
              actorId: userId,
              auditId: `aud_${randomUUID()}`,
            }),
        ),
      )
      return c.json(result.body, result.statusCode as 201)
    } catch (error) {
      commerceError(error)
    }
  })

  app.post('/workspaces/:workspaceId/commerce/quotes', async (c) => {
    try {
      const { userId, book } = await authorize(c, 'commerce.manage')
      const body = await jsonObject(c)
      const key = idempotencyKey(c)
      const lines = linesOf(body['lines'] ?? [])
      const result = await book.mutate((snapshot) =>
        mutations.replayOrRun(
          snapshot,
          { scope: 'quotes.create', key, requestHash: canonicalJson(body), now: now() },
          (state) =>
            mutations.addQuote(state, {
              id: `cquote_${randomUUID()}`,
              lines,
              customerRef: parseTypedRef(body['customerRef']),
              dealRef: parseTypedRef(body['dealRef']),
              customerName: typeof body['customerName'] === 'string' ? body['customerName'] : null,
              customerEmail:
                typeof body['customerEmail'] === 'string' ? body['customerEmail'] : null,
              currency: String(body['currency'] ?? ''),
              now: now(),
              actorId: userId,
              auditId: `aud_${randomUUID()}`,
            }),
        ),
      )
      return c.json(result.body, result.statusCode as 201)
    } catch (error) {
      commerceError(error)
    }
  })

  const quoteDecision = (action: 'request' | 'approve' | 'reject') => async (c: Context<Env>) => {
    try {
      const { userId, book } = await authorize(c, 'commerce.manage')
      const raw = await jsonObject(c).catch(() => ({}))
      const body: Record<string, unknown> =
        raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
      const key = idempotencyKey(c)
      const quoteId = c.req.param('quoteId') ?? ''
      const result = await book.mutate((snapshot) =>
        mutations.replayOrRun(
          snapshot,
          {
            scope: `quotes.${action}:${quoteId}`,
            key,
            requestHash: canonicalJson(body),
            now: now(),
          },
          (state) =>
            mutations.decideQuote(state, {
              quoteId,
              action,
              note: typeof body['note'] === 'string' ? body['note'] : null,
              now: now(),
              actorId: userId,
              auditId: `aud_${randomUUID()}`,
            }),
        ),
      )
      return c.json(result.body, 200)
    } catch (error) {
      commerceError(error)
    }
  }

  app.post(
    '/workspaces/:workspaceId/commerce/quotes/:quoteId/request-approval',
    quoteDecision('request'),
  )
  app.post('/workspaces/:workspaceId/commerce/quotes/:quoteId/approve', quoteDecision('approve'))
  app.post('/workspaces/:workspaceId/commerce/quotes/:quoteId/reject', quoteDecision('reject'))

  app.post('/workspaces/:workspaceId/commerce/quotes/:quoteId/acceptance', async (c) => {
    try {
      const { userId, workspaceId, book } = await authorize(c, 'commerce.manage')
      const body = await jsonObject(c)
      const key = idempotencyKey(c)
      const quoteId = c.req.param('quoteId') ?? ''
      const result = await book.mutate((snapshot) =>
        mutations.replayOrRun(
          snapshot,
          { scope: `quotes.accept:${quoteId}`, key, requestHash: canonicalJson(body), now: now() },
          (state) =>
            mutations.acceptQuote(state, {
              quoteId,
              actor: String(body['actor'] ?? ''),
              documentHash: String(body['documentHash'] ?? ''),
              confirm: body['confirm'],
              customerRef: null,
              now: now(),
              actorId: userId,
              auditId: `aud_${randomUUID()}`,
            }),
        ),
      )
      const accepted = result.body
      if (deps.applyAcceptedQuote && accepted.status === 'accepted') {
        await deps.applyAcceptedQuote({
          workspaceId,
          actorId: userId,
          now: now(),
          quoteId: accepted.id,
          dealRef: accepted.dealRef,
          expectedAmountMinor: accepted.expectedAmountMinor,
          currency: accepted.currency,
        })
      }
      return c.json(result.body, 200)
    } catch (error) {
      commerceError(error)
    }
  })

  app.post('/workspaces/:workspaceId/commerce/invoices', async (c) => {
    try {
      const { userId, book } = await authorize(c, 'commerce.manage')
      const body = await jsonObject(c)
      const key = idempotencyKey(c)
      const quoteId = typeof body['quoteId'] === 'string' ? body['quoteId'] : null
      const lines = quoteId ? [] : linesOf(body['lines'])
      const result = await book.mutate((snapshot) =>
        mutations.replayOrRun(
          snapshot,
          { scope: 'invoices.create', key, requestHash: canonicalJson(body), now: now() },
          (state) =>
            quoteId
              ? mutations.addInvoiceFromQuote(state, {
                  id: `cinv_${randomUUID()}`,
                  quoteId,
                  dueAt: typeof body['dueAt'] === 'string' ? body['dueAt'] : null,
                  now: now(),
                  actorId: userId,
                  auditId: `aud_${randomUUID()}`,
                })
              : mutations.addInvoice(state, {
                  id: `cinv_${randomUUID()}`,
                  lines,
                  customerRef: parseTypedRef(body['customerRef']),
                  customerName:
                    typeof body['customerName'] === 'string' ? body['customerName'] : null,
                  customerEmail:
                    typeof body['customerEmail'] === 'string' ? body['customerEmail'] : null,
                  currency: String(body['currency'] ?? ''),
                  dueAt: typeof body['dueAt'] === 'string' ? body['dueAt'] : null,
                  now: now(),
                  actorId: userId,
                  auditId: `aud_${randomUUID()}`,
                }),
        ),
      )
      return c.json(result.body, result.statusCode as 201)
    } catch (error) {
      commerceError(error)
    }
  })

  app.post('/workspaces/:workspaceId/commerce/payments', async (c) => {
    try {
      const { userId, book } = await authorize(c, 'commerce.manage')
      const body = await jsonObject(c)
      const key = idempotencyKey(c)
      const result = await book.mutate((snapshot) =>
        mutations.replayOrRun(
          snapshot,
          { scope: 'payments.create', key, requestHash: canonicalJson(body), now: now() },
          (state) =>
            mutations.addPayment(state, {
              id: `cpay_${randomUUID()}`,
              invoiceId: typeof body['invoiceId'] === 'string' ? body['invoiceId'] : null,
              amountMinor:
                typeof body['amountMinor'] === 'number' ? body['amountMinor'] : Number.NaN,
              currency: String(body['currency'] ?? ''),
              now: now(),
              actorId: userId,
              auditId: `aud_${randomUUID()}`,
            }),
        ),
      )
      return c.json(result.body, result.statusCode as 201)
    } catch (error) {
      commerceError(error)
    }
  })

  app.post('/workspaces/:workspaceId/commerce/payments/:paymentId/transitions', async (c) => {
    try {
      const { userId, book } = await authorize(c, 'commerce.manage')
      const body = await jsonObject(c)
      const key = idempotencyKey(c)
      const paymentId = c.req.param('paymentId') ?? ''
      const action = body['action']
      let command: PaymentAction
      if (action === 'issue' || action === 'mark_pending' || action === 'fail') command = { action }
      else if (action === 'record_manual_success') command = { action, confirm: body['confirm'] }
      else if (action === 'refund' || action === 'void')
        command = { action, confirm: body['confirm'] }
      else if (action === 'record_provider_event') {
        if (body['outcome'] !== 'succeeded' && body['outcome'] !== 'failed')
          throw new CustomerCommerceError('VALIDATION')
        command = {
          action,
          eventId: String(body['eventId'] ?? ''),
          outcome: body['outcome'],
          eventRowId: `cevt_${randomUUID()}`,
        }
      } else throw new CustomerCommerceError('VALIDATION')
      const result = await book.mutate((snapshot) =>
        mutations.replayOrRun(
          snapshot,
          {
            scope: `payments.transition:${paymentId}`,
            key,
            requestHash: canonicalJson(body),
            now: now(),
          },
          (state) =>
            mutations.transitionPayment(state, {
              paymentId,
              command,
              now: now(),
              actorId: userId,
              auditId: `aud_${randomUUID()}`,
            }),
        ),
      )
      return c.json(result.body, 200)
    } catch (error) {
      commerceError(error)
    }
  })

  app.post('/workspaces/:workspaceId/commerce/subscriptions', async (c) => {
    try {
      const { userId, book } = await authorize(c, 'commerce.manage')
      const body = await jsonObject(c)
      const key = idempotencyKey(c)
      const result = await book.mutate((snapshot) =>
        mutations.replayOrRun(
          snapshot,
          { scope: 'subscriptions.create', key, requestHash: canonicalJson(body), now: now() },
          (state) =>
            mutations.addSubscription(state, {
              id: `csub_${randomUUID()}`,
              subject: body['subject'],
              customerRef: parseTypedRef(body['customerRef']),
              customerName: typeof body['customerName'] === 'string' ? body['customerName'] : null,
              amountMinor:
                typeof body['amountMinor'] === 'number' ? body['amountMinor'] : Number.NaN,
              currency: String(body['currency'] ?? ''),
              interval: String(body['interval'] ?? ''),
              status: String(body['status'] ?? ''),
              periodStart: String(body['periodStart'] ?? ''),
              periodEnd: String(body['periodEnd'] ?? ''),
              now: now(),
              actorId: userId,
              auditId: `aud_${randomUUID()}`,
            }),
        ),
      )
      return c.json(result.body, result.statusCode as 201)
    } catch (error) {
      commerceError(error)
    }
  })

  app.post('/workspaces/:workspaceId/commerce/payment-links', async (c) => {
    try {
      const { userId, book } = await authorize(c, 'commerce.manage')
      const body = await jsonObject(c)
      const key = idempotencyKey(c)
      const result = await book.mutate((snapshot) =>
        mutations.replayOrRun(
          snapshot,
          { scope: 'payment_links.create', key, requestHash: canonicalJson(body), now: now() },
          (state) =>
            mutations.addPaymentLink(state, {
              id: `clink_${randomUUID()}`,
              invoiceId: String(body['invoiceId'] ?? ''),
              now: now(),
              actorId: userId,
              auditId: `aud_${randomUUID()}`,
            }),
        ),
      )
      return c.json(result.body, result.statusCode as 201)
    } catch (error) {
      commerceError(error)
    }
  })

  app.post('/workspaces/:workspaceId/commerce/payment-links/:linkId/complete', async (c) => {
    try {
      await authorize(c, 'commerce.manage')
      completePaymentLink()
    } catch (error) {
      commerceError(error)
    }
  })

  app.post('/workspaces/:workspaceId/commerce/buyer-tokens', async (c) => {
    try {
      const { userId, book } = await authorize(c, 'commerce.manage')
      const body = await jsonObject(c)
      const key = idempotencyKey(c)
      const customerRef = parseTypedRef(body['customerRef'])
      if (!customerRef) throw new CustomerCommerceError('VALIDATION')
      const token = randomBytes(32).toString('base64url')
      const expiresAt = new Date(Date.parse(now()) + 30 * 24 * 60 * 60 * 1000).toISOString()
      const result = await book.mutate((snapshot) =>
        mutations.replayOrRun(
          snapshot,
          { scope: 'buyer_tokens.create', key, requestHash: canonicalJson(body), now: now() },
          (state) =>
            mutations.addBuyerToken(state, {
              id: `ctok_${randomUUID()}`,
              tokenHash: hash(token),
              customerRef: customerRef as TypedRef,
              expiresAt,
              now: now(),
              actorId: userId,
              auditId: `aud_${randomUUID()}`,
            }),
        ),
      )
      return c.json(
        { ...result.body, token: result.replayed ? null : token },
        result.statusCode as 201,
      )
    } catch (error) {
      commerceError(error)
    }
  })

  app.get('/commerce/portal/:token', async (c) => {
    try {
      const token = c.req.param('token') ?? ''
      const found = await deps.commerce.readPortal(hash(token), now())
      const requested = new URL(c.req.url).searchParams.get('workspaceId')
      if (requested && requested !== found.workspaceId)
        throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
      return c.json({ ...found.portal, workspaceId: found.workspaceId })
    } catch (error) {
      commerceError(error)
    }
  })

  app.post('/commerce/portal/:token/quotes/:quoteId/acceptance', async (c) => {
    try {
      const token = c.req.param('token') ?? ''
      const found = await deps.commerce.readPortal(hash(token), now())
      const body = await jsonObject(c)
      const key = idempotencyKey(c)
      const quoteId = c.req.param('quoteId') ?? ''
      const book = await deps.commerce.forWorkspace(found.workspaceId)
      const result = await book.mutate((snapshot) =>
        mutations.replayOrRun(
          snapshot,
          { scope: `portal.accept:${quoteId}`, key, requestHash: canonicalJson(body), now: now() },
          (state) =>
            mutations.acceptQuote(state, {
              quoteId,
              actor: String(body['actor'] ?? ''),
              documentHash: String(body['documentHash'] ?? ''),
              confirm: body['confirm'],
              customerRef: found.portal.customerRef,
              now: now(),
              actorId: `buyer:${found.portal.customerRef.type}:${found.portal.customerRef.id}`,
              auditId: `aud_${randomUUID()}`,
            }),
        ),
      )
      const accepted = result.body
      if (deps.applyAcceptedQuote && accepted.status === 'accepted') {
        await deps.applyAcceptedQuote({
          workspaceId: found.workspaceId,
          actorId: `buyer:${found.portal.customerRef.type}:${found.portal.customerRef.id}`,
          now: now(),
          quoteId: accepted.id,
          dealRef: accepted.dealRef,
          expectedAmountMinor: accepted.expectedAmountMinor,
          currency: accepted.currency,
        })
      }
      return c.json(result.body, 200)
    } catch (error) {
      commerceError(error)
    }
  })
}
