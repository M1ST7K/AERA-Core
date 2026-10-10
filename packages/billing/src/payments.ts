import { createHash } from 'node:crypto'
import type { EntitlementRepository } from '@aera/entitlements'
import {
  CRM_EXTRA_SLOT_OPTIONS,
  PLAN_CODES,
  type CheckoutAttempt,
  type CheckoutSelection,
  type Payment,
  type PaymentAttempt,
  type PaymentWebhookEvent,
  type Subscription,
  type SubscriptionChangeRequest,
} from '@aera/domain'
import type { BillingFoundationService, CheckoutQuote } from './index'
import {
  isPaymentProviderEvent,
  PaymentProviderUnconfiguredError,
  type PaymentProvider,
  type PaymentProviderEvent,
  type ProviderWebhookRequest,
} from './provider'

export interface PaymentRepository {
  claimCheckoutAttempt(
    attempt: CheckoutAttempt,
  ): Promise<{ outcome: 'CREATED' | 'EXISTING' | 'OPEN_CONFLICT'; attempt: CheckoutAttempt }>
  saveCheckoutAttempt(attempt: CheckoutAttempt): Promise<void>
  getCheckoutAttempt(
    workspaceId: string,
    checkoutAttemptId: string,
  ): Promise<CheckoutAttempt | null>
  getCheckoutAttemptByIdempotencyKey(
    workspaceId: string,
    idempotencyKey: string,
  ): Promise<CheckoutAttempt | null>
  getPendingCheckoutAttempt(workspaceId: string): Promise<CheckoutAttempt | null>
  listPayments(workspaceId: string): Promise<Payment[]>
  getPaymentByProviderId(provider: string, providerPaymentId: string): Promise<Payment | null>
  savePayment(payment: Payment): Promise<void>
  savePaymentAttempt(attempt: PaymentAttempt): Promise<void>
  claimSubscriptionChange(request: SubscriptionChangeRequest): Promise<{
    outcome: 'CREATED' | 'EXISTING' | 'OPEN_CONFLICT'
    request: SubscriptionChangeRequest
  }>
  saveSubscriptionChange(request: SubscriptionChangeRequest): Promise<void>
  getSubscriptionChange(
    workspaceId: string,
    changeRequestId: string,
  ): Promise<SubscriptionChangeRequest | null>
  getSubscriptionChangeByIdempotencyKey(
    workspaceId: string,
    idempotencyKey: string,
  ): Promise<SubscriptionChangeRequest | null>
  getPendingSubscriptionChange(workspaceId: string): Promise<SubscriptionChangeRequest | null>
  claimWebhookEvent(
    event: PaymentWebhookEvent,
  ): Promise<{ outcome: 'CREATED' | 'EXISTING'; event: PaymentWebhookEvent }>
  saveWebhookEvent(event: PaymentWebhookEvent): Promise<void>
  getWebhookEventById(eventId: string): Promise<PaymentWebhookEvent | null>
  claimFailedWebhookForRetry(eventId: string, provider: string): Promise<PaymentWebhookEvent | null>
  listWebhookEventsForWorkspace(workspaceId: string, limit?: number): Promise<PaymentWebhookEvent[]>
}

export class PaymentConflictError extends Error {
  constructor(
    readonly code:
      | 'CHECKOUT_IDEMPOTENCY_CONFLICT'
      | 'CHECKOUT_NOT_FOUND'
      | 'CHECKOUT_ALREADY_ACTIVE'
      | 'CHECKOUT_IN_PROGRESS'
      | 'CHECKOUT_AMOUNT_MISMATCH'
      | 'PROVIDER_SUBSCRIPTION_MISMATCH'
      | 'PAYMENT_NOT_FOUND'
      | 'REFUND_AMOUNT_INVALID'
      | 'WEBHOOK_REPLAY_CONFLICT'
      | 'WEBHOOK_NOT_FOUND'
      | 'WEBHOOK_RETRY_NOT_ALLOWED'
      | 'WEBHOOK_WORKSPACE_MISMATCH'
      | 'SUBSCRIPTION_CHANGE_NOT_FOUND'
      | 'SUBSCRIPTION_CHANGE_MISMATCH'
      | 'SUBSCRIPTION_CHANGE_IDEMPOTENCY_CONFLICT'
      | 'SUBSCRIPTION_CHANGE_NOT_ALLOWED'
      | 'SUBSCRIPTION_CHANGE_NOOP'
      | 'WORKSPACE_INACTIVE',
  ) {
    super(code)
    this.name = 'PaymentConflictError'
  }
}

export class PaymentValidationError extends Error {
  constructor(
    readonly code:
      | 'INVALID_CHECKOUT_SELECTION'
      | 'IDEMPOTENCY_KEY_REQUIRED'
      | 'INVALID_PROVIDER_EVENT'
      | 'DOWNGRADE_KEEP_SELECTION_REQUIRED'
      | 'INVALID_KEEP_INTEGRATION_SELECTION'
      | 'CHECKOUT_CAPACITY_BELOW_USAGE',
  ) {
    super(code)
    this.name = 'PaymentValidationError'
  }
}

export type SubscriptionChangeResult = Pick<
  SubscriptionChangeRequest,
  'id' | 'mode' | 'status' | 'targetPlanId' | 'targetTotalCrmSlots' | 'effectiveAt'
>

export type CheckoutResult = Pick<
  CheckoutAttempt,
  'id' | 'status' | 'amountMinor' | 'currency' | 'redirectUrl' | 'expiresAt'
>

function fingerprint(selection: CheckoutSelection): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        planCode: selection.planCode,
        billingPeriod: selection.billingPeriod,
        extraCrmSlots: selection.extraCrmSlots,
      }),
    )
    .digest('hex')
}

function changeFingerprint(
  selection: CheckoutSelection,
  keepIntegrationIds: readonly string[],
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        planCode: selection.planCode,
        billingPeriod: selection.billingPeriod,
        extraCrmSlots: selection.extraCrmSlots,
        keepIntegrationIds: [...keepIntegrationIds].sort(),
      }),
    )
    .digest('hex')
}

function changeResult(request: SubscriptionChangeRequest): SubscriptionChangeResult {
  return {
    id: request.id,
    mode: request.mode,
    status: request.status,
    targetPlanId: request.targetPlanId,
    targetTotalCrmSlots: request.targetTotalCrmSlots,
    effectiveAt: request.effectiveAt,
  }
}

