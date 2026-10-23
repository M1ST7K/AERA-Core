import { and, eq } from 'drizzle-orm'
import {
  addBuyerToken,
  addCatalogField,
  addInvoice,
  addInvoiceFromQuote,
  addPayment,
  addPaymentLink,
  addProduct,
  addQuote,
  addSubscription,
  acceptQuote,
  commerceAnalytics,
  decideQuote,
  emptyCommerceSnapshot,
  pageCommerce,
  readBuyerPortal,
  replayOrRun,
  transitionPayment,
  type BuyerPortal,
  type CommerceAudit,
  type CommercePage,
  type CommerceResult,
  type CommerceSnapshot,
  type PageQuery,
  type TypedRef,
} from '@aera/domain'
import { auditLog } from './schema'
import type { AeraDatabase } from './store'
import * as s from './schema'

const iso = (value: string): string => new Date(value).toISOString()
const isoOrNull = (value: string | null): string | null => (value === null ? null : iso(value))

const refOf = (type: string | null, id: string | null): TypedRef | null =>
  type && id ? { type, id } : null

export interface CommerceWorkspace {
  readonly workspaceId: string
  snapshot(): Promise<CommerceSnapshot>
  mutate<T>(run: (snapshot: CommerceSnapshot) => CommerceResult<T>): Promise<CommerceResult<T>>
  page<T extends { id: string; createdAt: string }>(
    rows: readonly T[],
    query: PageQuery,
  ): CommercePage<T>
  analytics(
    input: Parameters<typeof commerceAnalytics>[1],
  ): Promise<ReturnType<typeof commerceAnalytics>>
}

export interface CommerceStore {
  forWorkspace(workspaceId: string): Promise<CommerceWorkspace>
  /** The workspace id comes from the token row, never from a client-supplied workspace. */
  readPortal(tokenHash: string, now: string): Promise<{ workspaceId: string; portal: BuyerPortal }>
}

const pageOf = pageCommerce

class MemoryWorkspace implements CommerceWorkspace {
  constructor(
    readonly workspaceId: string,
    private readonly data: Map<string, CommerceSnapshot>,
  ) {}

  async snapshot() {
    return structuredClone(this.data.get(this.workspaceId) ?? emptyCommerceSnapshot())
  }

  async mutate<T>(run: (snapshot: CommerceSnapshot) => CommerceResult<T>) {
    const current = this.data.get(this.workspaceId) ?? emptyCommerceSnapshot()
    const result = run(structuredClone(current))
    this.data.set(this.workspaceId, result.snapshot)
    return result
  }

  page<T extends { id: string; createdAt: string }>(rows: readonly T[], query: PageQuery) {
    return pageOf(rows, query)
  }

  async analytics(input: Parameters<typeof commerceAnalytics>[1]) {
    return commerceAnalytics(await this.snapshot(), input)
  }
}

export class MemoryCommerceStore implements CommerceStore {
  private readonly data = new Map<string, CommerceSnapshot>()

  async forWorkspace(workspaceId: string): Promise<CommerceWorkspace> {
    return new MemoryWorkspace(workspaceId, this.data)
  }

  async readPortal(tokenHash: string, now: string) {
    for (const [workspaceId, snapshot] of this.data) {
      if (!snapshot.buyerTokens.some((row) => row.tokenHash === tokenHash)) continue
      return { workspaceId, portal: readBuyerPortal(snapshot, { tokenHash, now }) }
    }
    throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' })
  }
}

