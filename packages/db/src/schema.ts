import { sql } from 'drizzle-orm'
import {
  bigint,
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

/**
 * Blueprint §56: canonical fields are relational; JSONB only where the shape is genuinely
 * variable (capabilities, mapping maps, sanitized attributes). Every tenant-owned table
 * carries workspace_id. Raw provider payloads live in separate storage, referenced by hash.
 */

const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' })

export const userStatus = pgEnum('user_status', ['ACTIVE', 'BLOCKED', 'DELETED'])
export const platformRole = pgEnum('platform_role', ['USER', 'ADMIN', 'SUPPORT'])
export const workspaceStatus = pgEnum('workspace_status', ['active', 'suspended', 'deleted'])
export const workspaceRole = pgEnum('workspace_role', ['owner', 'admin', 'member'])
export const workspaceMembershipStatus = pgEnum('workspace_membership_status', [
  'invited',
  'active',
  'suspended',
])
export const onboardingStep = pgEnum('onboarding_step', [
  'WORKSPACE_CREATED',
  'CRM_SELECTED',
  'CRM_CONNECTED',
  'MAPPING_REQUIRED',
  'MAPPING_COMPLETED',
  'SYNCING',
  'READY',
])
export const trialGrantSource = pgEnum('trial_grant_source', [
  'FIRST_INTEGRATION_ACTIVATED',
])
export const billingPeriod = pgEnum('billing_period', ['MONTH'])
export const subscriptionStatus = pgEnum('subscription_status', [
  'NONE',
  'TRIALING',
  'ACTIVE',
  'PAST_DUE',
  'GRACE_PERIOD',
  'CANCELED',
  'EXPIRED',
])
export const subscriptionItemType = pgEnum('subscription_item_type', ['BASE_PLAN', 'CRM_SLOT'])
export const checkoutAttemptStatus = pgEnum('checkout_attempt_status', [
  'CREATED',
  'PROVIDER_PENDING',
  'SUCCEEDED',
  'FAILED',
  'CANCELED',
  'EXPIRED',
])
export const paymentStatus = pgEnum('payment_status', [
  'PENDING',
  'PROCESSING',
  'SUCCEEDED',
  'FAILED',
  'CANCELED',
  'REFUNDED',
  'PARTIALLY_REFUNDED',
])
export const paymentAttemptStatus = pgEnum('payment_attempt_status', [
  'PENDING',
  'PROCESSING',
  'SUCCEEDED',
  'FAILED',
  'CANCELED',
])
export const webhookEventStatus = pgEnum('webhook_event_status', [
  'RECEIVED',
  'PROCESSED',
  'FAILED',
  'IGNORED',
])
export const subscriptionChangeMode = pgEnum('subscription_change_mode', [
  'IMMEDIATE',
  'NEXT_PERIOD',
])
export const subscriptionChangeStatus = pgEnum('subscription_change_status', [
  'REQUESTED',
  'PROVIDER_ACCEPTED',
  'APPLIED',
  'FAILED',
  'CANCELED',
])
export const integrationSlotStatus = pgEnum('integration_slot_status', [
  'AVAILABLE',
  'OCCUPIED',
  'SUSPENDED',
])
export const entitlementSourceType = pgEnum('entitlement_source_type', [
  'PLAN',
  'ADDON',
  'TRIAL',
  'PROMOTION',
  'MANUAL',
  'ENTERPRISE_AGREEMENT',
])
export const connectionKind = pgEnum('connection_kind', ['business', 'auxiliary'])
export const connectionStatus = pgEnum('connection_status', [
  'healthy',
  'degraded',
  'action_required',
  'syncing',
  'rate_limited',
  'disconnected',
])
export const processingStatus = pgEnum('processing_status', [
  'pending',
  'processed',
  'failed',
  'dead_lettered',
  'duplicate',
])
export const syncJobState = pgEnum('sync_job_state', [
  'queued',
  'running',
  'partial',
  'succeeded',
  'failed',
  'dead_lettered',
  'rate_limited',
  'auth_required',
  'mapping_required',
  'cancelled',
])
export const dqSeverity = pgEnum('dq_severity', ['critical', 'high', 'medium', 'low', 'info'])
export const notificationType = pgEnum('notification_type', [
  'TRIAL_ENDING',
  'PAYMENT_FAILED',
  'SUBSCRIPTION_EXPIRED',
  'CRM_DISCONNECTED',
  'CRM_AUTH_REQUIRED',
  'SYNC_FAILED',
  'INVITATION',
  'SECURITY_ALERT',
])
export const notificationSeverity = pgEnum('notification_severity', ['INFO', 'WARNING', 'CRITICAL'])
export const notificationEmailState = pgEnum('notification_email_state', [
  'PENDING',
  'PROCESSING',
  'SENT',
  'FAILED',
  'SKIPPED',
])

export const users = pgTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  displayName: text('display_name').notNull(),
  firstName: text('first_name').notNull(),
  lastName: text('last_name'),
  locale: text('locale').notNull().default('ru-RU'),
  timezone: text('timezone').notNull().default('Europe/Moscow'),
  emailVerifiedAt: tstz('email_verified_at'),
  status: userStatus('status').notNull().default('ACTIVE'),
  platformRole: platformRole('platform_role').notNull().default('USER'),
  createdAt: tstz('created_at').notNull().defaultNow(),
  updatedAt: tstz('updated_at').notNull().defaultNow(),
  /** Compatibility column while old Desktop clients migrate to status. */
  disabledAt: tstz('disabled_at'),
})