function assertSelection(selection: CheckoutSelection): void {
  if (!(CRM_EXTRA_SLOT_OPTIONS as readonly number[]).includes(selection.extraCrmSlots))
    throw new PaymentValidationError('INVALID_CHECKOUT_SELECTION')
}

function providerTimestamp(value: string): number {
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) throw new PaymentValidationError('INVALID_PROVIDER_EVENT')
  return parsed
}

function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJsonValue)
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>
    return Object.fromEntries(
      Object.keys(object)
        .sort()
        .map((key) => [key, canonicalJsonValue(object[key])]),
    )
  }
  return value
}

function stableJson(value: unknown): string {
  return JSON.stringify(canonicalJsonValue(value))
}

function providerEventIsStale(subscription: Subscription, occurredAt: string): boolean {
  const incoming = providerTimestamp(occurredAt)
  if (subscription.providerStateUpdatedAt === null) return false
  return incoming < providerTimestamp(subscription.providerStateUpdatedAt)
}

function assertProviderPeriod(start: string, end: string): void {
  if (providerTimestamp(end) <= providerTimestamp(start))
    throw new PaymentValidationError('INVALID_PROVIDER_EVENT')
}

function checkoutResult(attempt: CheckoutAttempt): CheckoutResult {
  return {
    id: attempt.id,
    status: attempt.status,
    amountMinor: attempt.amountMinor,
    currency: attempt.currency,
    redirectUrl: attempt.redirectUrl,
    expiresAt: attempt.expiresAt,
  }
}

export class PaymentService {
  constructor(
    private readonly billing: BillingFoundationService,
    private readonly repo: PaymentRepository,
    private readonly entitlements: EntitlementRepository,
    private readonly provider: PaymentProvider,
    private readonly ids: {
      checkout: () => string
      payment: () => string
      paymentAttempt: () => string
      subscriptionChange: () => string
      webhook: () => string
    },
    private readonly hooks: {
      applyCrmSelection?: (
        workspaceId: string,
        keepIntegrationIds: readonly string[],
      ) => Promise<void>
      currentCrmUsage?: (workspaceId: string) => Promise<number>
    } = {},
  ) {}

  get providerConfigured(): boolean {
    return this.provider.configured
  }

  async createCheckout(input: {
    workspaceId: string
    selection: CheckoutSelection
    idempotencyKey: string
    successUrl: string
    cancelUrl: string
    at: Date
  }): Promise<CheckoutResult> {
    if (!this.provider.configured) throw new PaymentProviderUnconfiguredError()
    assertSelection(input.selection)
    const idempotencyKey = input.idempotencyKey.trim()
    if (!idempotencyKey) throw new PaymentValidationError('IDEMPOTENCY_KEY_REQUIRED')
    const requestFingerprint = fingerprint(input.selection)

    const existing = await this.repo.getCheckoutAttemptByIdempotencyKey(
      input.workspaceId,
      idempotencyKey,
    )
    if (existing) {
      if (existing.requestFingerprint !== requestFingerprint)
        throw new PaymentConflictError('CHECKOUT_IDEMPOTENCY_CONFLICT')
      if (existing.status === 'CREATED')
        return this.openProviderCheckout(existing, input.successUrl, input.cancelUrl, input.at)
      return checkoutResult(existing)
    }

    const current = await this.billing.ensureSubscription(input.workspaceId, input.at)
    if (
      current.status === 'ACTIVE' ||
      current.status === 'PAST_DUE' ||
      current.status === 'GRACE_PERIOD'
    )
      throw new PaymentConflictError('CHECKOUT_ALREADY_ACTIVE')

    const quote: CheckoutQuote = await this.billing.quoteCheckout(input.selection, input.at)
    const currentCrmUsage = this.hooks.currentCrmUsage
      ? await this.hooks.currentCrmUsage(input.workspaceId)
      : 0
    if (currentCrmUsage > quote.totalCrmSlots)
      throw new PaymentValidationError('CHECKOUT_CAPACITY_BELOW_USAGE')

    const attempt: CheckoutAttempt = {
      id: this.ids.checkout(),
      workspaceId: input.workspaceId,
      subscriptionId: current.id,
      idempotencyKey,
      requestFingerprint,
      planId: quote.plan.id,
      planPriceId: quote.planPrice.id,
      crmAddonPriceId: quote.crmAddonPrice?.id ?? null,
      extraCrmSlots: input.selection.extraCrmSlots,
      billingPeriod: quote.billingPeriod,
      amountMinor: quote.amountMinor,
      currency: quote.currency,
      provider: this.provider.key,
      status: 'CREATED',
      providerSessionId: null,
      redirectUrl: null,
      expiresAt: null,
      completedAt: null,
      createdAt: input.at.toISOString(),
      updatedAt: input.at.toISOString(),
    }

    const claim = await this.repo.claimCheckoutAttempt(attempt)
    if (claim.outcome === 'OPEN_CONFLICT') throw new PaymentConflictError('CHECKOUT_IN_PROGRESS')
    if (claim.attempt.requestFingerprint !== requestFingerprint)
      throw new PaymentConflictError('CHECKOUT_IDEMPOTENCY_CONFLICT')
    if (claim.outcome === 'EXISTING' && claim.attempt.status !== 'CREATED')
      return checkoutResult(claim.attempt)
    return this.openProviderCheckout(claim.attempt, input.successUrl, input.cancelUrl, input.at)
  }

  private async openProviderCheckout(
    attempt: CheckoutAttempt,
    successUrl: string,
    cancelUrl: string,
    at: Date,
  ): Promise<CheckoutResult> {
    let session: Awaited<ReturnType<PaymentProvider['createCheckout']>>
    try {
      // Provider adapters must make createCheckout idempotent by checkoutAttemptId.
      // This lets a CREATED attempt recover after a process crash without duplicating money intent.
      session = await this.provider.createCheckout({
        checkoutAttemptId: attempt.id,
        workspaceId: attempt.workspaceId,
        subscriptionId: attempt.subscriptionId,
        amountMinor: attempt.amountMinor,
        currency: attempt.currency,
        description: `AERA ${attempt.planId} / ${attempt.billingPeriod}`,
        successUrl,
        cancelUrl,
        metadata: {
          planId: attempt.planId,
          planPriceId: attempt.planPriceId,
          crmAddonPriceId: attempt.crmAddonPriceId,
          extraCrmSlots: attempt.extraCrmSlots,
          billingPeriod: attempt.billingPeriod,
        },
      })
    } catch (error) {
      await this.repo.saveCheckoutAttempt({
        ...attempt,
        status: 'FAILED',
        updatedAt: at.toISOString(),
      })
      throw error
    }

    const pending: CheckoutAttempt = {
      ...attempt,
      status: 'PROVIDER_PENDING',
      providerSessionId: session.providerSessionId,
      redirectUrl: session.redirectUrl,
      expiresAt: session.expiresAt,
      updatedAt: at.toISOString(),
    }
    // If this persistence fails, leave the durable attempt in CREATED. The caller may retry
    // the same Idempotency-Key and the provider adapter must return the same logical session.
    await this.repo.saveCheckoutAttempt(pending)
    return checkoutResult(pending)
  }

