import type { PaymentRepository } from '@aera/billing'
import type {
  BillingInvoice,
  CheckoutAttempt,
  Payment,
  PaymentAttempt,
  PaymentRefund,
  PaymentWebhookEvent,
} from '@aera/domain'
import { and, eq, gt, inArray, isNull, lte, or, sql } from 'drizzle-orm'
import type { AeraDatabase } from './store'
import * as s from './schema'

const iso = (value: string): string => new Date(value).toISOString()
const isoOrNull = (value: string | null): string | null => (value === null ? null : iso(value))

function checkout(row: typeof s.checkoutAttempts.$inferSelect): CheckoutAttempt {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    actorUserId: row.actorUserId,
    planId: row.planId,
    planCode: row.planCode as CheckoutAttempt['planCode'],
    planPriceId: row.planPriceId,
    amountMinor: row.amountMinor,
    currency: row.currency as 'RUB',
    status: row.status,
    providerSessionId: row.providerSessionId,
    redirectUrl: row.redirectUrl,
    createdAt: iso(row.createdAt),
    expiresAt: isoOrNull(row.expiresAt),
    completedAt: isoOrNull(row.completedAt),
    failureCode: row.failureCode,
  }
}

function webhook(row: typeof s.paymentWebhookEvents.$inferSelect): PaymentWebhookEvent {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    provider: row.provider,
    providerEventId: row.providerEventId,
    type: row.type,
    payload: row.payload as Record<string, unknown>,
    receivedAt: iso(row.receivedAt),
    processingStartedAt: isoOrNull(row.processingStartedAt),
    processedAt: isoOrNull(row.processedAt),
    status: row.status,
    error: row.error,
    attempts: row.attempts,
  }
}

function payment(row: typeof s.payments.$inferSelect): Payment {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    subscriptionId: row.subscriptionId,
    checkoutAttemptId: row.checkoutAttemptId,
    providerPaymentId: row.providerPaymentId,
    amountMinor: row.amountMinor,
    refundedMinor: row.refundedMinor,
    currency: row.currency as 'RUB',
    status: row.status,
    createdAt: iso(row.createdAt),
    paidAt: isoOrNull(row.paidAt),
    failedAt: isoOrNull(row.failedAt),
  }
}

function invoice(row: typeof s.billingInvoices.$inferSelect): BillingInvoice {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    subscriptionId: row.subscriptionId,
    providerInvoiceId: row.providerInvoiceId,
    amountMinor: row.amountMinor,
    currency: row.currency as 'RUB',
    status: row.status,
    periodStart: isoOrNull(row.periodStart),
    periodEnd: isoOrNull(row.periodEnd),
    createdAt: iso(row.createdAt),
    paidAt: isoOrNull(row.paidAt),
  }
}

function attempt(row: typeof s.paymentAttempts.$inferSelect): PaymentAttempt {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    invoiceId: row.invoiceId,
    providerAttemptId: row.providerAttemptId,
    status: row.status,
    startedAt: iso(row.startedAt),
    finishedAt: isoOrNull(row.finishedAt),
    failureCode: row.failureCode,
  }
}

export class DrizzlePaymentRepository implements PaymentRepository {
  constructor(private readonly db: AeraDatabase) {}

  async findOpenCheckout(workspaceId: string, at: Date) {
    const atIso = at.toISOString()
    const [row] = await this.db
      .select()
      .from(s.checkoutAttempts)
      .where(
        and(
          eq(s.checkoutAttempts.workspaceId, workspaceId),
          inArray(s.checkoutAttempts.status, ['CREATED', 'REDIRECTED']),
          or(isNull(s.checkoutAttempts.expiresAt), gt(s.checkoutAttempts.expiresAt, atIso)),
        ),
      )
      .limit(1)
    return row ? checkout(row) : null
  }

  async getCheckoutAttempt(id: string) {
    const [row] = await this.db
      .select()
      .from(s.checkoutAttempts)
      .where(eq(s.checkoutAttempts.id, id))
      .limit(1)
    return row ? checkout(row) : null
  }

