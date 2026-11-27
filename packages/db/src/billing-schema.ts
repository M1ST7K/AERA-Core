import { sql } from 'drizzle-orm'
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core'
import { BILLING_CURRENCIES, BILLING_PERIODS, CATALOG_VERSIONS } from '@aera/domain'
import { workspaces } from './schema'

const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' })

export const subscriptionStatus = pgEnum('subscription_status', [
  'NONE',
  'TRIALING',
  'ACTIVE',
  'PAST_DUE',
  'GRACE_PERIOD',
  'CANCELED',
  'EXPIRED',
])
export const subscriptionItemType = pgEnum('subscription_item_type', [
  'BASE_PLAN',
  'CRM_SLOT',
  'AI_REQUEST_PACK',
])
export const checkoutAttemptStatus = pgEnum('checkout_attempt_status', [
  'CREATED',
  'PROVIDER_PENDING',
  'SUCCEEDED',
  'FAILED',
  'CANCELED',
])
export const paymentStatus = pgEnum('payment_status', [
  'PENDING',
  'SUCCEEDED',
  'FAILED',
  'PARTIALLY_REFUNDED',
  'REFUNDED',
])
export const paymentAttemptStatus = pgEnum('payment_attempt_status', [
  'PENDING',
  'SUCCEEDED',
  'FAILED',
])
export const paymentWebhookEventStatus = pgEnum('payment_webhook_event_status', [
  'RECEIVED',
  'PROCESSED',
  'FAILED',
])
/** Concrete provider identity is persisted at the billing boundary, never in generic domain. */
export const paymentProvider = pgEnum('payment_provider', [
  'YOOKASSA',
  'TBANK',
  'CLOUDPAYMENTS',
  'PRODAMUS',
])