  async checkoutStatus(workspaceId: string, checkoutAttemptId: string): Promise<CheckoutResult> {
    const attempt = await this.repo.getCheckoutAttempt(workspaceId, checkoutAttemptId)
    if (!attempt) throw new PaymentConflictError('CHECKOUT_NOT_FOUND')
    return checkoutResult(attempt)
  }

  async pendingCheckout(workspaceId: string): Promise<CheckoutResult | null> {
    const attempt = await this.repo.getPendingCheckoutAttempt(workspaceId)
    return attempt ? checkoutResult(attempt) : null
  }

  async paymentHistory(workspaceId: string): Promise<Payment[]> {
    return this.repo.listPayments(workspaceId)
  }

  async pendingSubscriptionChange(workspaceId: string): Promise<SubscriptionChangeResult | null> {
    const request = await this.repo.getPendingSubscriptionChange(workspaceId)
    return request ? changeResult(request) : null
  }

  async requestSubscriptionChange(input: {
    workspaceId: string
    selection: CheckoutSelection
    idempotencyKey: string
    activeBusinessIntegrationIds: readonly string[]
    keepIntegrationIds: readonly string[]
    at: Date
  }): Promise<SubscriptionChangeResult> {
    if (!this.provider.configured) throw new PaymentProviderUnconfiguredError()
    assertSelection(input.selection)
    const idempotencyKey = input.idempotencyKey.trim()
    if (!idempotencyKey) throw new PaymentValidationError('IDEMPOTENCY_KEY_REQUIRED')

    const current = await this.billing.paidConfiguration(input.workspaceId)
    if (
      !current ||
      current.subscription.status !== 'ACTIVE' ||
      current.subscription.cancelAtPeriodEnd ||
      !current.subscription.providerSubscriptionId
    )
      throw new PaymentConflictError('SUBSCRIPTION_CHANGE_NOT_ALLOWED')

    const target = await this.billing.quoteCheckout(input.selection, input.at)
    if (
      current.planPrice.id === target.planPrice.id &&
      (current.addonPrice?.id ?? null) === (target.crmAddonPrice?.id ?? null)
    )
      throw new PaymentConflictError('SUBSCRIPTION_CHANGE_NOOP')

    const currentRank = PLAN_CODES.indexOf(current.plan.code)
    const targetRank = PLAN_CODES.indexOf(target.plan.code)
    const reducesPlan = targetRank < currentRank
    const reducesCrm = target.totalCrmSlots < current.crmItem.quantity
    const mode = reducesPlan || reducesCrm ? 'NEXT_PERIOD' : 'IMMEDIATE'
    if (mode === 'NEXT_PERIOD' && current.subscription.currentPeriodEnd === null)
      throw new PaymentConflictError('SUBSCRIPTION_CHANGE_NOT_ALLOWED')

    const active = [...new Set(input.activeBusinessIntegrationIds)]
    const keep = [...new Set(input.keepIntegrationIds)]
    if (keep.some((id) => !active.includes(id)))
      throw new PaymentValidationError('INVALID_KEEP_INTEGRATION_SELECTION')
    if (reducesCrm && active.length > target.totalCrmSlots) {
      if (keep.length !== target.totalCrmSlots)
        throw new PaymentValidationError('DOWNGRADE_KEEP_SELECTION_REQUIRED')
    } else if (keep.length > 0) {
      throw new PaymentValidationError('INVALID_KEEP_INTEGRATION_SELECTION')
    }

    const requestFingerprint = changeFingerprint(input.selection, keep)
    const existing = await this.repo.getSubscriptionChangeByIdempotencyKey(
      input.workspaceId,
      idempotencyKey,
    )
    if (existing) {
      if (existing.requestFingerprint !== requestFingerprint)
        throw new PaymentConflictError('SUBSCRIPTION_CHANGE_IDEMPOTENCY_CONFLICT')
      if (existing.status === 'REQUESTED')
        return this.openProviderSubscriptionChange(existing, current.subscription, input.at)
      return changeResult(existing)
    }

    const request: SubscriptionChangeRequest = {
      id: this.ids.subscriptionChange(),
      workspaceId: input.workspaceId,
      subscriptionId: current.subscription.id,
      idempotencyKey,
      requestFingerprint,
      mode,
      status: 'REQUESTED',
      fromPlanPriceId: current.planPrice.id,
      fromAddonPriceId: current.addonPrice?.id ?? null,
      fromTotalCrmSlots: current.crmItem.quantity,
      targetPlanId: target.plan.id,
      targetPlanPriceId: target.planPrice.id,
      targetAddonPriceId: target.crmAddonPrice?.id ?? null,
      targetExtraCrmSlots: input.selection.extraCrmSlots,
      targetTotalCrmSlots: target.totalCrmSlots,
      keepIntegrationIds: keep,
      provider: this.provider.key,
      providerChangeId: null,
      effectiveAt: null,
      createdAt: input.at.toISOString(),
      updatedAt: input.at.toISOString(),
      appliedAt: null,
    }

    const claim = await this.repo.claimSubscriptionChange(request)
    if (claim.outcome === 'OPEN_CONFLICT')
      throw new PaymentConflictError('SUBSCRIPTION_CHANGE_NOT_ALLOWED')
    if (claim.request.requestFingerprint !== requestFingerprint)
      throw new PaymentConflictError('SUBSCRIPTION_CHANGE_IDEMPOTENCY_CONFLICT')
    if (claim.outcome === 'EXISTING' && claim.request.status !== 'REQUESTED')
      return changeResult(claim.request)
    return this.openProviderSubscriptionChange(claim.request, current.subscription, input.at)
  }