/** First-party password identity adapter. Only a memory-hard hash is stored. */
export const passwordCredentials = pgTable('password_credentials', {
  userId: text('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  passwordHash: text('password_hash').notNull(),
  updatedAt: tstz('updated_at').notNull().defaultNow(),
})

export const emailVerifications = pgTable(
  'email_verifications',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    createdAt: tstz('created_at').notNull(),
    expiresAt: tstz('expires_at').notNull(),
    usedAt: tstz('used_at'),
  },
  (t) => [
    index('email_verifications_user_idx').on(t.userId),
    index('email_verifications_expiry_idx').on(t.expiresAt),
  ],
)

export const emailChangeRequests = pgTable(
  'email_change_requests',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    createdAt: tstz('created_at').notNull(),
    expiresAt: tstz('expires_at').notNull(),
    usedAt: tstz('used_at'),
  },
  (t) => [
    index('email_change_requests_user_idx').on(t.userId),
    index('email_change_requests_expiry_idx').on(t.expiresAt),
  ],
)

export const passwordResets = pgTable(
  'password_resets',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    createdAt: tstz('created_at').notNull(),
    expiresAt: tstz('expires_at').notNull(),
    usedAt: tstz('used_at'),
  },
  (t) => [
    index('password_resets_user_idx').on(t.userId),
    index('password_resets_expiry_idx').on(t.expiresAt),
  ],
)

/**
 * Desktop sessions. Tokens are stored as SHA-256 hashes only; the access token is short-lived
 * and the refresh token rotates on every use (a replayed old refresh token revokes the session).
 */
export const authSessions = pgTable(
  'auth_sessions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    accessHash: text('access_hash').notNull().unique(),
    accessExpiresAt: tstz('access_expires_at').notNull(),
    refreshHash: text('refresh_hash').notNull().unique(),
    previousRefreshHash: text('previous_refresh_hash'),
    refreshExpiresAt: tstz('refresh_expires_at').notNull(),
    client: text('client').notNull(),
    deviceId: text('device_id').notNull(),
    ipHash: text('ip_hash'),
    userAgent: text('user_agent').notNull(),
    createdAt: tstz('created_at').notNull(),
    lastUsedAt: tstz('last_used_at').notNull(),
    revokedAt: tstz('revoked_at'),
    revokedReason: text('revoked_reason'),
  },
  (t) => [
    index('auth_sessions_user_idx').on(t.userId),
    index('auth_sessions_device_idx').on(t.userId, t.deviceId),
    index('auth_sessions_previous_refresh_idx').on(t.previousRefreshHash),
  ],
)

export const workspaces = pgTable(
  'workspaces',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    status: workspaceStatus('status').notNull().default('active'),
    baseCurrency: text('base_currency').notNull(),
    timezone: text('timezone').notNull(),
    locale: text('locale').notNull(),
    isDemo: boolean('is_demo').notNull().default(false),
    maxBusinessConnections: integer('max_business_connections').notNull().default(3),
    maxUsers: integer('max_users').notNull().default(5),
    maxLocations: integer('max_locations').notNull().default(3),
    historyDays: integer('history_days').notNull().default(90),
    aiEnabled: boolean('ai_enabled').notNull().default(false),
    advancedInsights: boolean('advanced_insights').notNull().default(false),
    exportEnabled: boolean('export_enabled').notNull().default(false),
    expectedBusinessSources: integer('expected_business_sources'),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('workspaces_status_idx').on(t.status),
    check(
      'workspaces_expected_business_sources_range',
      sql`${t.expectedBusinessSources} is null or (${t.expectedBusinessSources} >= 1 and ${t.expectedBusinessSources} <= ${t.maxBusinessConnections})`,
    ),
  ],
)

export const workspaceMemberships = pgTable(
  'workspace_memberships',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    // Users are owned by Identity; membership remains the canonical workspace ownership link.
    userId: text('user_id').notNull(),
    role: workspaceRole('role').notNull(),
    status: workspaceMembershipStatus('status').notNull().default('active'),
    invitedAt: tstz('invited_at'),
    joinedAt: tstz('joined_at'),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('workspace_memberships_workspace_user_unique').on(t.workspaceId, t.userId),
    index('workspace_memberships_user_idx').on(t.userId),
    index('workspace_memberships_workspace_status_idx').on(t.workspaceId, t.status),
  ],
)