  async saveCheckoutAttempt(value: CheckoutAttempt) {
    const [existing] = await this.db
      .select({ workspaceId: s.checkoutAttempts.workspaceId })
      .from(s.checkoutAttempts)
      .where(eq(s.checkoutAttempts.id, value.id))
      .limit(1)
    if (existing && existing.workspaceId !== value.workspaceId)
      throw new Error('Cross-workspace checkout mutation rejected')
    await this.db
      .insert(s.checkoutAttempts)
      .values(value)
      .onConflictDoUpdate({
        target: s.checkoutAttempts.id,
        set: {
          status: value.status,
          providerSessionId: value.providerSessionId,
          redirectUrl: value.redirectUrl,
          expiresAt: value.expiresAt,
          completedAt: value.completedAt,
          failureCode: value.failureCode,
        },
      })
  }

  async recordWebhook(value: PaymentWebhookEvent) {
    await this.db
      .insert(s.paymentWebhookEvents)
      .values(value)
      .onConflictDoNothing({ target: s.paymentWebhookEvents.providerEventId })
    const [row] = await this.db
      .select()
      .from(s.paymentWebhookEvents)
      .where(eq(s.paymentWebhookEvents.providerEventId, value.providerEventId))
      .limit(1)
    if (!row) throw new Error('Webhook event was not persisted')
    return webhook(row)
  }

  async claimWebhook(providerEventId: string, at: Date, processingLeaseMs: number) {
    const staleBefore = new Date(at.getTime() - processingLeaseMs).toISOString()
    const [row] = await this.db
      .update(s.paymentWebhookEvents)
      .set({
        status: 'PROCESSING',
        attempts: sql`${s.paymentWebhookEvents.attempts} + 1`,
        error: null,
        processingStartedAt: at.toISOString(),
        processedAt: null,
      })
      .where(
        and(
          eq(s.paymentWebhookEvents.providerEventId, providerEventId),
          or(
            inArray(s.paymentWebhookEvents.status, ['RECEIVED', 'FAILED']),
            and(
              eq(s.paymentWebhookEvents.status, 'PROCESSING'),
              or(
                isNull(s.paymentWebhookEvents.processingStartedAt),
                lte(s.paymentWebhookEvents.processingStartedAt, staleBefore),
              ),
            ),
          ),
        ),
      )
      .returning()
    return row ? webhook(row) : null
  }

  async markWebhookProcessed(providerEventId: string, at: Date) {
    await this.db
      .update(s.paymentWebhookEvents)
      .set({ status: 'PROCESSED', processedAt: at.toISOString(), error: null })
      .where(eq(s.paymentWebhookEvents.providerEventId, providerEventId))
  }

  async markWebhookFailed(providerEventId: string, error: string, _at: Date) {
    await this.db
      .update(s.paymentWebhookEvents)
      .set({ status: 'FAILED', processingStartedAt: null, processedAt: null, error })
      .where(eq(s.paymentWebhookEvents.providerEventId, providerEventId))
  }

  async getPaymentByProviderId(providerPaymentId: string) {
    const [row] = await this.db
      .select()
      .from(s.payments)
      .where(eq(s.payments.providerPaymentId, providerPaymentId))
      .limit(1)
    return row ? payment(row) : null
  }

  async savePayment(value: Payment) {
    const [existing] = await this.db
      .select({
        id: s.payments.id,
        workspaceId: s.payments.workspaceId,
        subscriptionId: s.payments.subscriptionId,
      })
      .from(s.payments)
      .where(eq(s.payments.providerPaymentId, value.providerPaymentId))
      .limit(1)
    if (
      existing &&
      (existing.workspaceId !== value.workspaceId ||
        existing.subscriptionId !== value.subscriptionId ||
        existing.id !== value.id)
    )
      throw new Error('Payment identity mutation rejected')
    await this.db
      .insert(s.payments)
      .values(value)
      .onConflictDoUpdate({
        target: s.payments.providerPaymentId,
        set: {
          checkoutAttemptId: value.checkoutAttemptId,
          amountMinor: value.amountMinor,
          refundedMinor: value.refundedMinor,
          currency: value.currency,
          status: value.status,
          paidAt: value.paidAt,
          failedAt: value.failedAt,
        },
      })
  }