  private async openProviderSubscriptionChange(
    request: SubscriptionChangeRequest,
    subscription: Subscription,
    at: Date,
  ): Promise<SubscriptionChangeResult> {
    if (request.provider !== this.provider.key || !subscription.providerSubscriptionId)
      throw new PaymentConflictError('PROVIDER_SUBSCRIPTION_MISMATCH')

    let providerResult: Awaited<ReturnType<PaymentProvider['changeSubscription']>>
    try {
      // Provider adapters must make this idempotent by changeRequestId. A REQUESTED row can
      // therefore recover after a crash between the provider response and our durable update.
      providerResult = await this.provider.changeSubscription({
        changeRequestId: request.id,
        providerSubscriptionId: subscription.providerSubscriptionId,
        mode: request.mode,
        currentPeriodEnd: subscription.currentPeriodEnd,
        target: {
          planId: request.targetPlanId,
          planPriceId: request.targetPlanPriceId,
          crmAddonPriceId: request.targetAddonPriceId,
          extraCrmSlots: request.targetExtraCrmSlots,
          totalCrmSlots: request.targetTotalCrmSlots,
        },
        keepIntegrationIds: request.keepIntegrationIds,
      })
      if (!providerResult.providerChangeId.trim())
        throw new PaymentValidationError('INVALID_PROVIDER_EVENT')
      if (providerResult.effectiveAt !== null) providerTimestamp(providerResult.effectiveAt)
      if (
        request.mode === 'NEXT_PERIOD' &&
        subscription.currentPeriodEnd !== null &&
        providerResult.effectiveAt !== null &&
        providerTimestamp(providerResult.effectiveAt) <
          providerTimestamp(subscription.currentPeriodEnd)
      )
        throw new PaymentValidationError('INVALID_PROVIDER_EVENT')
    } catch (error) {
      await this.repo.saveSubscriptionChange({
        ...request,
        status: 'FAILED',
        updatedAt: at.toISOString(),
      })
      throw error
    }

    const accepted: SubscriptionChangeRequest = {
      ...request,
      status: 'PROVIDER_ACCEPTED',
      providerChangeId: providerResult.providerChangeId,
      effectiveAt:
        providerResult.effectiveAt ??
        (request.mode === 'IMMEDIATE' ? at.toISOString() : subscription.currentPeriodEnd),
      updatedAt: at.toISOString(),
    }
    // Persistence failure intentionally leaves REQUESTED durable. Same Idempotency-Key retries
    // the same provider changeRequestId instead of minting a second commercial operation.
    await this.repo.saveSubscriptionChange(accepted)
    return changeResult(accepted)
  }

  async scheduleCancellation(workspaceId: string, at: Date): Promise<Subscription> {
    if (!this.provider.configured) throw new PaymentProviderUnconfiguredError()
    if (await this.repo.getPendingSubscriptionChange(workspaceId))
      throw new PaymentConflictError('SUBSCRIPTION_CHANGE_NOT_ALLOWED')
    const current = (await this.billing.workspaceState(workspaceId)).subscription
    if (!current?.providerSubscriptionId || current.status !== 'ACTIVE')
      throw new PaymentConflictError('PROVIDER_SUBSCRIPTION_MISMATCH')
    if (current.cancelAtPeriodEnd) return current
    await this.provider.scheduleCancellation(current.providerSubscriptionId)
    return this.billing.updateSubscriptionLifecycle({
      workspaceId,
      status: 'ACTIVE',
      cancelAtPeriodEnd: true,
      at,
    })
  }

  async resumeSubscription(workspaceId: string, at: Date): Promise<Subscription> {
    if (!this.provider.configured) throw new PaymentProviderUnconfiguredError()
    const current = (await this.billing.workspaceState(workspaceId)).subscription
    if (!current?.providerSubscriptionId || current.status !== 'ACTIVE')
      throw new PaymentConflictError('PROVIDER_SUBSCRIPTION_MISMATCH')
    if (!current.cancelAtPeriodEnd) return current

    // Persist the enabling transition first. PostgreSQL serializes this write against the
    // workspace lifecycle row, so once deletion has fenced the workspace the provider is never
    // resumed. If this write wins first, deletion sees cancelAtPeriodEnd=false and refuses.
    const resumed = await this.billing.updateSubscriptionLifecycle({
      workspaceId,
      status: 'ACTIVE',
      cancelAtPeriodEnd: false,
      at,
    })
    try {
      await this.provider.resumeSubscription(current.providerSubscriptionId)
      return resumed
    } catch (error) {
      // Provider failed after the local reservation. Restore the last provider-confirmed safe
      // state; tightening cancellation remains allowed while a deletion fence is active.
      await this.billing.updateSubscriptionLifecycle({
        workspaceId,
        status: 'ACTIVE',
        cancelAtPeriodEnd: true,
        at,
      })
      throw error
    }
  }

  async handleWebhook(
    request: ProviderWebhookRequest,
    receivedAt: Date,
  ): Promise<{ duplicate: boolean; processed: boolean }> {
    const normalized = await this.provider.parseWebhook(request)
    const payload = structuredClone(normalized) as unknown as Record<string, unknown>
    const seed: PaymentWebhookEvent = {
      id: this.ids.webhook(),
      provider: this.provider.key,
      providerEventId: normalized.providerEventId,
      type: normalized.type,
      payload,
      receivedAt: receivedAt.toISOString(),
      processedAt: null,
      status: 'RECEIVED',
      error: null,
      attempts: 0,
    }
    const claim = await this.repo.claimWebhookEvent(seed)
    if (
      claim.outcome === 'EXISTING' &&
      (claim.event.type !== seed.type ||
        stableJson(claim.event.payload) !== stableJson(seed.payload))
    )
      throw new PaymentConflictError('WEBHOOK_REPLAY_CONFLICT')
    if (
      claim.outcome === 'EXISTING' &&
      (claim.event.status === 'PROCESSED' || claim.event.status === 'IGNORED')
    )
      return { duplicate: true, processed: claim.event.status === 'PROCESSED' }

    let processing: PaymentWebhookEvent
    if (claim.outcome === 'EXISTING') {
      if (claim.event.status === 'RECEIVED') return { duplicate: true, processed: false }
      const retryClaim = await this.repo.claimFailedWebhookForRetry(
        claim.event.id,
        this.provider.key,
      )
      if (!retryClaim) {
        const latest = await this.repo.getWebhookEventById(claim.event.id)
        return { duplicate: true, processed: latest?.status === 'PROCESSED' }
      }
      processing = retryClaim
    } else {
      processing = {
        ...claim.event,
        attempts: claim.event.attempts + 1,
        error: null,
      }
      await this.repo.saveWebhookEvent(processing)
    }

    try {
      await this.applyProviderEvent(processing.payload as PaymentProviderEvent, receivedAt)
      await this.repo.saveWebhookEvent({
        ...processing,
        status: 'PROCESSED',
        processedAt: receivedAt.toISOString(),
        error: null,
      })
      return { duplicate: claim.outcome === 'EXISTING', processed: true }
    } catch (error) {
      await this.repo.saveWebhookEvent({
        ...processing,
        status: 'FAILED',
        processedAt: receivedAt.toISOString(),
        error: error instanceof Error ? error.message.slice(0, 1000) : 'UNKNOWN',
      })
      throw error
    }
  }