export const plans = pgTable(
  'plans',
  {
    id: text('id').primaryKey(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    active: boolean('active').notNull().default(true),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('plans_code_uq').on(table.code),
    index('plans_active_idx').on(table.active),
  ],
)

export const planPrices = pgTable(
  'plan_prices',
  {
    id: text('id').primaryKey(),
    planId: text('plan_id')
      .notNull()
      .references(() => plans.id, { onDelete: 'restrict' }),
    currency: text('currency', { enum: BILLING_CURRENCIES }).notNull().default('RUB'),
    amountMinor: integer('amount_minor').notNull(),
    billingPeriod: text('billing_period', { enum: BILLING_PERIODS }).notNull().default('MONTH'),
    activeFrom: tstz('active_from').notNull(),
    activeUntil: tstz('active_until'),
    createdAt: tstz('created_at').notNull().defaultNow(),
    catalogVersion: text('catalog_version', { enum: CATALOG_VERSIONS })
      .notNull()
      .default('2026-10'),
  },
  (table) => [
    uniqueIndex('plan_prices_version_uq').on(
      table.planId,
      table.currency,
      table.billingPeriod,
      table.activeFrom,
    ),
    index('plan_prices_lookup_idx').on(
      table.planId,
      table.currency,
      table.billingPeriod,
      table.activeFrom,
    ),
    check('plan_prices_billing_period_check', sql`${table.billingPeriod} in ('MONTH', 'YEAR')`),
    check('plan_prices_currency_check', sql`${table.currency} in ('RUB', 'USD')`),
    check('plan_prices_amount_check', sql`${table.amountMinor} > 0`),
    check(
      'plan_prices_catalog_version_check',
      sql`${table.catalogVersion} in ('2026-10', '2026-11', '2026-12')`,
    ),
    check(
      'plan_prices_interval_check',
      sql`${table.activeUntil} is null or ${table.activeUntil} > ${table.activeFrom}`,
    ),
  ],
)

/**
 * Versioned paid integration-capacity unit. A price row always represents exactly one integration;
 * the selected number of paid integrations lives on SubscriptionItem / CheckoutAttempt.
 */
export const integrationSlotPrices = pgTable(
  'integration_slot_prices',
  {
    id: text('id').primaryKey(),
    unitSlots: integer('unit_slots').notNull().default(1),
    currency: text('currency', { enum: BILLING_CURRENCIES }).notNull().default('RUB'),
    amountMinor: integer('amount_minor').notNull(),
    billingPeriod: text('billing_period', { enum: BILLING_PERIODS }).notNull().default('MONTH'),
    activeFrom: tstz('active_from').notNull(),
    activeUntil: tstz('active_until'),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('integration_slot_prices_version_uq').on(
      table.unitSlots,
      table.currency,
      table.billingPeriod,
      table.activeFrom,
    ),
    index('integration_slot_prices_lookup_idx').on(
      table.unitSlots,
      table.currency,
      table.billingPeriod,
      table.activeFrom,
    ),
    check('integration_slot_prices_unit_check', sql`${table.unitSlots} = 1`),
    check(
      'integration_slot_prices_billing_period_check',
      sql`${table.billingPeriod} in ('MONTH', 'YEAR')`,
    ),
    check('integration_slot_prices_currency_check', sql`${table.currency} in ('RUB', 'USD')`),
    check('integration_slot_prices_amount_check', sql`${table.amountMinor} > 0`),
    check(
      'integration_slot_prices_interval_check',
      sql`${table.activeUntil} is null or ${table.activeUntil} > ${table.activeFrom}`,
    ),
  ],
)

/** Historical versioned price for one pack of +500 monthly AI requests. */
export const aiRequestPackPrices = pgTable(
  'ai_request_pack_prices',
  {
    id: text('id').primaryKey(),
    unitRequests: integer('unit_requests').notNull().default(1000),
    currency: text('currency', { enum: BILLING_CURRENCIES }).notNull().default('RUB'),
    amountMinor: integer('amount_minor').notNull(),
    billingPeriod: text('billing_period', { enum: BILLING_PERIODS }).notNull().default('MONTH'),
    activeFrom: tstz('active_from').notNull(),
    activeUntil: tstz('active_until'),
    createdAt: tstz('created_at').notNull().defaultNow(),
    catalogVersion: text('catalog_version', { enum: CATALOG_VERSIONS })
      .notNull()
      .default('2026-10'),
  },
  (table) => [
    uniqueIndex('ai_request_pack_prices_version_uq').on(
      table.unitRequests,
      table.currency,
      table.billingPeriod,
      table.activeFrom,
    ),
    index('ai_request_pack_prices_lookup_idx').on(
      table.unitRequests,
      table.currency,
      table.billingPeriod,
      table.activeFrom,
    ),
    check(
      'ai_request_pack_prices_unit_check',
      sql`${table.unitRequests} in (500, 1000, 2000, 5000)`,
    ),
    check(
      'ai_request_pack_prices_catalog_version_check',
      sql`${table.catalogVersion} in ('2026-10', '2026-11', '2026-12')`,
    ),
    check(
      'ai_request_pack_prices_billing_period_check',
      sql`${table.billingPeriod} in ('MONTH', 'YEAR')`,
    ),
    check('ai_request_pack_prices_currency_check', sql`${table.currency} in ('RUB', 'USD')`),
    check('ai_request_pack_prices_amount_check', sql`${table.amountMinor} > 0`),
    check(
      'ai_request_pack_prices_interval_check',
      sql`${table.activeUntil} is null or ${table.activeUntil} > ${table.activeFrom}`,
    ),
  ],
)

export const subscriptions = pgTable(
  'subscriptions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'restrict' }),
    planId: text('plan_id').references(() => plans.id, { onDelete: 'restrict' }),
    status: subscriptionStatus('status').notNull().default('NONE'),
    currentPeriodStart: tstz('current_period_start'),
    currentPeriodEnd: tstz('current_period_end'),
    trialStart: tstz('trial_start'),
    trialEnd: tstz('trial_end'),
    cancelAtPeriodEnd: boolean('cancel_at_period_end').notNull().default(false),
    canceledAt: tstz('canceled_at'),
    provider: paymentProvider('provider'),
    providerCustomerId: text('provider_customer_id'),
    providerSubscriptionId: text('provider_subscription_id'),
    providerStateUpdatedAt: tstz('provider_state_updated_at'),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('subscriptions_workspace_uq').on(table.workspaceId),
    uniqueIndex('subscriptions_provider_subscription_uq')
      .on(table.provider, table.providerSubscriptionId)
      .where(sql`${table.providerSubscriptionId} is not null`),
    index('subscriptions_status_idx').on(table.status),
    check(
      'subscriptions_period_check',
      sql`${table.currentPeriodEnd} is null or ${table.currentPeriodStart} is not null`,
    ),
    check(
      'subscriptions_period_order_check',
      sql`${table.currentPeriodEnd} is null or ${table.currentPeriodEnd} > ${table.currentPeriodStart}`,
    ),
    check(
      'subscriptions_trial_check',
      sql`(${table.trialStart} is null and ${table.trialEnd} is null) or (${table.trialStart} is not null and ${table.trialEnd} > ${table.trialStart})`,
    ),
  ],
)