  async getInvoiceByProviderId(providerInvoiceId: string) {
    const [row] = await this.db
      .select()
      .from(s.billingInvoices)
      .where(eq(s.billingInvoices.providerInvoiceId, providerInvoiceId))
      .limit(1)
    return row ? invoice(row) : null
  }

  async saveInvoice(value: BillingInvoice) {
    const [existing] = await this.db
      .select({
        id: s.billingInvoices.id,
        workspaceId: s.billingInvoices.workspaceId,
        subscriptionId: s.billingInvoices.subscriptionId,
      })
      .from(s.billingInvoices)
      .where(eq(s.billingInvoices.providerInvoiceId, value.providerInvoiceId))
      .limit(1)
    if (
      existing &&
      (existing.workspaceId !== value.workspaceId ||
        existing.subscriptionId !== value.subscriptionId ||
        existing.id !== value.id)
    )
      throw new Error('Invoice identity mutation rejected')
    await this.db
      .insert(s.billingInvoices)
      .values(value)
      .onConflictDoUpdate({
        target: s.billingInvoices.providerInvoiceId,
        set: {
          amountMinor: value.amountMinor,
          currency: value.currency,
          status: value.status,
          periodStart: value.periodStart,
          periodEnd: value.periodEnd,
          paidAt: value.paidAt,
        },
      })
  }

  async getPaymentAttemptByProviderId(providerAttemptId: string) {
    const [row] = await this.db
      .select()
      .from(s.paymentAttempts)
      .where(eq(s.paymentAttempts.providerAttemptId, providerAttemptId))
      .limit(1)
    return row ? attempt(row) : null
  }

  async savePaymentAttempt(value: PaymentAttempt) {
    const [existing] = await this.db
      .select({
        id: s.paymentAttempts.id,
        workspaceId: s.paymentAttempts.workspaceId,
        invoiceId: s.paymentAttempts.invoiceId,
      })
      .from(s.paymentAttempts)
      .where(eq(s.paymentAttempts.providerAttemptId, value.providerAttemptId))
      .limit(1)
    if (
      existing &&
      (existing.workspaceId !== value.workspaceId ||
        existing.invoiceId !== value.invoiceId ||
        existing.id !== value.id)
    )
      throw new Error('Payment attempt identity mutation rejected')
    await this.db
      .insert(s.paymentAttempts)
      .values(value)
      .onConflictDoUpdate({
        target: s.paymentAttempts.providerAttemptId,
        set: {
          status: value.status,
          finishedAt: value.finishedAt,
          failureCode: value.failureCode,
        },
      })
  }

  async applyRefund(input: { refund: PaymentRefund; providerPaymentId: string }): Promise<Payment> {
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(s.payments)
        .where(eq(s.payments.providerPaymentId, input.providerPaymentId))
        .limit(1)
        .for('update')
      if (!row || row.id !== input.refund.paymentId || row.workspaceId !== input.refund.workspaceId)
        throw new Error('Refund payment identity mismatch')

      const [inserted] = await tx
        .insert(s.paymentRefunds)
        .values(input.refund)
        .onConflictDoNothing({ target: s.paymentRefunds.providerEventId })
        .returning({ id: s.paymentRefunds.id })

      if (!inserted) return payment(row)

      const refundedMinor = row.refundedMinor + input.refund.amountMinor
      if (refundedMinor > row.amountMinor) throw new Error('Refund exceeds captured payment amount')
      const status =
        refundedMinor >= row.amountMinor ? 'REFUNDED' : 'PARTIALLY_REFUNDED'
      const [updated] = await tx
        .update(s.payments)
        .set({ refundedMinor, status })
        .where(eq(s.payments.id, row.id))
        .returning()
      if (!updated) throw new Error('Refund payment update failed')
      return payment(updated)
    })
  }

}