export const workspaceInvites = pgTable(
  'workspace_invites',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    role: workspaceRole('role').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: tstz('expires_at').notNull(),
    acceptedAt: tstz('accepted_at'),
    revokedAt: tstz('revoked_at'),
    createdBy: text('created_by').notNull(),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('workspace_invites_open_email_unique')
      .on(t.workspaceId, t.email)
      .where(sql`${t.acceptedAt} is null and ${t.revokedAt} is null`),
    index('workspace_invites_workspace_idx').on(t.workspaceId, t.createdAt),
    index('workspace_invites_expiry_idx').on(t.expiresAt),
    check('workspace_invites_role_valid', sql`${t.role} in ('admin', 'member')`),
  ],
)

export const notifications = pgTable(
  'notifications',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
    type: notificationType('type').notNull(),
    severity: notificationSeverity('severity').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    actionUrl: text('action_url'),
    dedupeKey: text('dedupe_key').notNull(),
    createdAt: tstz('created_at').notNull(),
    inAppVisible: boolean('in_app_visible').notNull().default(true),
    readAt: tstz('read_at'),
    emailState: notificationEmailState('email_state').notNull().default('PENDING'),
    emailAttempts: integer('email_attempts').notNull().default(0),
    emailLastError: text('email_last_error'),
    emailNextAttemptAt: tstz('email_next_attempt_at'),
    emailSentAt: tstz('email_sent_at'),
    emailLeaseOwner: text('email_lease_owner'),
    emailLeaseUntil: tstz('email_lease_until'),
  },
  (t) => [
    uniqueIndex('notifications_user_dedupe_unique').on(t.userId, t.dedupeKey),
    index('notifications_user_created_idx').on(t.userId, t.createdAt),
    index('notifications_user_unread_idx').on(t.userId, t.readAt),
    index('notifications_email_due_idx').on(t.emailState, t.emailNextAttemptAt),
    index('notifications_workspace_idx').on(t.workspaceId, t.createdAt),
    check('notifications_email_attempts_non_negative', sql`${t.emailAttempts} >= 0`),
  ],
)

export const notificationPreferences = pgTable(
  'notification_preferences',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    type: notificationType('type').notNull(),
    emailEnabled: boolean('email_enabled').notNull().default(true),
    inAppEnabled: boolean('in_app_enabled').notNull().default(true),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.type] }),
    index('notification_preferences_user_idx').on(t.userId),
    check(
      'notification_preferences_security_mandatory',
      sql`${t.type} <> 'SECURITY_ALERT' or (${t.emailEnabled} = true and ${t.inAppEnabled} = true)`,
    ),
  ],
)

export const onboardingProgress = pgTable('onboarding_progress', {
  workspaceId: text('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  currentStep: onboardingStep('current_step').notNull().default('WORKSPACE_CREATED'),
  selectedProvider: text('selected_provider'),
  connectionCompleted: boolean('connection_completed').notNull().default(false),
  mappingCompleted: boolean('mapping_completed').notNull().default(false),
  statusesCompleted: boolean('statuses_completed').notNull().default(false),
  initialSyncCompleted: boolean('initial_sync_completed').notNull().default(false),
  completedAt: tstz('completed_at'),
  updatedAt: tstz('updated_at').notNull().defaultNow(),
})

export const trialGrants = pgTable(
  'trial_grants',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'restrict' }),
    startedAt: tstz('started_at').notNull(),
    endsAt: tstz('ends_at').notNull(),
    endedAt: tstz('ended_at'),
    source: trialGrantSource('source').notNull(),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('trial_grants_user_unique').on(t.userId),
    uniqueIndex('trial_grants_workspace_unique').on(t.workspaceId),
    index('trial_grants_ends_idx').on(t.endsAt),
  ],
)

export const entitlementGrants = pgTable(
  'entitlement_grants',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    booleanValue: boolean('boolean_value'),
    numberValue: integer('number_value'),
    sourceType: entitlementSourceType('source_type').notNull(),
    sourceId: text('source_id').notNull(),
    startsAt: tstz('starts_at').notNull(),
    endsAt: tstz('ends_at'),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('entitlement_grants_effective_idx').on(
      t.workspaceId,
      t.key,
      t.startsAt,
      t.endsAt,
    ),
    index('entitlement_grants_source_idx').on(t.workspaceId, t.sourceType, t.sourceId),
    uniqueIndex('entitlement_grants_source_key_unique').on(
      t.workspaceId,
      t.key,
      t.sourceType,
      t.sourceId,
    ),
    check(
      'entitlement_grants_exactly_one_value',
      sql`(${t.booleanValue} is not null and ${t.numberValue} is null)
          or (${t.booleanValue} is null and ${t.numberValue} is not null)`,
    ),
    check(
      'entitlement_grants_number_non_negative',
      sql`${t.numberValue} is null or ${t.numberValue} >= 0`,
    ),
    check(
      'entitlement_grants_interval_valid',
      sql`${t.endsAt} is null or ${t.endsAt} > ${t.startsAt}`,
    ),
  ],
)