export const subscriptionItems = pgTable(
  'subscription_items',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'restrict' }),
    subscriptionId: text('subscription_id')
      .notNull()
      .references(() => subscriptions.id, { onDelete: 'cascade' }),
    type: subscriptionItemType('type').notNull(),
    planPriceId: text('plan_price_id').references(() => planPrices.id, { onDelete: 'restrict' }),
    integrationSlotPriceId: text('integration_slot_price_id').references(
      () => integrationSlotPrices.id,
      { onDelete: 'restrict' },
    ),
    aiRequestPackPriceId: text('ai_request_pack_price_id').references(
      () => aiRequestPackPrices.id,
      { onDelete: 'restrict' },
    ),
    quantity: integer('quantity').notNull(),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('subscription_items_type_uq').on(table.subscriptionId, table.type),
    index('subscription_items_workspace_idx').on(table.workspaceId),
    check(
      'subscription_items_shape_check',
      sql`(${table.type}::text = 'BASE_PLAN' and ${table.quantity} = 1 and ${table.planPriceId} is not null and ${table.integrationSlotPriceId} is null and ${table.aiRequestPackPriceId} is null) or (${table.type}::text = 'CRM_SLOT' and ${table.quantity} between 1 and 999 and ${table.planPriceId} is null and ${table.integrationSlotPriceId} is not null and ${table.aiRequestPackPriceId} is null) or (${table.type}::text = 'AI_REQUEST_PACK' and ${table.quantity} between 1 and 999 and ${table.planPriceId} is null and ${table.integrationSlotPriceId} is null and ${table.aiRequestPackPriceId} is not null)`,
    ),
  ],
)