  async webhookHistory(
    workspaceId: string,
    limit = 50,
  ): Promise<
    Array<{
      id: string
      provider: string
      providerEventId: string
      type: string
      status: PaymentWebhookEvent['status']
      receivedAt: string
      processedAt: string | null
      error: string | null
      attempts: number
    }>
  > {
    const events = await this.repo.listWebhookEventsForWorkspace(workspaceId, limit)
    return events
      .filter(
        (event) =>
          isPaymentProviderEvent(event.payload) && event.payload.workspaceId === workspaceId,
      )
      .slice(0, Math.max(1, Math.min(limit, 100)))
      .map(({ payload: _payload, ...event }) => event)
  }

  async retryWebhook(
    workspaceId: string,
    eventId: string,
    at: Date,
  ): Promise<{ eventId: string; processed: true; attempts: number }> {
    const stored = await this.repo.getWebhookEventById(eventId)
    if (!stored) throw new PaymentConflictError('WEBHOOK_NOT_FOUND')
    if (stored.status !== 'FAILED') throw new PaymentConflictError('WEBHOOK_RETRY_NOT_ALLOWED')
    if (stored.provider !== this.provider.key)
      throw new PaymentConflictError('WEBHOOK_RETRY_NOT_ALLOWED')
    if (!isPaymentProviderEvent(stored.payload))
      throw new PaymentConflictError('WEBHOOK_RETRY_NOT_ALLOWED')
    if (stored.payload.workspaceId !== workspaceId)
      throw new PaymentConflictError('WEBHOOK_WORKSPACE_MISMATCH')

    const processing = await this.repo.claimFailedWebhookForRetry(eventId, this.provider.key)
    if (!processing) throw new PaymentConflictError('WEBHOOK_RETRY_NOT_ALLOWED')

    try {
      await this.applyProviderEvent(processing.payload as PaymentProviderEvent, at)
      const processed: PaymentWebhookEvent = {
        ...processing,
        status: 'PROCESSED',
        processedAt: at.toISOString(),
        error: null,
      }
      await this.repo.saveWebhookEvent(processed)
      return { eventId: processed.id, processed: true, attempts: processed.attempts }
    } catch (error) {
      await this.repo.saveWebhookEvent({
        ...processing,
        status: 'FAILED',
        processedAt: at.toISOString(),
        error: error instanceof Error ? error.message.slice(0, 1000) : 'UNKNOWN',
      })
      throw error
    }
  }

  private async applyProviderEvent(event: PaymentProviderEvent, at: Date): Promise<void> {
    if (event.type === 'payment.succeeded') return this.applyPaymentSucceeded(event, at)
    if (event.type === 'payment.failed') return this.applyPaymentFailed(event, at)
    if (event.type === 'payment.refunded') return this.applyRefund(event, at)
    if (event.type === 'subscription.configuration_changed')
      return this.applySubscriptionConfigurationChanged(event, at)

    const current = (await this.billing.workspaceState(event.workspaceId)).subscription
    if (!current || current.providerSubscriptionId !== event.providerSubscriptionId)
      throw new PaymentConflictError('PROVIDER_SUBSCRIPTION_MISMATCH')
    if (providerEventIsStale(current, event.occurredAt)) return

    await this.billing.updateSubscriptionLifecycle({
      workspaceId: event.workspaceId,
      status: event.status,
      ...(event.currentPeriodStart !== null
        ? { currentPeriodStart: event.currentPeriodStart }
        : {}),
      ...(event.currentPeriodEnd !== null ? { currentPeriodEnd: event.currentPeriodEnd } : {}),
      ...(event.status === 'CANCELED'
        ? { cancelAtPeriodEnd: false, canceledAt: event.occurredAt }
        : {}),
      providerStateUpdatedAt: event.occurredAt,
      at,
    })
  }

  private async applySubscriptionConfigurationChanged(
    event: Extract<PaymentProviderEvent, { type: 'subscription.configuration_changed' }>,
    at: Date,
  ): Promise<void> {
    assertProviderPeriod(event.currentPeriodStart, event.currentPeriodEnd)
    const request = await this.repo.getSubscriptionChange(event.workspaceId, event.changeRequestId)
    if (!request) throw new PaymentConflictError('SUBSCRIPTION_CHANGE_NOT_FOUND')

    if (
      request.provider !== this.provider.key ||
      request.targetPlanId !== event.planId ||
      request.targetPlanPriceId !== event.planPriceId ||
      request.targetAddonPriceId !== event.crmAddonPriceId ||
      request.targetExtraCrmSlots !== event.extraCrmSlots
    )
      throw new PaymentConflictError('SUBSCRIPTION_CHANGE_MISMATCH')

    const state = await this.billing.workspaceState(event.workspaceId)
    const current = state.subscription
    if (!current || current.providerSubscriptionId !== event.providerSubscriptionId)
      throw new PaymentConflictError('PROVIDER_SUBSCRIPTION_MISMATCH')
    if (providerEventIsStale(current, event.occurredAt)) return

    if (request.status === 'APPLIED') return
    if (request.status !== 'PROVIDER_ACCEPTED')
      throw new PaymentConflictError('SUBSCRIPTION_CHANGE_NOT_ALLOWED')
    if (
      request.mode === 'NEXT_PERIOD' &&
      (request.effectiveAt === null ||
        providerTimestamp(event.currentPeriodStart) < providerTimestamp(request.effectiveAt))
    )
      throw new PaymentConflictError('SUBSCRIPTION_CHANGE_NOT_ALLOWED')

    const activated = await this.billing.activatePaidSubscription({
      workspaceId: event.workspaceId,
      planId: request.targetPlanId,
      planPriceId: request.targetPlanPriceId,
      crmAddonPriceId: request.targetAddonPriceId,
      extraCrmSlots: request.targetExtraCrmSlots,
      providerCustomerId: current.providerCustomerId,
      providerSubscriptionId: current.providerSubscriptionId,
      providerStateUpdatedAt: event.occurredAt,
      currentPeriodStart: event.currentPeriodStart,
      currentPeriodEnd: event.currentPeriodEnd,
      at,
    })
    await this.writeCommercialEntitlements({
      workspaceId: event.workspaceId,
      subscriptionId: activated.subscription.id,
      crmItemId: activated.crmItem.id,
      totalCrmSlots: activated.crmItem.quantity,
      startsAt: event.currentPeriodStart,
      endsAt: event.currentPeriodEnd,
      createdAt: at.toISOString(),
    })
    if (request.keepIntegrationIds.length > 0) {
      if (!this.hooks.applyCrmSelection)
        throw new Error('CRM downgrade application hook is not configured')
      await this.hooks.applyCrmSelection(event.workspaceId, request.keepIntegrationIds)
    }
    await this.repo.saveSubscriptionChange({
      ...request,
      status: 'APPLIED',
      effectiveAt: request.effectiveAt ?? event.occurredAt,
      appliedAt: event.occurredAt,
      updatedAt: at.toISOString(),
    })
  }

