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

export const workspaceStatus = pgEnum('workspace_status', ['active', 'suspended', 'deleted'])
export const workspaceRole = pgEnum('workspace_role', ['owner', 'admin', 'member'])
export const workspaceMembershipStatus = pgEnum('workspace_membership_status', [
  'invited',
  'active',
  'suspended',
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

export const users = pgTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  displayName: text('display_name').notNull(),
  createdAt: tstz('created_at').notNull().defaultNow(),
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
    createdAt: tstz('created_at').notNull(),
    lastUsedAt: tstz('last_used_at').notNull(),
    revokedAt: tstz('revoked_at'),
    revokedReason: text('revoked_reason'),
  },
  (t) => [
    index('auth_sessions_user_idx').on(t.userId),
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
    industry: text('industry'),
    reportingPeriod: text('reporting_period'),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('workspaces_status_idx').on(t.status),
    check(
      'workspaces_expected_business_sources_range',
      sql`${t.expectedBusinessSources} is null or (${t.expectedBusinessSources} >= 1 and ${t.expectedBusinessSources} <= ${t.maxBusinessConnections})`,
    ),
    check(
      'workspaces_industry_check',
      sql`${t.industry} is null or ${t.industry} in ('it_software', 'services', 'retail', 'ecommerce', 'finance', 'real_estate', 'other')`,
    ),
    check(
      'workspaces_reporting_period_check',
      sql`${t.reportingPeriod} is null or ${t.reportingPeriod} in ('calendar_month', 'rolling_30', 'calendar_quarter')`,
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

/** Email invitations to a workspace; the raw link token is never stored, only its SHA-256. */
export const workspaceInvites = pgTable(
  'workspace_invites',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    role: workspaceRole('role').notNull(),
    tokenHash: text('token_hash').notNull(),
    invitedBy: text('invited_by').notNull(),
    createdAt: tstz('created_at').notNull().defaultNow(),
    expiresAt: tstz('expires_at').notNull(),
    acceptedAt: tstz('accepted_at'),
    acceptedBy: text('accepted_by'),
    revokedAt: tstz('revoked_at'),
  },
  (t) => [
    uniqueIndex('workspace_invites_token_hash_unique').on(t.tokenHash),
    index('workspace_invites_workspace_idx').on(t.workspaceId),
    check('workspace_invites_role_check', sql`${t.role} <> 'owner'`),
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
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    actorId: text('actor_id').notNull(),
    action: text('action').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id').notNull(),
    at: tstz('at').notNull(),
    details: jsonb('details').notNull(),
  },
  (t) => [index('audit_log_workspace_time_idx').on(t.workspaceId, t.at)],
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

/**
 * Customer commerce (the workspace's buyers). Not the AERA SaaS billing book.
 * Money columns are integer minor units. Provider names are not stored.
 */
export const commerceCatalogFields = pgTable(
  'commerce_catalog_fields',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    fieldKey: text('field_key').notNull(),
    label: text('label').notNull(),
    valueType: text('value_type').notNull(),
    required: boolean('required').notNull(),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [uniqueIndex('commerce_catalog_fields_key_uq').on(t.workspaceId, t.fieldKey)],
)

export const commerceProducts = pgTable(
  'commerce_products',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    sku: text('sku'),
    amountMinor: integer('amount_minor').notNull(),
    currency: text('currency').notNull(),
    active: boolean('active').notNull(),
    customFields: jsonb('custom_fields').notNull(),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [
    index('commerce_products_workspace_idx').on(t.workspaceId, t.createdAt),
    check('commerce_products_amount_nonneg', sql`${t.amountMinor} >= 0`),
  ],
)

export const commerceLineItems = pgTable(
  'commerce_line_items',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    ownerType: text('owner_type').notNull(),
    ownerId: text('owner_id').notNull(),
    productId: text('product_id'),
    description: text('description').notNull(),
    quantity: integer('quantity').notNull(),
    unitAmountMinor: integer('unit_amount_minor').notNull(),
    amountMinor: integer('amount_minor').notNull(),
    currency: text('currency').notNull(),
    position: integer('position').notNull(),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [
    index('commerce_line_items_owner_idx').on(t.workspaceId, t.ownerType, t.ownerId),
    check('commerce_line_items_quantity_pos', sql`${t.quantity} >= 1`),
    check('commerce_line_items_amount_nonneg', sql`${t.amountMinor} >= 0`),
  ],
)

export const commerceQuotes = pgTable(
  'commerce_quotes',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    status: text('status').notNull(),
    customerRefType: text('customer_ref_type'),
    customerRefId: text('customer_ref_id'),
    dealRefType: text('deal_ref_type'),
    dealRefId: text('deal_ref_id'),
    customerName: text('customer_name'),
    customerEmail: text('customer_email'),
    currency: text('currency').notNull(),
    expectedAmountMinor: integer('expected_amount_minor'),
    decisionNote: text('decision_note'),
    decidedBy: text('decided_by'),
    decidedAt: tstz('decided_at'),
    acceptanceActor: text('acceptance_actor'),
    acceptanceAt: tstz('acceptance_at'),
    acceptanceDocumentHash: text('acceptance_document_hash'),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [
    index('commerce_quotes_workspace_idx').on(t.workspaceId, t.createdAt),
    check(
      'commerce_quotes_expected_nonneg',
      sql`${t.expectedAmountMinor} is null or ${t.expectedAmountMinor} >= 0`,
    ),
  ],
)

export const commerceInvoices = pgTable(
  'commerce_invoices',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    quoteId: text('quote_id'),
    status: text('status').notNull(),
    customerRefType: text('customer_ref_type'),
    customerRefId: text('customer_ref_id'),
    customerName: text('customer_name'),
    customerEmail: text('customer_email'),
    currency: text('currency').notNull(),
    amountMinor: integer('amount_minor'),
    issuedAt: tstz('issued_at'),
    dueAt: tstz('due_at'),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [index('commerce_invoices_workspace_idx').on(t.workspaceId, t.createdAt)],
)

export const commercePayments = pgTable(
  'commerce_payments',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    invoiceId: text('invoice_id'),
    state: text('state').notNull(),
    amountMinor: integer('amount_minor').notNull(),
    currency: text('currency').notNull(),
    origin: text('origin').notNull(),
    manual: boolean('manual').notNull(),
    providerEventId: text('provider_event_id'),
    revenueType: text('revenue_type'),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [
    index('commerce_payments_workspace_idx').on(t.workspaceId, t.createdAt),
    check('commerce_payments_amount_pos', sql`${t.amountMinor} >= 1`),
  ],
)

export const commerceSubscriptions = pgTable(
  'commerce_subscriptions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    subject: text('subject').notNull(),
    customerRefType: text('customer_ref_type'),
    customerRefId: text('customer_ref_id'),
    customerName: text('customer_name'),
    amountMinor: integer('amount_minor').notNull(),
    currency: text('currency').notNull(),
    interval: text('interval').notNull(),
    status: text('status').notNull(),
    periodStart: tstz('period_start').notNull(),
    periodEnd: tstz('period_end').notNull(),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [
    index('commerce_subscriptions_workspace_idx').on(t.workspaceId, t.createdAt),
    check('commerce_subscriptions_subject_customer', sql`${t.subject} = 'customer'`),
  ],
)

export const commercePaymentLinks = pgTable(
  'commerce_payment_links',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    invoiceId: text('invoice_id').notNull(),
    status: text('status').notNull(),
    providerConfigured: boolean('provider_configured').notNull(),
    amountMinor: integer('amount_minor'),
    currency: text('currency').notNull(),
    paymentId: text('payment_id'),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [
    index('commerce_payment_links_workspace_idx').on(t.workspaceId, t.createdAt),
    check('commerce_payment_links_provider_off', sql`${t.providerConfigured} = false`),
  ],
)

export const commerceBuyerTokens = pgTable(
  'commerce_buyer_tokens',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    customerRefType: text('customer_ref_type').notNull(),
    customerRefId: text('customer_ref_id').notNull(),
    expiresAt: tstz('expires_at').notNull(),
    revokedAt: tstz('revoked_at'),
    createdAt: tstz('created_at').notNull(),
  },
  (t) => [uniqueIndex('commerce_buyer_tokens_hash_uq').on(t.tokenHash)],
)

export const commerceProviderEvents = pgTable(
  'commerce_provider_events',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    paymentId: text('payment_id').notNull(),
    externalEventId: text('external_event_id').notNull(),
    outcome: text('outcome').notNull(),
    receivedAt: tstz('received_at').notNull(),
  },
  (t) => [uniqueIndex('commerce_provider_events_uq').on(t.workspaceId, t.externalEventId)],
)

export const commerceIdempotency = pgTable(
  'commerce_idempotency',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    scope: text('scope').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    requestHash: text('request_hash').notNull(),
    statusCode: integer('status_code').notNull(),
    response: jsonb('response').notNull(),
    createdAt: tstz('created_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.scope, t.idempotencyKey] })],
)

export const TENANT_TABLES = [
  workspaceMemberships,
  workspaceInvites,
  dashboardLayouts,
  connections,
  commerceCatalogFields,
  commerceProducts,
  commerceLineItems,
  commerceQuotes,
  commerceInvoices,
  commercePayments,
  commerceSubscriptions,
  commercePaymentLinks,
  commerceBuyerTokens,
  commerceProviderEvents,
  commerceIdempotency,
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