export const checkoutAttempts = pgTable(
  'checkout_attempts',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'restrict' }),
    subscriptionId: text('subscription_id').references(() => subscriptions.id, {
      onDelete: 'restrict',
    }),
    provider: paymentProvider('provider').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    requestFingerprint: text('request_fingerprint').notNull(),
    status: checkoutAttemptStatus('status').notNull().default('CREATED'),
    planPriceId: text('plan_price_id')
      .notNull()
      .references(() => planPrices.id, { onDelete: 'restrict' }),
    integrationSlotPriceId: text('integration_slot_price_id').references(
      () => integrationSlotPrices.id,
      { onDelete: 'restrict' },
    ),
    integrationSlotQuantity: integer('integration_slot_quantity').notNull().default(0),
    aiRequestPackPriceId: text('ai_request_pack_price_id').references(
      () => aiRequestPackPrices.id,
      { onDelete: 'restrict' },
    ),
    aiRequestPackQuantity: integer('ai_request_pack_quantity').notNull().default(0),
    amountMinor: integer('amount_minor').notNull(),
    currency: text('currency', { enum: BILLING_CURRENCIES }).notNull().default('RUB'),
    providerCheckoutId: text('provider_checkout_id'),
    providerConfirmationUrl: text('provider_confirmation_url'),
    kind: text('kind', { enum: ['SUBSCRIPTION', 'ADDON'] })
      .notNull()
      .default('SUBSCRIPTION'),
    addonPeriodEnd: tstz('addon_period_end'),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('checkout_attempts_idempotency_uq').on(table.workspaceId, table.idempotencyKey),
    uniqueIndex('checkout_attempts_provider_checkout_uq')
      .on(table.provider, table.providerCheckoutId)
      .where(sql`${table.providerCheckoutId} is not null`),
    uniqueIndex('checkout_attempts_one_open_uq')
      .on(table.workspaceId)
      .where(sql`${table.status} in ('CREATED', 'PROVIDER_PENDING')`),
    index('checkout_attempts_status_idx').on(table.status),
    check('checkout_attempts_slots_check', sql`${table.integrationSlotQuantity} between 0 and 999`),
    check(
      'checkout_attempts_slot_price_shape_check',
      sql`(${table.integrationSlotQuantity} = 0 and ${table.integrationSlotPriceId} is null) or (${table.integrationSlotQuantity} between 1 and 999 and ${table.integrationSlotPriceId} is not null)`,
    ),
    check(
      'checkout_attempts_ai_packs_check',
      sql`${table.aiRequestPackQuantity} between 0 and 999`,
    ),
    check(
      'checkout_attempts_ai_pack_price_shape_check',
      sql`(${table.aiRequestPackQuantity} = 0 and ${table.aiRequestPackPriceId} is null) or (${table.aiRequestPackQuantity} between 1 and 999 and ${table.aiRequestPackPriceId} is not null)`,
    ),
    check('checkout_attempts_amount_check', sql`${table.amountMinor} > 0`),
    check('checkout_attempts_currency_check', sql`${table.currency} in ('RUB', 'USD')`),
    check(
      'checkout_attempts_kind_check',
      sql`(${table.kind} = 'SUBSCRIPTION' and ${table.addonPeriodEnd} is null) or (${table.kind} = 'ADDON' and ${table.addonPeriodEnd} is not null and ${table.integrationSlotQuantity} + ${table.aiRequestPackQuantity} > 0)`,
    ),
  ],
)

export const payments = pgTable(
  'payments',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'restrict' }),
    subscriptionId: text('subscription_id')
      .notNull()
      .references(() => subscriptions.id, { onDelete: 'restrict' }),
    checkoutAttemptId: text('checkout_attempt_id').references(() => checkoutAttempts.id, {
      onDelete: 'restrict',
    }),
    provider: paymentProvider('provider').notNull(),
    providerPaymentId: text('provider_payment_id').notNull(),
    status: paymentStatus('status').notNull(),
    amountMinor: integer('amount_minor').notNull(),
    currency: text('currency', { enum: BILLING_CURRENCIES }).notNull().default('RUB'),
    refundedAmountMinor: integer('refunded_amount_minor').notNull().default(0),
    paidAt: tstz('paid_at'),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('payments_provider_payment_uq').on(table.provider, table.providerPaymentId),
    index('payments_workspace_created_idx').on(table.workspaceId, table.createdAt),
    check('payments_amount_check', sql`${table.amountMinor} > 0`),
    check('payments_currency_check', sql`${table.currency} in ('RUB', 'USD')`),
    check(
      'payments_refund_check',
      sql`${table.refundedAmountMinor} >= 0 and ${table.refundedAmountMinor} <= ${table.amountMinor}`,
    ),
  ],
)