  private async applyPaymentSucceeded(
    event: Extract<PaymentProviderEvent, { type: 'payment.succeeded' }>,
    at: Date,
  ): Promise<void> {
    const current = (await this.billing.workspaceState(event.workspaceId)).subscription
    if (!current) throw new PaymentConflictError('CHECKOUT_NOT_FOUND')
    assertProviderPeriod(event.periodStart, event.periodEnd)
    const staleLifecycle = providerEventIsStale(current, event.occurredAt)

    const checkout = event.checkoutAttemptId
      ? await this.repo.getCheckoutAttempt(event.workspaceId, event.checkoutAttemptId)
      : null

    if (event.checkoutAttemptId && !checkout) throw new PaymentConflictError('CHECKOUT_NOT_FOUND')

    let amountMinor: number
    let activated: Awaited<
      ReturnType<BillingFoundationService['activatePaidSubscription']>
    > | null = null

    if (checkout) {
      if (
        checkout.provider !== this.provider.key ||
        checkout.amountMinor !== event.amountMinor ||
        checkout.currency !== event.currency
      )
        throw new PaymentConflictError('CHECKOUT_AMOUNT_MISMATCH')

      if (!event.providerSubscriptionId)
        throw new PaymentConflictError('PROVIDER_SUBSCRIPTION_MISMATCH')
      amountMinor = checkout.amountMinor
      if (!staleLifecycle)
        activated = await this.billing.activatePaidSubscription({
          workspaceId: event.workspaceId,
          planId: checkout.planId,
          planPriceId: checkout.planPriceId,
          crmAddonPriceId: checkout.crmAddonPriceId,
          extraCrmSlots: checkout.extraCrmSlots,
          providerCustomerId: event.providerCustomerId,
          providerSubscriptionId: event.providerSubscriptionId,
          providerStateUpdatedAt: event.occurredAt,
          currentPeriodStart: event.periodStart,
          currentPeriodEnd: event.periodEnd,
          at,
        })
      await this.repo.saveCheckoutAttempt({
        ...checkout,
        status: 'SUCCEEDED',
        completedAt: event.occurredAt,
        updatedAt: at.toISOString(),
      })
    } else {
      if (
        current.providerSubscriptionId &&
        current.providerSubscriptionId !== event.providerSubscriptionId
      )
        throw new PaymentConflictError('PROVIDER_SUBSCRIPTION_MISMATCH')
      const config = await this.billing.paidConfiguration(event.workspaceId)
      if (!config || config.amountMinor !== event.amountMinor)
        throw new PaymentConflictError('CHECKOUT_AMOUNT_MISMATCH')
      amountMinor = config.amountMinor
      if (!staleLifecycle)
        await this.billing.updateSubscriptionLifecycle({
          workspaceId: event.workspaceId,
          status: 'ACTIVE',
          currentPeriodStart: event.periodStart,
          currentPeriodEnd: event.periodEnd,
          cancelAtPeriodEnd: false,
          canceledAt: null,
          providerStateUpdatedAt: event.occurredAt,
          at,
        })
    }

    const existing = await this.repo.getPaymentByProviderId(
      this.provider.key,
      event.providerPaymentId,
    )
    const settledStatus =
      existing?.status === 'REFUNDED' || existing?.status === 'PARTIALLY_REFUNDED'
        ? existing.status
        : 'SUCCEEDED'
    const payment: Payment = {
      id: existing?.id ?? this.ids.payment(),
      workspaceId: event.workspaceId,
      subscriptionId: current.id,
      checkoutAttemptId: checkout?.id ?? existing?.checkoutAttemptId ?? null,
      provider: this.provider.key,
      providerPaymentId: event.providerPaymentId,
      providerInvoiceId: event.providerInvoiceId,
      amountMinor,
      currency: event.currency,
      status: settledStatus,
      refundedAmountMinor: existing?.refundedAmountMinor ?? 0,
      documentUrl: event.documentUrl ?? existing?.documentUrl ?? null,
      createdAt: existing?.createdAt ?? event.occurredAt,
      paidAt: event.occurredAt,
      failedAt: null,
      updatedAt: at.toISOString(),
    }
    await this.repo.savePayment(payment)
    await this.repo.savePaymentAttempt({
      id: this.ids.paymentAttempt(),
      workspaceId: event.workspaceId,
      paymentId: payment.id,
      provider: this.provider.key,
      providerAttemptId: event.providerAttemptId,
      status: 'SUCCEEDED',
      failureCode: null,
      startedAt: event.occurredAt,
      finishedAt: event.occurredAt,
      createdAt: event.occurredAt,
    })

    if (staleLifecycle) return
    const config = activated ?? (await this.billing.paidConfiguration(event.workspaceId))
    if (!config) throw new Error('Paid configuration missing after successful payment')
    await this.writeCommercialEntitlements({
      workspaceId: event.workspaceId,
      subscriptionId: config.subscription.id,
      crmItemId: config.crmItem.id,
      totalCrmSlots: config.crmItem.quantity,
      startsAt: event.periodStart,
      createdAt: at.toISOString(),
    })
  }