const loadSnapshot = async (db: AeraDatabase, workspaceId: string): Promise<CommerceSnapshot> => {
  const where = <T extends { workspaceId: unknown }>(table: T) =>
    eq(table.workspaceId as never, workspaceId)
  const [
    fields,
    products,
    lineItems,
    quotes,
    invoices,
    payments,
    subscriptions,
    links,
    tokens,
    events,
    idempotency,
    audits,
  ] = await Promise.all([
    db.select().from(s.commerceCatalogFields).where(where(s.commerceCatalogFields)),
    db.select().from(s.commerceProducts).where(where(s.commerceProducts)),
    db.select().from(s.commerceLineItems).where(where(s.commerceLineItems)),
    db.select().from(s.commerceQuotes).where(where(s.commerceQuotes)),
    db.select().from(s.commerceInvoices).where(where(s.commerceInvoices)),
    db.select().from(s.commercePayments).where(where(s.commercePayments)),
    db.select().from(s.commerceSubscriptions).where(where(s.commerceSubscriptions)),
    db.select().from(s.commercePaymentLinks).where(where(s.commercePaymentLinks)),
    db.select().from(s.commerceBuyerTokens).where(where(s.commerceBuyerTokens)),
    db.select().from(s.commerceProviderEvents).where(where(s.commerceProviderEvents)),
    db.select().from(s.commerceIdempotency).where(where(s.commerceIdempotency)),
    db
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.workspaceId, workspaceId),
          eq(auditLog.action, 'customer_commerce_changed'),
        ),
      ),
  ])
  return {
    catalogFields: fields.map((row) => ({
      id: row.id,
      key: row.fieldKey,
      label: row.label,
      valueType: row.valueType as CommerceSnapshot['catalogFields'][number]['valueType'],
      required: row.required,
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
    })),
    products: products.map((row) => ({
      id: row.id,
      name: row.name,
      sku: row.sku,
      amountMinor: row.amountMinor,
      currency: row.currency,
      active: row.active,
      customFields: row.customFields as CommerceSnapshot['products'][number]['customFields'],
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
    })),
    lineItems: lineItems.map((row) => ({
      id: row.id,
      ownerType: row.ownerType as 'quote' | 'invoice',
      ownerId: row.ownerId,
      productId: row.productId,
      description: row.description,
      quantity: row.quantity,
      unitAmountMinor: row.unitAmountMinor,
      amountMinor: row.amountMinor,
      currency: row.currency,
      position: row.position,
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
    })),
    quotes: quotes.map((row) => ({
      id: row.id,
      status: row.status as CommerceSnapshot['quotes'][number]['status'],
      customerRef: refOf(row.customerRefType, row.customerRefId),
      dealRef: refOf(row.dealRefType, row.dealRefId),
      customerName: row.customerName,
      customerEmail: row.customerEmail,
      currency: row.currency,
      expectedAmountMinor: row.expectedAmountMinor,
      expectedRevenueType: 'EXPECTED_REVENUE',
      decisionNote: row.decisionNote,
      decidedBy: row.decidedBy,
      decidedAt: isoOrNull(row.decidedAt),
      acceptance:
        row.acceptanceActor && row.acceptanceAt && row.acceptanceDocumentHash
          ? {
              actor: row.acceptanceActor,
              at: iso(row.acceptanceAt),
              documentHash: row.acceptanceDocumentHash,
            }
          : null,
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
    })),
    invoices: invoices.map((row) => ({
      id: row.id,
      quoteId: row.quoteId,
      status: row.status as CommerceSnapshot['invoices'][number]['status'],
      customerRef: refOf(row.customerRefType, row.customerRefId),
      customerName: row.customerName,
      customerEmail: row.customerEmail,
      currency: row.currency,
      amountMinor: row.amountMinor,
      issuedAt: isoOrNull(row.issuedAt),
      dueAt: isoOrNull(row.dueAt),
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
    })),
    payments: payments.map((row) => ({
      id: row.id,
      invoiceId: row.invoiceId,
      state: row.state as CommerceSnapshot['payments'][number]['state'],
      amountMinor: row.amountMinor,
      currency: row.currency,
      origin: row.origin as CommerceSnapshot['payments'][number]['origin'],
      manual: row.manual,
      providerEventId: row.providerEventId,
      revenueType: row.revenueType as CommerceSnapshot['payments'][number]['revenueType'],
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
    })),
    subscriptions: subscriptions.map((row) => ({
      id: row.id,
      subject: 'customer',
      customerRef: refOf(row.customerRefType, row.customerRefId),
      customerName: row.customerName,
      amountMinor: row.amountMinor,
      currency: row.currency,
      interval: row.interval as CommerceSnapshot['subscriptions'][number]['interval'],
      status: row.status as CommerceSnapshot['subscriptions'][number]['status'],
      periodStart: iso(row.periodStart),
      periodEnd: iso(row.periodEnd),
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
    })),
    paymentLinks: links.map((row) => ({
      id: row.id,
      invoiceId: row.invoiceId,
      status: row.status as CommerceSnapshot['paymentLinks'][number]['status'],
      providerConfigured: false,
      amountMinor: row.amountMinor,
      currency: row.currency,
      paymentId: row.paymentId,
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
    })),
    buyerTokens: tokens.map((row) => ({
      id: row.id,
      tokenHash: row.tokenHash,
      customerRef: { type: row.customerRefType, id: row.customerRefId },
      expiresAt: iso(row.expiresAt),
      revokedAt: isoOrNull(row.revokedAt),
      createdAt: iso(row.createdAt),
    })),
    providerEvents: events.map((row) => ({
      id: row.id,
      paymentId: row.paymentId,
      externalEventId: row.externalEventId,
      outcome: row.outcome as 'succeeded' | 'failed',
      receivedAt: iso(row.receivedAt),
    })),
    idempotency: idempotency.map((row) => ({
      scope: row.scope,
      key: row.idempotencyKey,
      requestHash: row.requestHash,
      statusCode: row.statusCode,
      response: row.response,
      createdAt: iso(row.createdAt),
    })),
    audit: audits.map((row): CommerceAudit => ({
      id: row.id,
      actorId: row.actorId,
      action: 'customer_commerce_changed',
      targetType: row.targetType,
      targetId: row.targetId,
      at: iso(row.at),
      details: row.details as CommerceAudit['details'],
    })),
  }
}