export const dashboardLayouts = pgTable(
  'dashboard_layouts',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    dashboardId: text('dashboard_id').notNull(),
    schemaVersion: integer('schema_version').notNull(),
    layout: jsonb('layout').notNull(),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.userId, t.dashboardId] }),
    index('dashboard_layouts_user_idx').on(t.userId, t.dashboardId),
  ],
)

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
  (t) => [uniqueIndex('plans_code_unique').on(t.code)],
)

export const planPrices = pgTable(
  'plan_prices',
  {
    id: text('id').primaryKey(),
    planId: text('plan_id')
      .notNull()
      .references(() => plans.id, { onDelete: 'restrict' }),
    currency: text('currency').notNull(),
    amountMinor: integer('amount_minor').notNull(),
    billingPeriod: billingPeriod('billing_period').notNull(),
    activeFrom: tstz('active_from').notNull(),
    activeUntil: tstz('active_until'),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('plan_prices_lookup_idx').on(t.planId, t.currency, t.billingPeriod, t.activeFrom),
    check('plan_prices_amount_positive', sql`${t.amountMinor} > 0`),
    check(
      'plan_prices_interval_valid',
      sql`${t.activeUntil} is null or ${t.activeUntil} > ${t.activeFrom}`,
    ),
  ],
)

export const crmAddonPrices = pgTable(
  'crm_addon_prices',
  {
    id: text('id').primaryKey(),
    code: text('code').notNull(),
    extraSlots: integer('extra_slots').notNull(),
    currency: text('currency').notNull(),
    amountMinor: integer('amount_minor').notNull(),
    billingPeriod: billingPeriod('billing_period').notNull(),
    activeFrom: tstz('active_from').notNull(),
    activeUntil: tstz('active_until'),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('crm_addon_prices_lookup_idx').on(
      t.extraSlots,
      t.currency,
      t.billingPeriod,
      t.activeFrom,
    ),
    uniqueIndex('crm_addon_prices_version_unique').on(
      t.code,
      t.currency,
      t.billingPeriod,
      t.activeFrom,
    ),
    check('crm_addon_prices_slots_range', sql`${t.extraSlots} >= 1 and ${t.extraSlots} <= 9`),
    check('crm_addon_prices_amount_positive', sql`${t.amountMinor} > 0`),
    check(
      'crm_addon_prices_interval_valid',
      sql`${t.activeUntil} is null or ${t.activeUntil} > ${t.activeFrom}`,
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
    providerCustomerId: text('provider_customer_id'),
    providerSubscriptionId: text('provider_subscription_id'),
    providerStateUpdatedAt: tstz('provider_state_updated_at'),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('subscriptions_workspace_unique').on(t.workspaceId),
    uniqueIndex('subscriptions_provider_subscription_unique').on(t.providerSubscriptionId),
    index('subscriptions_status_idx').on(t.status),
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
    addonPriceId: text('addon_price_id').references(() => crmAddonPrices.id, {
      onDelete: 'restrict',
    }),
    quantity: integer('quantity').notNull().default(1),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('subscription_items_workspace_idx').on(t.workspaceId),
    index('subscription_items_subscription_idx').on(t.subscriptionId),
    uniqueIndex('subscription_items_subscription_type_unique').on(t.subscriptionId, t.type),
    check('subscription_items_quantity_positive', sql`${t.quantity} > 0`),
    check(
      'subscription_items_shape_valid',
      sql`(${t.type} = 'BASE_PLAN'
            and ${t.planPriceId} is not null
            and ${t.addonPriceId} is null
            and ${t.quantity} = 1)
          or (${t.type} = 'CRM_SLOT'
            and ${t.planPriceId} is null
            and ${t.quantity} in (1, 2, 4, 6, 10)
            and ((${t.quantity} = 1 and ${t.addonPriceId} is null)
              or (${t.quantity} in (2, 4, 6, 10) and ${t.addonPriceId} is not null)))`,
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
    subscriptionId: text('subscription_id')
      .notNull()
      .references(() => subscriptions.id, { onDelete: 'restrict' }),
    idempotencyKey: text('idempotency_key').notNull(),
    requestFingerprint: text('request_fingerprint').notNull(),
    planId: text('plan_id')
      .notNull()
      .references(() => plans.id, { onDelete: 'restrict' }),
    planPriceId: text('plan_price_id')
      .notNull()
      .references(() => planPrices.id, { onDelete: 'restrict' }),
    crmAddonPriceId: text('crm_addon_price_id').references(() => crmAddonPrices.id, {
      onDelete: 'restrict',
    }),
    extraCrmSlots: integer('extra_crm_slots').notNull(),
    billingPeriod: billingPeriod('billing_period').notNull(),
    amountMinor: integer('amount_minor').notNull(),
    currency: text('currency').notNull(),
    status: checkoutAttemptStatus('status').notNull().default('CREATED'),
    provider: text('provider').notNull(),
    providerSessionId: text('provider_session_id'),
    redirectUrl: text('redirect_url'),
    expiresAt: tstz('expires_at'),
    completedAt: tstz('completed_at'),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('checkout_attempts_workspace_idempotency_unique').on(
      t.workspaceId,
      t.idempotencyKey,
    ),
    uniqueIndex('checkout_attempts_provider_session_unique').on(t.provider, t.providerSessionId),
    uniqueIndex('checkout_attempts_workspace_open_unique')
      .on(t.workspaceId)
      .where(sql`${t.status} in ('CREATED', 'PROVIDER_PENDING')`),
    index('checkout_attempts_workspace_created_idx').on(t.workspaceId, t.createdAt),
    check(
      'checkout_attempts_extra_crm_slots_valid',
      sql`${t.extraCrmSlots} in (0, 1, 3, 5, 9)`,
    ),
    check('checkout_attempts_amount_positive', sql`${t.amountMinor} > 0`),
  ],
)

export const subscriptionChangeRequests = pgTable(
  'subscription_change_requests',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'restrict' }),
    subscriptionId: text('subscription_id')
      .notNull()
      .references(() => subscriptions.id, { onDelete: 'restrict' }),
    idempotencyKey: text('idempotency_key').notNull(),
    requestFingerprint: text('request_fingerprint').notNull(),
    mode: subscriptionChangeMode('mode').notNull(),
    status: subscriptionChangeStatus('status').notNull(),
    fromPlanPriceId: text('from_plan_price_id')
      .notNull()
      .references(() => planPrices.id, { onDelete: 'restrict' }),
    fromAddonPriceId: text('from_addon_price_id').references(() => crmAddonPrices.id, {
      onDelete: 'restrict',
    }),
    fromTotalCrmSlots: integer('from_total_crm_slots').notNull(),
    targetPlanId: text('target_plan_id')
      .notNull()
      .references(() => plans.id, { onDelete: 'restrict' }),
    targetPlanPriceId: text('target_plan_price_id')
      .notNull()
      .references(() => planPrices.id, { onDelete: 'restrict' }),
    targetAddonPriceId: text('target_addon_price_id').references(() => crmAddonPrices.id, {
      onDelete: 'restrict',
    }),
    targetExtraCrmSlots: integer('target_extra_crm_slots').notNull(),
    targetTotalCrmSlots: integer('target_total_crm_slots').notNull(),
    keepIntegrationIds: jsonb('keep_integration_ids').notNull().default(sql`'[]'::jsonb`),
    provider: text('provider').notNull(),
    providerChangeId: text('provider_change_id'),
    effectiveAt: tstz('effective_at'),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
    appliedAt: tstz('applied_at'),
  },
  (t) => [
    uniqueIndex('subscription_change_requests_workspace_idempotency_unique').on(
      t.workspaceId,
      t.idempotencyKey,
    ),
    uniqueIndex('subscription_change_requests_provider_change_unique').on(
      t.provider,
      t.providerChangeId,
    ),
    uniqueIndex('subscription_change_requests_workspace_open_unique')
      .on(t.workspaceId)
      .where(sql`${t.status} in ('REQUESTED', 'PROVIDER_ACCEPTED')`),
    index('subscription_change_requests_workspace_created_idx').on(t.workspaceId, t.createdAt),
    check(
      'subscription_change_requests_extra_crm_valid',
      sql`${t.targetExtraCrmSlots} in (0, 1, 3, 5, 9)`,
    ),
    check(
      'subscription_change_requests_total_crm_valid',
      sql`${t.targetTotalCrmSlots} = 1 + ${t.targetExtraCrmSlots}
        and ${t.targetTotalCrmSlots} >= 1
        and ${t.targetTotalCrmSlots} <= 10`,
    ),
    check(
      'subscription_change_requests_from_total_valid',
      sql`${t.fromTotalCrmSlots} in (1, 2, 4, 6, 10)`,
    ),
    check(
      'subscription_change_requests_from_addon_shape',
      sql`(${t.fromTotalCrmSlots} = 1 and ${t.fromAddonPriceId} is null)
        or (${t.fromTotalCrmSlots} in (2, 4, 6, 10) and ${t.fromAddonPriceId} is not null)`,
    ),
    check(
      'subscription_change_requests_target_addon_shape',
      sql`(${t.targetExtraCrmSlots} = 0 and ${t.targetAddonPriceId} is null)
        or (${t.targetExtraCrmSlots} in (1, 3, 5, 9) and ${t.targetAddonPriceId} is not null)`,
    ),
    check(
      'subscription_change_requests_keep_shape',
      sql`jsonb_typeof(${t.keepIntegrationIds}) = 'array'
        and jsonb_array_length(${t.keepIntegrationIds}) <= ${t.targetTotalCrmSlots}`,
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
      onDelete: 'set null',
    }),
    provider: text('provider').notNull(),
    providerPaymentId: text('provider_payment_id').notNull(),
    providerInvoiceId: text('provider_invoice_id'),
    amountMinor: integer('amount_minor').notNull(),
    currency: text('currency').notNull(),
    status: paymentStatus('status').notNull(),
    refundedAmountMinor: integer('refunded_amount_minor').notNull().default(0),
    documentUrl: text('document_url'),
    createdAt: tstz('created_at').notNull().defaultNow(),
    paidAt: tstz('paid_at'),
    failedAt: tstz('failed_at'),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('payments_provider_payment_unique').on(t.provider, t.providerPaymentId),
    index('payments_workspace_created_idx').on(t.workspaceId, t.createdAt),
    index('payments_subscription_created_idx').on(t.subscriptionId, t.createdAt),
    check('payments_amount_positive', sql`${t.amountMinor} > 0`),
    check(
      'payments_refund_range',
      sql`${t.refundedAmountMinor} >= 0 and ${t.refundedAmountMinor} <= ${t.amountMinor}`,
    ),
  ],
)