export const paymentAttempts = pgTable(
  'payment_attempts',
  {
    id: text('id').primaryKey(),
    paymentId: text('payment_id')
      .notNull()
      .references(() => payments.id, { onDelete: 'cascade' }),
    providerAttemptId: text('provider_attempt_id').notNull(),
    status: paymentAttemptStatus('status').notNull(),
    providerState: text('provider_state').notNull(),
    occurredAt: tstz('occurred_at').notNull(),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (table) => [uniqueIndex('payment_attempts_provider_attempt_uq').on(table.providerAttemptId)],
)

export const paymentWebhookEvents = pgTable(
  'payment_webhook_events',
  {
    id: text('id').primaryKey(),
    provider: paymentProvider('provider').notNull(),
    providerEventId: text('provider_event_id').notNull(),
    payloadHash: text('payload_hash').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    status: paymentWebhookEventStatus('status').notNull().default('RECEIVED'),
    eventType: text('event_type').notNull(),
    occurredAt: tstz('occurred_at').notNull(),
    processedAt: tstz('processed_at'),
    failureCode: text('failure_code'),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('payment_webhook_events_provider_event_uq').on(
      table.provider,
      table.providerEventId,
    ),
    index('payment_webhook_events_status_idx').on(table.status, table.createdAt),
  ],
)

/**
 * AI requests consumed by a workspace in one metering period (paid subscription period, or the
 * UTC calendar month without one). One row per workspace and period start.
 */
export const aiRequestUsage = pgTable(
  'ai_request_usage',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    periodStart: tstz('period_start').notNull(),
    periodEnd: tstz('period_end').notNull(),
    used: integer('used').notNull().default(0),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.periodStart] }),
    check('ai_request_usage_used_check', sql`${table.used} >= 0`),
    check('ai_request_usage_period_check', sql`${table.periodEnd} > ${table.periodStart}`),
  ],
)

export const aiAllowanceBucket = pgEnum('ai_allowance_bucket', [
  'FREE_ALLOWANCE',
  'PAID_PLAN_ALLOWANCE',
  'ADDON_ALLOWANCE',
])

/**
 * Append-only Ask metering ledger. Prompt/content is forbidden. The counter table remains the
 * atomic guard; this table explains which allowance bucket was consumed.
 */
export const aiUsageEvents = pgTable(
  'ai_usage_events',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    bucket: aiAllowanceBucket('bucket').notNull(),
    /** Credits taken by this event: 1 for a question, one per started minute for a call. */
    units: integer('units').notNull().default(1),
    at: tstz('at').notNull(),
  },
  (table) => [index('ai_usage_events_workspace_time_idx').on(table.workspaceId, table.at)],
)

/**
 * Model work done for a workspace, by volume only (tokens, audio length). No prompts, answers,
 * recordings, model or provider names. Cost is computed at read time from the operator's prices.
 */
export const aiSpendEvents = pgTable(
  'ai_spend_events',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    subjectId: text('subject_id'),
    promptTokens: integer('prompt_tokens'),
    completionTokens: integer('completion_tokens'),
    audioMs: integer('audio_ms'),
    at: tstz('at').notNull(),
  },
  (table) => [
    index('ai_spend_events_workspace_time_idx').on(table.workspaceId, table.at),
    check(
      'ai_spend_events_kind_check',
      sql`${table.kind} in ('ask', 'call_transcription', 'call_analysis', 'ticket_classify')`,
    ),
    check(
      'ai_spend_events_volume_check',
      sql`coalesce(${table.promptTokens}, 0) >= 0 and coalesce(${table.completionTokens}, 0) >= 0 and coalesce(${table.audioMs}, 0) >= 0`,
    ),
  ],
)

export const BILLING_TABLES = [
  plans,
  planPrices,
  integrationSlotPrices,
  aiRequestPackPrices,
  subscriptions,
  subscriptionItems,
  checkoutAttempts,
  payments,
  paymentAttempts,
  paymentWebhookEvents,
  aiRequestUsage,
  aiUsageEvents,
  aiSpendEvents,
] as const