const replaceWorkspace = async (
  db: AeraDatabase,
  workspaceId: string,
  before: CommerceSnapshot,
  after: CommerceSnapshot,
) => {
  const database = db
  {
    await database
      .delete(s.commerceLineItems)
      .where(eq(s.commerceLineItems.workspaceId, workspaceId))
    await database.delete(s.commerceProducts).where(eq(s.commerceProducts.workspaceId, workspaceId))
    await database
      .delete(s.commerceCatalogFields)
      .where(eq(s.commerceCatalogFields.workspaceId, workspaceId))
    await database.delete(s.commerceQuotes).where(eq(s.commerceQuotes.workspaceId, workspaceId))
    await database.delete(s.commerceInvoices).where(eq(s.commerceInvoices.workspaceId, workspaceId))
    await database.delete(s.commercePayments).where(eq(s.commercePayments.workspaceId, workspaceId))
    await database
      .delete(s.commerceSubscriptions)
      .where(eq(s.commerceSubscriptions.workspaceId, workspaceId))
    await database
      .delete(s.commercePaymentLinks)
      .where(eq(s.commercePaymentLinks.workspaceId, workspaceId))
    await database
      .delete(s.commerceBuyerTokens)
      .where(eq(s.commerceBuyerTokens.workspaceId, workspaceId))
    await database
      .delete(s.commerceProviderEvents)
      .where(eq(s.commerceProviderEvents.workspaceId, workspaceId))
    await database
      .delete(s.commerceIdempotency)
      .where(eq(s.commerceIdempotency.workspaceId, workspaceId))
    if (after.catalogFields.length) {
      await database.insert(s.commerceCatalogFields).values(
        after.catalogFields.map((row) => ({
          id: row.id,
          workspaceId,
          fieldKey: row.key,
          label: row.label,
          valueType: row.valueType,
          required: row.required,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        })),
      )
    }
    if (after.products.length) {
      await database
        .insert(s.commerceProducts)
        .values(
          after.products.map((row) => ({ ...row, workspaceId, customFields: row.customFields })),
        )
    }
    if (after.lineItems.length) {
      await database
        .insert(s.commerceLineItems)
        .values(after.lineItems.map((row) => ({ ...row, workspaceId })))
    }
    if (after.quotes.length) {
      await database.insert(s.commerceQuotes).values(
        after.quotes.map((row) => ({
          id: row.id,
          workspaceId,
          status: row.status,
          customerRefType: row.customerRef?.type ?? null,
          customerRefId: row.customerRef?.id ?? null,
          dealRefType: row.dealRef?.type ?? null,
          dealRefId: row.dealRef?.id ?? null,
          customerName: row.customerName,
          customerEmail: row.customerEmail,
          currency: row.currency,
          expectedAmountMinor: row.expectedAmountMinor,
          decisionNote: row.decisionNote,
          decidedBy: row.decidedBy,
          decidedAt: row.decidedAt,
          acceptanceActor: row.acceptance?.actor ?? null,
          acceptanceAt: row.acceptance?.at ?? null,
          acceptanceDocumentHash: row.acceptance?.documentHash ?? null,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        })),
      )
    }
    if (after.invoices.length) {
      await database.insert(s.commerceInvoices).values(
        after.invoices.map((row) => ({
          id: row.id,
          workspaceId,
          quoteId: row.quoteId,
          status: row.status,
          customerRefType: row.customerRef?.type ?? null,
          customerRefId: row.customerRef?.id ?? null,
          customerName: row.customerName,
          customerEmail: row.customerEmail,
          currency: row.currency,
          amountMinor: row.amountMinor,
          issuedAt: row.issuedAt,
          dueAt: row.dueAt,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        })),
      )
    }
    if (after.payments.length) {
      await database
        .insert(s.commercePayments)
        .values(after.payments.map((row) => ({ ...row, workspaceId })))
    }
    if (after.subscriptions.length) {
      await database.insert(s.commerceSubscriptions).values(
        after.subscriptions.map((row) => ({
          id: row.id,
          workspaceId,
          subject: row.subject,
          customerRefType: row.customerRef?.type ?? null,
          customerRefId: row.customerRef?.id ?? null,
          customerName: row.customerName,
          amountMinor: row.amountMinor,
          currency: row.currency,
          interval: row.interval,
          status: row.status,
          periodStart: row.periodStart,
          periodEnd: row.periodEnd,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        })),
      )
    }
    if (after.paymentLinks.length) {
      await database.insert(s.commercePaymentLinks).values(
        after.paymentLinks.map((row) => ({
          ...row,
          workspaceId,
          providerConfigured: false as const,
        })),
      )
    }
    if (after.buyerTokens.length) {
      await database.insert(s.commerceBuyerTokens).values(
        after.buyerTokens.map((row) => ({
          id: row.id,
          workspaceId,
          tokenHash: row.tokenHash,
          customerRefType: row.customerRef.type,
          customerRefId: row.customerRef.id,
          expiresAt: row.expiresAt,
          revokedAt: row.revokedAt,
          createdAt: row.createdAt,
        })),
      )
    }
    if (after.providerEvents.length) {
      await database
        .insert(s.commerceProviderEvents)
        .values(after.providerEvents.map((row) => ({ ...row, workspaceId })))
    }
    if (after.idempotency.length) {
      await database.insert(s.commerceIdempotency).values(
        after.idempotency.map((row) => ({
          workspaceId,
          scope: row.scope,
          idempotencyKey: row.key,
          requestHash: row.requestHash,
          statusCode: row.statusCode,
          response: row.response,
          createdAt: row.createdAt,
        })),
      )
    }
    const known = new Set(before.audit.map((row) => row.id))
    const fresh = after.audit.filter((row) => !known.has(row.id))
    if (fresh.length) {
      await database.insert(auditLog).values(
        fresh.map((row) => ({
          id: row.id,
          workspaceId,
          actorId: row.actorId,
          action: row.action,
          targetType: row.targetType,
          targetId: row.targetId,
          at: row.at,
          details: row.details,
        })),
      )
    }
  }
}