export const paymentAttempts = pgTable(
  'payment_attempts',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'restrict' }),
    paymentId: text('payment_id')
      .notNull()
      .references(() => payments.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    providerAttemptId: text('provider_attempt_id').notNull(),
    status: paymentAttemptStatus('status').notNull(),
    failureCode: text('failure_code'),
    startedAt: tstz('started_at').notNull(),
    finishedAt: tstz('finished_at'),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('payment_attempts_provider_attempt_unique').on(t.provider, t.providerAttemptId),
    index('payment_attempts_payment_idx').on(t.paymentId, t.startedAt),
  ],
)

export const paymentWebhookEvents = pgTable(
  'payment_webhook_events',
  {
    id: text('id').primaryKey(),
    provider: text('provider').notNull(),
    providerEventId: text('provider_event_id').notNull(),
    type: text('type').notNull(),
    payload: jsonb('payload').notNull(),
    receivedAt: tstz('received_at').notNull(),
    processedAt: tstz('processed_at'),
    status: webhookEventStatus('status').notNull().default('RECEIVED'),
    error: text('error'),
    attempts: integer('attempts').notNull().default(0),
  },
  (t) => [
    uniqueIndex('payment_webhook_events_provider_event_unique').on(
      t.provider,
      t.providerEventId,
    ),
    index('payment_webhook_events_status_idx').on(t.status, t.receivedAt),
    check('payment_webhook_events_attempts_non_negative', sql`${t.attempts} >= 0`),
  ],
)