  private async applyPaymentFailed(
    event: Extract<PaymentProviderEvent, { type: 'payment.failed' }>,
    at: Date,
  ): Promise<void> {
    const current = (await this.billing.workspaceState(event.workspaceId)).subscription
    if (!current) throw new PaymentConflictError('CHECKOUT_NOT_FOUND')
    const staleLifecycle = providerEventIsStale(current, event.occurredAt)
    const checkout = event.checkoutAttemptId
      ? await this.repo.getCheckoutAttempt(event.workspaceId, event.checkoutAttemptId)
      : null
    if (event.checkoutAttemptId) {
      if (
        !checkout ||
        checkout.provider !== this.provider.key ||
        checkout.amountMinor !== event.amountMinor ||
        checkout.currency !== event.currency
      )
        throw new PaymentConflictError('CHECKOUT_AMOUNT_MISMATCH')
    } else {
      const config = await this.billing.paidConfiguration(event.workspaceId)
      if (!config || config.amountMinor !== event.amountMinor || event.currency !== 'RUB')
        throw new PaymentConflictError('CHECKOUT_AMOUNT_MISMATCH')
    }

    const existing = await this.repo.getPaymentByProviderId(
      this.provider.key,
      event.providerPaymentId,
    )
    const alreadySettled =
      existing?.status === 'SUCCEEDED' ||
      existing?.status === 'REFUNDED' ||
      existing?.status === 'PARTIALLY_REFUNDED'
    const payment: Payment = alreadySettled
      ? existing
      : {
          id: existing?.id ?? this.ids.payment(),
          workspaceId: event.workspaceId,
          subscriptionId: current.id,
          checkoutAttemptId: event.checkoutAttemptId ?? existing?.checkoutAttemptId ?? null,
          provider: this.provider.key,
          providerPaymentId: event.providerPaymentId,
          providerInvoiceId: existing?.providerInvoiceId ?? null,
          amountMinor: event.amountMinor,
          currency: event.currency,
          status: 'FAILED',
          refundedAmountMinor: existing?.refundedAmountMinor ?? 0,
          documentUrl: existing?.documentUrl ?? null,
          createdAt: existing?.createdAt ?? event.occurredAt,
          paidAt: existing?.paidAt ?? null,
          failedAt: event.occurredAt,
          updatedAt: at.toISOString(),
        }
    if (!alreadySettled) await this.repo.savePayment(payment)
    await this.repo.savePaymentAttempt({
      id: this.ids.paymentAttempt(),
      workspaceId: event.workspaceId,
      paymentId: payment.id,
      provider: this.provider.key,
      providerAttemptId: event.providerAttemptId,
      status: 'FAILED',
      failureCode: event.failureCode,
      startedAt: event.occurredAt,
      finishedAt: event.occurredAt,
      createdAt: event.occurredAt,
    })

    if (!alreadySettled && checkout) {
      if (checkout.status !== 'SUCCEEDED')
        await this.repo.saveCheckoutAttempt({
          ...checkout,
          status: 'FAILED',
          updatedAt: at.toISOString(),
        })
    }

    // Checkout-linked failures belong to an initial purchase attempt. They must never
    // degrade an already active subscription created by another successful checkout.
    if (
      !alreadySettled &&
      !staleLifecycle &&
      event.checkoutAttemptId === null &&
      current.status === 'ACTIVE'
    )
      await this.billing.updateSubscriptionLifecycle({
        workspaceId: event.workspaceId,
        status: 'PAST_DUE',
        providerStateUpdatedAt: event.occurredAt,
        at,
      })
  }

  private async applyRefund(
    event: Extract<PaymentProviderEvent, { type: 'payment.refunded' }>,
    at: Date,
  ): Promise<void> {
    const payment = await this.repo.getPaymentByProviderId(
      this.provider.key,
      event.providerPaymentId,
    )
    if (!payment) throw new PaymentConflictError('PAYMENT_NOT_FOUND')
    if (payment.status === 'REFUNDED' && event.refundedAmountMinor <= payment.refundedAmountMinor)
      return
    if (event.refundedAmountMinor < payment.refundedAmountMinor) return
    if (
      event.refundedAmountMinor < 0 ||
      event.refundedAmountMinor > payment.amountMinor ||
      (event.status === 'REFUNDED' && event.refundedAmountMinor !== payment.amountMinor) ||
      (event.status === 'PARTIALLY_REFUNDED' &&
        (event.refundedAmountMinor <= 0 || event.refundedAmountMinor >= payment.amountMinor))
    )
      throw new PaymentConflictError('REFUND_AMOUNT_INVALID')
    await this.repo.savePayment({
      ...payment,
      status: event.status,
      refundedAmountMinor: event.refundedAmountMinor,
      documentUrl: event.documentUrl ?? payment.documentUrl,
      updatedAt: at.toISOString(),
    })
  }

  private async writeCommercialEntitlements(input: {
    workspaceId: string
    subscriptionId: string
    crmItemId: string
    totalCrmSlots: number
    startsAt: string
    createdAt: string
  }): Promise<void> {
    // Every paid base plan includes exactly one CRM. Other START/BUSINESS/PRO feature
    // differences remain outside Phase 7 until an explicit plan→entitlements matrix is approved.
    await this.entitlements.saveGrant({
      id: `ent_plan_${input.subscriptionId}_crm_integrations_max`,
      workspaceId: input.workspaceId,
      key: 'crm.integrations.max',
      value: 1,
      sourceType: 'PLAN',
      sourceId: input.subscriptionId,
      startsAt: input.startsAt,
      endsAt: null,
      createdAt: input.createdAt,
    })

    const addonGrantId = `ent_addon_${input.crmItemId}_crm_integrations_max`
    if (input.totalCrmSlots > 1)
      await this.entitlements.saveGrant({
        id: addonGrantId,
        workspaceId: input.workspaceId,
        key: 'crm.integrations.max',
        value: input.totalCrmSlots,
        sourceType: 'ADDON',
        sourceId: input.crmItemId,
        startsAt: input.startsAt,
        endsAt: null,
        createdAt: input.createdAt,
      })
    else await this.entitlements.expireGrant(addonGrantId, input.workspaceId, input.startsAt)
  }
}