class DrizzleWorkspace implements CommerceWorkspace {
  constructor(
    readonly workspaceId: string,
    private readonly db: AeraDatabase,
  ) {}

  snapshot() {
    return loadSnapshot(this.db, this.workspaceId)
  }

  async mutate<T>(run: (snapshot: CommerceSnapshot) => CommerceResult<T>) {
    return this.db.transaction(async (tx) => {
      const database = tx as unknown as AeraDatabase
      const before = await loadSnapshot(database, this.workspaceId)
      const result = run(structuredClone(before))
      if (!result.replayed)
        await replaceWorkspace(database, this.workspaceId, before, result.snapshot)
      return { ...result, snapshot: result.replayed ? before : result.snapshot }
    })
  }

  page<T extends { id: string; createdAt: string }>(rows: readonly T[], query: PageQuery) {
    return pageOf(rows, query)
  }

  async analytics(input: Parameters<typeof commerceAnalytics>[1]) {
    return commerceAnalytics(await this.snapshot(), input)
  }
}

export class DrizzleCommerceStore implements CommerceStore {
  constructor(private readonly db: AeraDatabase) {}

  async forWorkspace(workspaceId: string) {
    return new DrizzleWorkspace(workspaceId, this.db)
  }

  async readPortal(tokenHash: string, now: string) {
    const [token] = await this.db
      .select()
      .from(s.commerceBuyerTokens)
      .where(eq(s.commerceBuyerTokens.tokenHash, tokenHash))
      .limit(1)
    if (!token) throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' })
    const snapshot = await loadSnapshot(this.db, token.workspaceId)
    return { workspaceId: token.workspaceId, portal: readBuyerPortal(snapshot, { tokenHash, now }) }
  }
}

export const commerceMutations = {
  addCatalogField,
  addProduct,
  addQuote,
  decideQuote,
  acceptQuote,
  addInvoice,
  addInvoiceFromQuote,
  addPayment,
  transitionPayment,
  addSubscription,
  addPaymentLink,
  addBuyerToken,
  replayOrRun,
}