export const connections = pgTable(
  'connections',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    kind: connectionKind('kind').notNull(),
    position: integer('position').notNull(),
    providerKey: text('provider_key').notNull(),
    providerVersion: text('provider_version').notNull(),
    displayName: text('display_name').notNull(),
    accountDescriptor: text('account_descriptor').notNull(),
    category: text('category').notNull(),
    capabilities: jsonb('capabilities').notNull(),
    /** Non-secret connector configuration; credentials live in connector_credentials. */
    config: jsonb('config')
      .notNull()
      .default(sql`'{}'::jsonb`),
    status: connectionStatus('status').notNull(),
    lastApiSuccessAt: tstz('last_api_success_at'),
    lastWebhookAt: tstz('last_webhook_at'),
    lastIncrementalSyncAt: tstz('last_incremental_sync_at'),
    lastReconciliationAt: tstz('last_reconciliation_at'),
    tokenExpiresAt: tstz('token_expires_at'),
    errorCount: integer('error_count').notNull().default(0),
    lastErrorCode: text('last_error_code'),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  // Never keyed by provider alone (blueprint §103): same provider may appear several times.
  (t) => [index('connections_workspace_idx').on(t.workspaceId, t.position)],
)

export const integrationSlots = pgTable(
  'integration_slots',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'restrict' }),
    subscriptionItemId: text('subscription_item_id').references(() => subscriptionItems.id, {
      onDelete: 'set null',
    }),
    status: integrationSlotStatus('status').notNull().default('AVAILABLE'),
    assignedIntegrationId: text('assigned_integration_id').references(() => connections.id, {
      onDelete: 'set null',
    }),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('integration_slots_workspace_idx').on(t.workspaceId, t.status),
    uniqueIndex('integration_slots_assigned_integration_unique').on(t.assignedIntegrationId),
    check(
      'integration_slots_assignment_valid',
      sql`(${t.status} = 'OCCUPIED' and ${t.assignedIntegrationId} is not null)
          or (${t.status} <> 'OCCUPIED' and ${t.assignedIntegrationId} is null)`,
    ),
  ],
)