export function memoryPaymentRepository(): PaymentRepository {
  const checkouts = new Map<string, CheckoutAttempt>()
  const checkoutKeys = new Map<string, string>()
  const payments = new Map<string, Payment>()
  const paymentAttempts = new Map<string, PaymentAttempt>()
  const subscriptionChanges = new Map<string, SubscriptionChangeRequest>()
  const subscriptionChangeKeys = new Map<string, string>()
  const webhooks = new Map<string, PaymentWebhookEvent>()

  return {
    async claimCheckoutAttempt(attempt) {
      const key = `${attempt.workspaceId}:${attempt.idempotencyKey}`
      const existingId = checkoutKeys.get(key)
      if (existingId)
        return { outcome: 'EXISTING', attempt: structuredClone(checkouts.get(existingId)!) }

      const open = [...checkouts.values()].find(
        (candidate) =>
          candidate.workspaceId === attempt.workspaceId &&
          (candidate.status === 'CREATED' || candidate.status === 'PROVIDER_PENDING'),
      )
      if (open) return { outcome: 'OPEN_CONFLICT', attempt: structuredClone(open) }

      checkoutKeys.set(key, attempt.id)
      checkouts.set(attempt.id, structuredClone(attempt))
      return { outcome: 'CREATED', attempt: structuredClone(attempt) }
    },
    async saveCheckoutAttempt(attempt) {
      checkouts.set(attempt.id, structuredClone(attempt))
    },
    async getCheckoutAttempt(workspaceId, checkoutAttemptId) {
      const attempt = checkouts.get(checkoutAttemptId)
      return attempt?.workspaceId === workspaceId ? structuredClone(attempt) : null
    },
    async getCheckoutAttemptByIdempotencyKey(workspaceId, idempotencyKey) {
      const id = checkoutKeys.get(`${workspaceId}:${idempotencyKey}`)
      const attempt = id ? checkouts.get(id) : undefined
      return attempt ? structuredClone(attempt) : null
    },
    async getPendingCheckoutAttempt(workspaceId) {
      const pending = [...checkouts.values()]
        .filter(
          (attempt) =>
            attempt.workspaceId === workspaceId &&
            (attempt.status === 'CREATED' || attempt.status === 'PROVIDER_PENDING'),
        )
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
      return pending ? structuredClone(pending) : null
    },
    async listPayments(workspaceId) {
      return [...payments.values()]
        .filter((payment) => payment.workspaceId === workspaceId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map((payment) => structuredClone(payment))
    },
    async getPaymentByProviderId(provider, providerPaymentId) {
      const found = [...payments.values()].find(
        (payment) =>
          payment.provider === provider && payment.providerPaymentId === providerPaymentId,
      )
      return found ? structuredClone(found) : null
    },
    async savePayment(payment) {
      const existing = [...payments.values()].find(
        (candidate) =>
          candidate.provider === payment.provider &&
          candidate.providerPaymentId === payment.providerPaymentId,
      )
      payments.set(
        existing?.id ?? payment.id,
        structuredClone({ ...payment, id: existing?.id ?? payment.id }),
      )
    },
    async savePaymentAttempt(attempt) {
      const key = `${attempt.provider}:${attempt.providerAttemptId}`
      const existing = [...paymentAttempts.values()].find(
        (candidate) => `${candidate.provider}:${candidate.providerAttemptId}` === key,
      )
      paymentAttempts.set(
        existing?.id ?? attempt.id,
        structuredClone({ ...attempt, id: existing?.id ?? attempt.id }),
      )
    },
    async claimSubscriptionChange(request) {
      const key = `${request.workspaceId}:${request.idempotencyKey}`
      const existingId = subscriptionChangeKeys.get(key)
      if (existingId)
        return {
          outcome: 'EXISTING',
          request: structuredClone(subscriptionChanges.get(existingId)!),
        }

      const open = [...subscriptionChanges.values()].find(
        (candidate) =>
          candidate.workspaceId === request.workspaceId &&
          (candidate.status === 'REQUESTED' || candidate.status === 'PROVIDER_ACCEPTED'),
      )
      if (open)
        return {
          outcome: 'OPEN_CONFLICT',
          request: structuredClone(open),
        }

      subscriptionChangeKeys.set(key, request.id)
      subscriptionChanges.set(request.id, structuredClone(request))
      return { outcome: 'CREATED', request: structuredClone(request) }
    },
    async saveSubscriptionChange(request) {
      subscriptionChanges.set(request.id, structuredClone(request))
    },
    async getSubscriptionChange(workspaceId, changeRequestId) {
      const request = subscriptionChanges.get(changeRequestId)
      return request?.workspaceId === workspaceId ? structuredClone(request) : null
    },
    async getSubscriptionChangeByIdempotencyKey(workspaceId, idempotencyKey) {
      const id = subscriptionChangeKeys.get(`${workspaceId}:${idempotencyKey}`)
      const request = id ? subscriptionChanges.get(id) : undefined
      return request ? structuredClone(request) : null
    },
    async getPendingSubscriptionChange(workspaceId) {
      const pending = [...subscriptionChanges.values()]
        .filter(
          (request) =>
            request.workspaceId === workspaceId &&
            (request.status === 'REQUESTED' || request.status === 'PROVIDER_ACCEPTED'),
        )
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
      return pending ? structuredClone(pending) : null
    },
    async claimWebhookEvent(event) {
      const key = `${event.provider}:${event.providerEventId}`
      const existing = webhooks.get(key)
      if (existing) return { outcome: 'EXISTING', event: structuredClone(existing) }
      webhooks.set(key, structuredClone(event))
      return { outcome: 'CREATED', event: structuredClone(event) }
    },
    async saveWebhookEvent(event) {
      webhooks.set(`${event.provider}:${event.providerEventId}`, structuredClone(event))
    },
    async getWebhookEventById(eventId) {
      const event = [...webhooks.values()].find((candidate) => candidate.id === eventId)
      return event ? structuredClone(event) : null
    },
    async claimFailedWebhookForRetry(eventId, provider) {
      const entry = [...webhooks.entries()].find(
        ([, candidate]) =>
          candidate.id === eventId &&
          candidate.provider === provider &&
          candidate.status === 'FAILED',
      )
      if (!entry) return null
      const [key, current] = entry
      const claimed: PaymentWebhookEvent = {
        ...current,
        attempts: current.attempts + 1,
        processedAt: null,
        status: 'RECEIVED',
        error: null,
      }
      webhooks.set(key, structuredClone(claimed))
      return structuredClone(claimed)
    },
    async listWebhookEventsForWorkspace(workspaceId, limit = 50) {
      return [...webhooks.values()]
        .filter(
          (event) =>
            typeof event.payload['workspaceId'] === 'string' &&
            event.payload['workspaceId'] === workspaceId,
        )
        .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))
        .slice(0, Math.max(1, Math.min(limit, 100)))
        .map((event) => structuredClone(event))
    },
  }
}