/** Ciphertext only. The encryption key is held by KMS/secret manager, never in the DB. */
export const connectorCredentials = pgTable('connector_credentials', {
  connectionId: text('connection_id')
    .primaryKey()
    .references(() => connections.id, { onDelete: 'cascade' }),
  workspaceId: text('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  providerKey: text('provider_key').notNull(),
  keyVersion: integer('key_version').notNull(),
  iv: text('iv').notNull(),
  authTag: text('auth_tag').notNull(),
  ciphertext: text('ciphertext').notNull(),
  createdAt: tstz('created_at').notNull().defaultNow(),
  rotatedAt: tstz('rotated_at'),
  expiresAt: tstz('expires_at'),
})

export const mappingProfiles = pgTable(
  'mapping_profiles',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    connectionId: text('connection_id')
      .notNull()
      .references(() => connections.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    statusMaps: jsonb('status_maps').notNull(),
    requiredFields: jsonb('required_fields').notNull(),
    fieldMaps: jsonb('field_maps')
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdBy: text('created_by').notNull(),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  // Append-only versions: one row per (connection, version).
  (t) => [uniqueIndex('mapping_profiles_version_uq').on(t.connectionId, t.version)],
)

export const authorityPolicies = pgTable(
  'authority_policies',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    orderByConcept: jsonb('order_by_concept').notNull(),
    confirmed: boolean('confirmed').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.version] })],
)

export const crossConnectionLinkRules = pgTable('cross_connection_link_rules', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  fromConnectionId: text('from_connection_id')
    .notNull()
    .references(() => connections.id, { onDelete: 'cascade' }),
  field: text('field').notNull(),
  toConnectionId: text('to_connection_id')
    .notNull()
    .references(() => connections.id, { onDelete: 'cascade' }),
  toProviderEntityType: text('to_provider_entity_type').notNull(),
  method: text('method').notNull(),
})

/** Blueprint §22. Payload bodies are stored separately (encrypted object storage). */
export const rawIngestionEnvelopes = pgTable(
  'raw_ingestion_envelopes',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    connectionId: text('connection_id')
      .notNull()
      .references(() => connections.id, { onDelete: 'cascade' }),
    providerKey: text('provider_key').notNull(),
    providerVersion: text('provider_version').notNull(),
    providerEventId: text('provider_event_id'),
    providerEntityType: text('provider_entity_type').notNull(),
    providerEntityId: text('provider_entity_id').notNull(),
    eventType: text('event_type').notNull(),
    occurredAt: tstz('occurred_at').notNull(),
    receivedAt: tstz('received_at').notNull(),
    payloadReference: text('payload_reference').notNull(),
    payloadHash: text('payload_hash').notNull(),
    schemaVersion: integer('schema_version').notNull(),
    connectorVersion: text('connector_version').notNull(),
    mappingVersion: integer('mapping_version'),
    processingStatus: processingStatus('processing_status').notNull(),
    processingAttempts: integer('processing_attempts').notNull().default(0),
    lastError: text('last_error'),
    deduplicationKey: text('deduplication_key').notNull(),
    createdAt: tstz('created_at').notNull().defaultNow(),
    processedAt: tstz('processed_at'),
  },
  (t) => [
    // Blueprint §24: idempotency is enforced by the database, not just by application code.
    uniqueIndex('raw_envelopes_dedup_uq').on(t.workspaceId, t.deduplicationKey),
    index('raw_envelopes_status_idx').on(t.workspaceId, t.processingStatus),
  ],
)

export const canonicalRecords = pgTable(
  'canonical_records',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    connectionId: text('connection_id')
      .notNull()
      .references(() => connections.id, { onDelete: 'cascade' }),
    canonicalType: text('canonical_type').notNull(),
    providerEntityType: text('provider_entity_type').notNull(),
    providerEntityId: text('provider_entity_id').notNull(),
    state: text('state'),
    nativeStatus: text('native_status'),
    mappingVersion: integer('mapping_version'),
    expectedValueMinor: bigint('expected_value_minor', { mode: 'number' }),
    expectedValueCurrency: text('expected_value_currency'),
    amountMinor: bigint('amount_minor', { mode: 'number' }),
    amountCurrency: text('amount_currency'),
    paymentDirection: text('payment_direction'),
    paymentConfirmed: boolean('payment_confirmed'),
    /** Sanitized, variable attributes only (labels, UTM, click ids). Never free text or PII. */
    attributes: jsonb('attributes')
      .notNull()
      .default(sql`'{}'::jsonb`),
    relations: jsonb('relations')
      .notNull()
      .default(sql`'{}'::jsonb`),
    crossReferences: jsonb('cross_references')
      .notNull()
      .default(sql`'[]'::jsonb`),
    presentFields: jsonb('present_fields')
      .notNull()
      .default(sql`'[]'::jsonb`),
    occurredAt: tstz('occurred_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
    deleted: boolean('deleted').notNull().default(false),
    provider: text('provider').notNull(),
    connectorVersion: text('connector_version').notNull(),
  },
  (t) => [
    // Blueprint §105: one provider record can never create duplicates within a connection.
    uniqueIndex('canonical_records_external_ref_uq').on(
      t.connectionId,
      t.providerEntityType,
      t.providerEntityId,
    ),
    index('canonical_records_type_time_idx').on(t.workspaceId, t.canonicalType, t.occurredAt),
  ],
)

export const recordIdentifiers = pgTable(
  'record_identifiers',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    recordId: text('record_id')
      .notNull()
      .references(() => canonicalRecords.id, { onDelete: 'cascade' }),
    method: text('method').notNull(),
    value: text('value').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.recordId, t.method, t.value] }),
    index('record_identifiers_lookup_idx').on(t.workspaceId, t.method, t.value),
  ],
)

export const dataQualityIssues = pgTable(
  'data_quality_issues',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    issueKey: text('issue_key').notNull(),
    section: text('section').notNull(),
    code: text('code').notNull(),
    severity: dqSeverity('severity').notNull(),
    connectionId: text('connection_id').references(() => connections.id, { onDelete: 'cascade' }),
    affectedMetrics: jsonb('affected_metrics').notNull(),
    messageKey: text('message_key').notNull(),
    messageParams: jsonb('message_params').notNull(),
    recommendedActionKey: text('recommended_action_key').notNull(),
    firstSeenAt: tstz('first_seen_at').notNull(),
    lastSeenAt: tstz('last_seen_at').notNull(),
    occurrences: integer('occurrences').notNull().default(1),
  },
  (t) => [uniqueIndex('dq_issue_key_uq').on(t.workspaceId, t.issueKey)],
)

/** Immutable to regular users (blueprint §89); the app role only has INSERT/SELECT. */
export const auditLog = pgTable(
  'audit_log',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
    actorId: text('actor_id').notNull(),
    action: text('action').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id').notNull(),
    ipHash: text('ip_hash'),
    requestId: text('request_id'),
    at: tstz('at').notNull(),
    details: jsonb('details').notNull(),
  },
  (t) => [
    index('audit_log_workspace_time_idx').on(t.workspaceId, t.at),
    index('audit_log_actor_time_idx').on(t.actorId, t.at),
    index('audit_log_request_idx').on(t.requestId),
  ],
)

export const syncJobs = pgTable(
  'sync_jobs',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    connectionId: text('connection_id')
      .notNull()
      .references(() => connections.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    state: syncJobState('state').notNull(),
    cursor: text('cursor'),
    recordsFetched: integer('records_fetched').notNull().default(0),
    recordsNormalized: integer('records_normalized').notNull().default(0),
    duplicates: integer('duplicates').notNull().default(0),
    warnings: jsonb('warnings')
      .notNull()
      .default(sql`'[]'::jsonb`),
    retryCount: integer('retry_count').notNull().default(0),
    nextRetryAt: tstz('next_retry_at'),
    startedAt: tstz('started_at').notNull(),
    finishedAt: tstz('finished_at'),
    durationMs: integer('duration_ms'),
    errorCode: text('error_code'),
    leaseExpiresAt: tstz('lease_expires_at'),
    leaseOwner: text('lease_owner'),
  },
  (t) => [
    index('sync_jobs_connection_idx').on(t.workspaceId, t.connectionId, t.startedAt),
    // At most one active job per connection and kind, whichever process inserts it.
    uniqueIndex('sync_jobs_one_active_idx')
      .on(t.workspaceId, t.connectionId, t.kind)
      .where(sql`${t.state} in ('queued', 'running', 'rate_limited')`),
    index('sync_jobs_due_idx').on(t.workspaceId, t.state, t.nextRetryAt),
  ],
)

export const syncCursors = pgTable(
  'sync_cursors',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    connectionId: text('connection_id')
      .notNull()
      .references(() => connections.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    cursor: text('cursor'),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.connectionId, t.kind] })],
)

/** Pre-aggregated daily facts (blueprint §74). */
export const metricFacts = pgTable(
  'metric_facts',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    metricKey: text('metric_key').notNull(),
    dimensionsKey: text('dimensions_key').notNull(),
    dimensions: jsonb('dimensions').notNull(),
    dateBucket: text('date_bucket').notNull(),
    value: bigint('value', { mode: 'number' }),
    trust: text('trust').notNull(),
    provenance: jsonb('provenance').notNull(),
    calculationVersion: integer('calculation_version').notNull(),
    calculatedAt: tstz('calculated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.metricKey, t.dimensionsKey, t.dateBucket] })],
)

export const TENANT_TABLES = [
  workspaceMemberships,
  onboardingProgress,
  trialGrants,
  entitlementGrants,
  subscriptions,
  subscriptionItems,
  checkoutAttempts,
  payments,
  paymentAttempts,
  integrationSlots,
  dashboardLayouts,
  connections,
  connectorCredentials,
  mappingProfiles,
  authorityPolicies,
  crossConnectionLinkRules,
  rawIngestionEnvelopes,
  canonicalRecords,
  recordIdentifiers,
  dataQualityIssues,
  auditLog,
  syncJobs,
  syncCursors,
  metricFacts,
] as const
