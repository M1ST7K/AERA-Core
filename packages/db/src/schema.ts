import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  check,
  foreignKey,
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
    reconciliationThresholdPercent: integer('reconciliation_threshold_percent'),
    mainRevenueSource: text('main_revenue_source'),
    cacChannelPlans: jsonb('cac_channel_plans')
      .$type<Record<string, number>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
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
    check(
      'workspaces_reconciliation_threshold_range',
      sql`${t.reconciliationThresholdPercent} is null or (${t.reconciliationThresholdPercent} >= 1 and ${t.reconciliationThresholdPercent} <= 100)`,
    ),
    check(
      'workspaces_cac_channel_plans_object',
      sql`jsonb_typeof(${t.cacChannelPlans}) = 'object'`,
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

export const analyticsViewVisibility = pgEnum('analytics_view_visibility', ['personal', 'shared'])

/** Saved analytics explorer views. Module order lives in `state`; chart size is not a column. */
export const analyticsViews = pgTable(
  'analytics_views',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    ownerUserId: text('owner_user_id').notNull(),
    name: text('name').notNull(),
    visibility: analyticsViewVisibility('visibility').notNull(),
    isDefault: boolean('is_default').notNull().default(false),
    version: integer('version').notNull(),
    state: jsonb('state').notNull(),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [
    index('analytics_views_workspace_idx').on(t.workspaceId),
    uniqueIndex('analytics_views_personal_default_idx')
      .on(t.workspaceId, t.ownerUserId)
      .where(sql`${t.isDefault} = true and ${t.visibility} = 'personal'`),
    uniqueIndex('analytics_views_shared_default_idx')
      .on(t.workspaceId)
      .where(sql`${t.isDefault} = true and ${t.visibility} = 'shared'`),
  ],
)

/** Saved chart specs («Сохранить в дашборд»): immutable live queries, no PII. */
/** AI Revenue R04: one stale-deal policy per workspace (thresholds and key fields, no PII). */
export const staleDealPolicies = pgTable('stale_deal_policies', {
  workspaceId: text('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  policy: jsonb('policy').notNull(),
  updatedBy: text('updated_by').notNull(),
  updatedAt: tstz('updated_at').notNull(),
})

/** Smart Connect (ТЗ §10.1): server-side connect attempts; ids, states and safe codes only. */
export const connectAttempts = pgTable(
  'connect_attempts',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    actorId: text('actor_id').notNull(),
    providerId: text('provider_id').notNull(),
    method: text('method').notNull(),
    targetConnectionId: text('target_connection_id'),
    idempotencyKey: text('idempotency_key').notNull(),
    state: text('state').notNull(),
    failureCode: text('failure_code'),
    connectionId: text('connection_id'),
    manifestVersion: text('manifest_version').notNull(),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
    expiresAt: tstz('expires_at').notNull(),
  },
  (t) => [
    uniqueIndex('connect_attempts_idempotency_idx').on(t.workspaceId, t.actorId, t.idempotencyKey),
  ],
)

/** Smart Connect (ТЗ FR-010): a paused connection gets no new sync jobs. */
export const connectionPauses = pgTable('connection_pauses', {
  connectionId: text('connection_id')
    .primaryKey()
    .references(() => connections.id, { onDelete: 'cascade' }),
  workspaceId: text('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  pausedBy: text('paused_by').notNull(),
  pausedAt: tstz('paused_at').notNull(),
})

/** «Цикл сделки» (#364): which stages bound the cycle, per pipeline (ids only, no PII). */
export const dealCyclePolicies = pgTable('deal_cycle_policies', {
  workspaceId: text('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  policy: jsonb('policy').notNull(),
  updatedBy: text('updated_by').notNull(),
  updatedAt: tstz('updated_at').notNull(),
})

/** AI Revenue R05: the e-mail reply SLA target and business hours per workspace (no PII). */
export const mailSlaPolicies = pgTable('mail_sla_policies', {
  workspaceId: text('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  policy: jsonb('policy').notNull(),
  updatedBy: text('updated_by').notNull(),
  updatedAt: tstz('updated_at').notNull(),
})

export const workspaceDocuments = pgTable(
  'workspace_documents',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    collection: text('collection').notNull(),
    id: text('id').notNull(),
    doc: jsonb('doc').notNull(),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.collection, t.id] }),
    index('workspace_documents_collection_idx').on(t.workspaceId, t.collection, t.createdAt),
  ],
)

export const savedCharts = pgTable(
  'saved_charts',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    ownerUserId: text('owner_user_id').notNull(),
    title: text('title').notNull(),
    visibility: analyticsViewVisibility('visibility').notNull(),
    origin: text('origin').notNull(),
    spec: jsonb('spec').notNull(),
    specHash: text('spec_hash').notNull(),
    createdAt: tstz('created_at').notNull(),
  },
  (t) => [
    index('saved_charts_workspace_idx').on(t.workspaceId, t.createdAt),
    uniqueIndex('saved_charts_owner_spec_idx').on(
      t.workspaceId,
      t.ownerUserId,
      t.visibility,
      t.specHash,
    ),
  ],
)

/** Notes attached to a reporting period. Data-quality incidents stay in data_quality_issues. */
export const analyticsAnnotations = pgTable(
  'analytics_annotations',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    authorUserId: text('author_user_id').notNull(),
    metricKey: text('metric_key'),
    periodFrom: tstz('period_from').notNull(),
    periodTo: tstz('period_to').notNull(),
    body: text('body').notNull(),
    createdAt: tstz('created_at').notNull(),
  },
  (t) => [index('analytics_annotations_workspace_idx').on(t.workspaceId, t.periodFrom)],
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
    sourceIdentity: text('source_identity'),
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
  // A single Airtable base/table path is nevertheless one dataset per active workspace.
  (t) => [
    index('connections_workspace_idx').on(t.workspaceId, t.position),
    uniqueIndex('connections_active_verified_identity_uq')
      .on(t.workspaceId, t.sourceIdentity)
      .where(sql`${t.sourceIdentity} IS NOT NULL AND ${t.status} <> 'disconnected'`),
    uniqueIndex('connections_active_airtable_table_uq')
      .on(t.workspaceId, sql`(${t.config} -> 'resources' -> 0 ->> 'path')`)
      .where(sql`(${t.config} ->> 'template') = 'airtable' AND ${t.status} <> 'disconnected'`),
    // Account or dataset IDs are embedded in the path for these provider presets.
    uniqueIndex('connections_active_rest_scoped_resource_uq').on(
      t.workspaceId,
      sql`(${t.config} ->> 'template')`,
      sql`(${t.config} -> 'resources' -> 0 ->> 'path')`,
    ).where(sql`${t.status} <> 'disconnected'
        AND (${t.config} ->> 'template') IN ('airtable', 'google-analytics', 'google-ads', 'meta-ads')
        AND (${t.config} -> 'resources' -> 0 ->> 'path') IS NOT NULL`),
    // These tenants have a distinct canonical hostname, not a shared API endpoint.
    uniqueIndex('connections_active_rest_scoped_origin_uq').on(
      t.workspaceId,
      sql`(${t.config} ->> 'template')`,
      sql`lower(split_part(split_part(${t.config} ->> 'baseUrl', '://', 2), '/', 1))`,
    ).where(sql`${t.status} <> 'disconnected'
        AND (${t.config} ->> 'template') IN ('shopify', 'pipedrive', 'bitrix24')
        AND (${t.config} ->> 'baseUrl') LIKE 'https://%'`),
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
}, (t) => [
  index('cross_link_rules_workspace_from_idx').on(t.workspaceId, t.fromConnectionId),
])

/** A person's answer on the payment check; one row per payment (see PaymentDecision). */
export const paymentDecisions = pgTable(
  'payment_decisions',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    paymentId: text('payment_id').notNull(),
    kind: text('kind').notNull(),
    outcomeRecordId: text('outcome_record_id'),
    decidedBy: text('decided_by').notNull(),
    decidedAt: tstz('decided_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.paymentId] }),
    check(
      'payment_decisions_kind_check',
      sql`${t.kind} in ('confirmed', 'linked', 'not_customer')`,
    ),
    check(
      'payment_decisions_outcome_check',
      sql`(${t.kind} = 'linked') = (${t.outcomeRecordId} is not null)`,
    ),
  ],
)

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
  (t) => [
    uniqueIndex('dq_issue_key_uq').on(t.workspaceId, t.issueKey),
    index('data_quality_issues_ws_connection_idx').on(t.workspaceId, t.connectionId),
  ],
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
  (t) => [
    index('audit_log_workspace_time_idx').on(t.workspaceId, t.at),
    index('audit_log_workspace_target_idx').on(t.workspaceId, t.targetType, t.targetId, t.at, t.id),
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

/** Only nonce hashes and binding metadata; OAuth secrets and PKCE verifiers never enter this table. */
export const oauthStateConsumptions = pgTable(
  'oauth_state_consumptions',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    nonceHash: text('nonce_hash').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    expiresAt: tstz('expires_at').notNull(),
    consumedAt: tstz('consumed_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.nonceHash] }),
    index('oauth_state_consumptions_expiry_idx').on(t.workspaceId, t.expiresAt),
  ],
)

const nativeTags = () =>
  jsonb('tags')
    .notNull()
    .default(sql`'[]'::jsonb`)

export const nativeContacts = pgTable(
  'native_contacts',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    displayName: text('display_name').notNull(),
    email: text('email'),
    phone: text('phone'),
    ownerId: text('owner_id'),
    companyId: text('company_id'),
    tags: nativeTags(),
    archived: boolean('archived').notNull().default(false),
    deletedAt: tstz('deleted_at'),
    mergedIntoId: text('merged_into_id'),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [index('native_contacts_workspace_updated_idx').on(t.workspaceId, t.updatedAt, t.id)],
)

export const nativeCompanies = pgTable(
  'native_companies',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    name: text('name').notNull(),
    domain: text('domain'),
    ownerId: text('owner_id'),
    tags: nativeTags(),
    archived: boolean('archived').notNull().default(false),
    deletedAt: tstz('deleted_at'),
    mergedIntoId: text('merged_into_id'),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [index('native_companies_workspace_updated_idx').on(t.workspaceId, t.updatedAt, t.id)],
)

export const nativePipelines = pgTable(
  'native_pipelines',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    name: text('name').notNull(),
    archived: boolean('archived').notNull().default(false),
    deletedAt: tstz('deleted_at'),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [index('native_pipelines_workspace_idx').on(t.workspaceId, t.id)],
)

export const nativeStages = pgTable(
  'native_stages',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    pipelineId: text('pipeline_id').notNull(),
    version: integer('version').notNull(),
    name: text('name').notNull(),
    position: integer('position').notNull(),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [
    index('native_stages_workspace_pipeline_idx').on(t.workspaceId, t.pipelineId, t.position),
  ],
)

export const nativeDeals = pgTable(
  'native_deals',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    name: text('name').notNull(),
    amountMinor: bigint('amount_minor', { mode: 'number' }),
    currency: text('currency'),
    ownerId: text('owner_id'),
    pipelineId: text('pipeline_id').notNull(),
    stageId: text('stage_id').notNull(),
    companyId: text('company_id'),
    contactId: text('contact_id'),
    closeDate: text('close_date'),
    tags: nativeTags(),
    archived: boolean('archived').notNull().default(false),
    deletedAt: tstz('deleted_at'),
    mergedIntoId: text('merged_into_id'),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [
    index('native_deals_workspace_updated_idx').on(t.workspaceId, t.updatedAt, t.id),
    check(
      'native_deals_amount_minor_nonnegative',
      sql`${t.amountMinor} is null or ${t.amountMinor} >= 0`,
    ),
  ],
)

export const nativePropertyDefinitions = pgTable(
  'native_property_definitions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    key: text('key').notNull(),
    label: text('label').notNull(),
    type: text('type').notNull(),
    appliesTo: text('applies_to').notNull(),
    required: boolean('required').notNull().default(false),
    options: jsonb('options')
      .notNull()
      .default(sql`'[]'::jsonb`),
    archived: boolean('archived').notNull().default(false),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('native_property_definitions_key_idx')
      .on(t.workspaceId, t.appliesTo, t.key)
      .where(sql`${t.archived} = false`),
  ],
)

export const nativePropertyValues = pgTable(
  'native_property_values',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    definitionId: text('definition_id').notNull(),
    recordObject: text('record_object').notNull(),
    recordId: text('record_id').notNull(),
    key: text('key').notNull(),
    type: text('type').notNull(),
    valueText: text('value_text'),
    valueNumber: text('value_number'),
    valueBoolean: boolean('value_boolean'),
    amountMinor: bigint('amount_minor', { mode: 'number' }),
    currency: text('currency'),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.definitionId, t.recordId] })],
)

export const nativeAssociations = pgTable(
  'native_associations',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    fromObject: text('from_object').notNull(),
    fromId: text('from_id').notNull(),
    toObject: text('to_object').notNull(),
    toId: text('to_id').notNull(),
    createdAt: tstz('created_at').notNull(),
  },
  (t) => [index('native_associations_workspace_idx').on(t.workspaceId, t.fromId, t.toId)],
)

export const nativeSavedViews = pgTable(
  'native_saved_views',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    object: text('object').notNull(),
    name: text('name').notNull(),
    ownerId: text('owner_id').notNull(),
    visibility: text('visibility').notNull(),
    filters: jsonb('filters').notNull(),
    sort: text('sort').notNull(),
    layout: text('layout').notNull(),
    columns: jsonb('columns')
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [index('native_saved_views_workspace_idx').on(t.workspaceId, t.object, t.ownerId)],
)

export const nativeMerges = pgTable(
  'native_merges',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    object: text('object').notNull(),
    targetId: text('target_id').notNull(),
    sourceId: text('source_id').notNull(),
    match: text('match').notNull(),
    actorId: text('actor_id').notNull(),
    at: tstz('at').notNull(),
  },
  (t) => [index('native_merges_workspace_idx').on(t.workspaceId, t.targetId)],
)

export const nativeIdempotency = pgTable(
  'native_idempotency',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    route: text('route').notNull(),
    bodyHash: text('body_hash').notNull(),
    status: integer('status').notNull(),
    body: jsonb('body'),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.key, t.route] })],
)

export const lifecycleSubjects = pgTable(
  'lifecycle_subjects',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    displayName: text('display_name').notNull(),
    attributes: jsonb('attributes').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [index('lifecycle_subjects_workspace_idx').on(t.workspaceId, t.updatedAt)],
)

export const lifecycleSegments = pgTable(
  'lifecycle_segments',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    mode: text('mode').notNull(),
    rules: jsonb('rules'),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [
    index('lifecycle_segments_workspace_idx').on(t.workspaceId, t.updatedAt),
    check('lifecycle_segments_mode_check', sql`${t.mode} in ('static', 'dynamic')`),
  ],
)

export const lifecycleSegmentMembers = pgTable(
  'lifecycle_segment_members',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    segmentId: text('segment_id').notNull(),
    subjectId: text('subject_id').notNull(),
    ruleId: text('rule_id'),
    evaluatedAt: tstz('evaluated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.segmentId, t.subjectId] })],
)

export const lifecycleResources = pgTable(
  'lifecycle_resources',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    name: text('name').notNull(),
    status: text('status').notNull(),
    updatedAt: tstz('updated_at').notNull(),
    formId: text('form_id'),
    parentId: text('parent_id'),
    variantKey: text('variant_key'),
    goal: text('goal'),
    budgetMinor: integer('budget_minor'),
    currency: text('currency'),
    channel: text('channel'),
    durationSeconds: integer('duration_seconds'),
    body: text('body'),
    tokens: jsonb('tokens'),
    assets: jsonb('assets'),
    periodStart: tstz('period_start'),
    periodEnd: tstz('period_end'),
    coverageBps: integer('coverage_bps'),
    source: text('source'),
    publishState: text('publish_state'),
  },
  (t) => [
    index('lifecycle_resources_workspace_kind_idx').on(t.workspaceId, t.kind, t.updatedAt),
    check(
      'lifecycle_resources_money_check',
      sql`(${t.budgetMinor} is null or ${t.budgetMinor} >= 0) and (${t.currency} is null or ${t.currency} ~ '^[A-Z]{3}$') and (${t.coverageBps} is null or (${t.coverageBps} >= 0 and ${t.coverageBps} <= 10000))`,
    ),
  ],
)

export const lifecycleEffects = pgTable(
  'lifecycle_effects',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    resourceId: text('resource_id').notNull(),
    action: text('action').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    status: text('status').notNull(),
    confirmation: text('confirmation').notNull(),
    actorId: text('actor_id').notNull(),
    auditId: text('audit_id').notNull(),
    providerEventId: text('provider_event_id'),
    createdAt: tstz('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('lifecycle_effects_idempotency_idx').on(t.workspaceId, t.idempotencyKey),
    index('lifecycle_effects_resource_idx').on(t.workspaceId, t.resourceId),
    check(
      'lifecycle_effects_status_check',
      sql`${t.status} in ('queued', 'accepted', 'not_configured')`,
    ),
  ],
)

export const lifecycleProviderEvents = pgTable(
  'lifecycle_provider_events',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    resourceId: text('resource_id').notNull(),
    kind: text('kind').notNull(),
    amountMinor: integer('amount_minor'),
    currency: text('currency'),
    occurredAt: tstz('occurred_at').notNull(),
  },
  (t) => [
    index('lifecycle_provider_events_resource_idx').on(t.workspaceId, t.resourceId),
    check(
      'lifecycle_provider_events_kind_check',
      sql`${t.kind} in ('acceptance', 'ad_spend', 'payment') and ((${t.kind} = 'acceptance' and ${t.amountMinor} is null) or (${t.kind} <> 'acceptance' and ${t.amountMinor} is not null and ${t.amountMinor} >= 0 and ${t.currency} ~ '^[A-Z]{3}$'))`,
    ),
  ],
)

export const lifecycleFeedback = pgTable(
  'lifecycle_feedback',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    score: integer('score').notNull(),
    ticketId: text('ticket_id'),
    subjectId: text('subject_id'),
    respondedAt: tstz('responded_at').notNull(),
  },
  (t) => [
    index('lifecycle_feedback_workspace_idx').on(t.workspaceId, t.kind),
    check(
      'lifecycle_feedback_score_check',
      sql`(${t.kind} = 'nps' and ${t.score} between 0 and 10) or (${t.kind} = 'csat' and ${t.score} between 1 and 5) or (${t.kind} = 'ces' and ${t.score} between 1 and 7)`,
    ),
  ],
)

export const lifecycleHealthFactors = pgTable(
  'lifecycle_health_factors',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    subjectId: text('subject_id').notNull(),
    factor: text('factor').notNull(),
    evidence: text('evidence').notNull(),
    weight: integer('weight').notNull(),
    recordedAt: tstz('recorded_at').notNull(),
  },
  (t) => [
    index('lifecycle_health_workspace_idx').on(t.workspaceId, t.subjectId),
    check(
      'lifecycle_health_evidence_check',
      sql`char_length(${t.evidence}) > 0 and ${t.weight} between 0 and 100`,
    ),
  ],
)

export const lifecyclePortalGrants = pgTable(
  'lifecycle_portal_grants',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    customerId: text('customer_id').notNull(),
    tokenHash: text('token_hash').notNull(),
    expiresAt: tstz('expires_at').notNull(),
  },
  (t) => [
    uniqueIndex('lifecycle_portal_grants_token_idx').on(t.tokenHash),
    index('lifecycle_portal_grants_workspace_idx').on(t.workspaceId, t.customerId),
  ],
)

export const customObjectDefinitions = pgTable(
  'custom_object_definitions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    apiName: text('api_name').notNull(),
    label: text('label').notNull(),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('custom_object_definitions_name_uq').on(t.workspaceId, t.apiName),
    index('custom_object_definitions_workspace_idx').on(t.workspaceId),
  ],
)

export const customObjectProperties = pgTable(
  'custom_object_properties',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    definitionId: text('definition_id')
      .notNull()
      .references(() => customObjectDefinitions.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    label: text('label').notNull(),
    valueType: text('value_type').notNull(),
    required: boolean('required').notNull(),
    createdAt: tstz('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('custom_object_properties_key_uq').on(t.definitionId, t.key),
    index('custom_object_properties_workspace_idx').on(t.workspaceId),
    check(
      'custom_object_properties_type',
      sql`${t.valueType} in ('string', 'number', 'boolean', 'time')`,
    ),
  ],
)

export const customObjectRecords = pgTable(
  'custom_object_records',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    definitionId: text('definition_id')
      .notNull()
      .references(() => customObjectDefinitions.id, { onDelete: 'cascade' }),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [index('custom_object_records_definition_idx').on(t.workspaceId, t.definitionId, t.id)],
)

export const customObjectValues = pgTable(
  'custom_object_values',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    recordId: text('record_id')
      .notNull()
      .references(() => customObjectRecords.id, { onDelete: 'cascade' }),
    propertyId: text('property_id')
      .notNull()
      .references(() => customObjectProperties.id, { onDelete: 'cascade' }),
    valueText: text('value_text'),
    valueNumber: text('value_number'),
    valueBoolean: boolean('value_boolean'),
    valueTime: tstz('value_time'),
  },
  (t) => [
    uniqueIndex('custom_object_values_property_uq').on(t.recordId, t.propertyId),
    index('custom_object_values_workspace_idx').on(t.workspaceId),
    check(
      'custom_object_values_one_value',
      sql`(
        (${t.valueText} is not null)::int +
        (${t.valueNumber} is not null)::int +
        (${t.valueBoolean} is not null)::int +
        (${t.valueTime} is not null)::int
      ) = 1`,
    ),
  ],
)

export const customObjectAssociations = pgTable(
  'custom_object_associations',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    fromRecordId: text('from_record_id')
      .notNull()
      .references(() => customObjectRecords.id, { onDelete: 'cascade' }),
    toRecordId: text('to_record_id')
      .notNull()
      .references(() => customObjectRecords.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    createdAt: tstz('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('custom_object_associations_uq').on(
      t.workspaceId,
      t.fromRecordId,
      t.toRecordId,
      t.kind,
    ),
  ],
)

export const permissionSets = pgTable(
  'permission_sets',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    createdAt: tstz('created_at').notNull(),
  },
  (t) => [uniqueIndex('permission_sets_name_uq').on(t.workspaceId, t.name)],
)

export const permissionSetGrants = pgTable(
  'permission_set_grants',
  {
    setId: text('set_id')
      .notNull()
      .references(() => permissionSets.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    permission: text('permission').notNull(),
  },
  (t) => [primaryKey({ columns: [t.setId, t.permission] })],
)

export const permissionSetMembers = pgTable(
  'permission_set_members',
  {
    setId: text('set_id')
      .notNull()
      .references(() => permissionSets.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.setId, t.userId] })],
)

export const enterpriseIdpConfigs = pgTable('enterprise_idp_configs', {
  workspaceId: text('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  id: text('id').notNull(),
  issuer: text('issuer').notNull(),
  audience: text('audience').notNull(),
  publicKeyPem: text('public_key_pem').notNull(),
  createdAt: tstz('created_at').notNull(),
  updatedAt: tstz('updated_at').notNull(),
})

export const enterpriseSsoAssertions = pgTable(
  'enterprise_sso_assertions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    assertionId: text('assertion_id').notNull(),
    subject: text('subject').notNull(),
    verifiedAt: tstz('verified_at').notNull(),
    expiresAt: tstz('expires_at').notNull(),
    consumedAt: tstz('consumed_at'),
  },
  (t) => [uniqueIndex('enterprise_sso_assertions_jti_uq').on(t.workspaceId, t.assertionId)],
)

export const workspaceExtensions = pgTable(
  'workspace_extensions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    extensionKey: text('extension_key').notNull(),
    status: text('status').notNull(),
    config: jsonb('config').notNull(),
    installedAt: tstz('installed_at').notNull(),
    revokedAt: tstz('revoked_at'),
    installedBy: text('installed_by').notNull(),
  },
  (t) => [
    index('workspace_extensions_workspace_idx').on(t.workspaceId),
    uniqueIndex('workspace_extensions_installed_uq')
      .on(t.workspaceId, t.extensionKey)
      .where(sql`${t.status} = 'installed'`),
    check('workspace_extensions_status', sql`${t.status} in ('installed', 'revoked')`),
  ],
)

export const savedDatasets = pgTable(
  'saved_datasets',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    sourceKind: text('source_kind').notNull(),
    metricKeys: jsonb('metric_keys'),
    definitionId: text('definition_id'),
    createdAt: tstz('created_at').notNull(),
  },
  (t) => [
    index('saved_datasets_workspace_idx').on(t.workspaceId),
    check('saved_datasets_one_source', sql`${t.sourceKind} in ('metrics', 'custom_object')`),
  ],
)

export const datasetExports = pgTable(
  'dataset_exports',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    datasetId: text('dataset_id')
      .notNull()
      .references(() => savedDatasets.id, { onDelete: 'cascade' }),
    body: text('body').notNull(),
    freshnessAt: tstz('freshness_at'),
    createdAt: tstz('created_at').notNull(),
    createdBy: text('created_by').notNull(),
  },
  (t) => [index('dataset_exports_workspace_idx').on(t.workspaceId)],
)

export const automationBots = pgTable(
  'automation_bots',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [index('automation_bots_workspace_idx').on(t.workspaceId)],
)

export const automationSteps = pgTable(
  'automation_steps',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    botId: text('bot_id')
      .notNull()
      .references(() => automationBots.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    kind: text('kind').notNull(),
    config: jsonb('config').notNull(),
  },
  (t) => [uniqueIndex('automation_steps_position_uq').on(t.botId, t.position)],
)

export const platformAutomationOutbox = pgTable(
  'platform_automation_outbox',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    botId: text('bot_id')
      .notNull()
      .references(() => automationBots.id, { onDelete: 'cascade' }),
    delivered: boolean('delivered').notNull(),
    summary: text('summary').notNull(),
    createdAt: tstz('created_at').notNull(),
    actorId: text('actor_id').notNull(),
  },
  (t) => [index('platform_automation_outbox_workspace_idx').on(t.workspaceId)],
)

export const contentEntries = pgTable(
  'content_entries',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    slug: text('slug').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    seoTitle: text('seo_title'),
    seoDescription: text('seo_description'),
    publishState: text('publish_state').notNull(),
    publishedAt: tstz('published_at'),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('content_entries_workspace_slug_uq').on(t.workspaceId, t.slug),
    uniqueIndex('content_entries_published_slug_uq')
      .on(t.slug)
      .where(sql`${t.publishState} = 'published'`),
    check('content_entries_state', sql`${t.publishState} in ('draft', 'published')`),
    check('content_entries_kind', sql`${t.kind} in ('page', 'post')`),
  ],
)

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

/** Regular report on a saved slice; the only authority for what is sent, when and to whom. */
export const reportSubscriptions = pgTable(
  'report_subscriptions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    ownerUserId: text('owner_user_id').notNull(),
    name: text('name').notNull(),
    sliceType: text('slice_type').notNull(),
    sliceId: text('slice_id').notNull(),
    frequency: text('frequency').notNull(),
    localTime: text('local_time').notNull(),
    timezone: text('timezone').notNull(),
    weekday: integer('weekday'),
    dayOfMonth: integer('day_of_month'),
    deliveryChannel: text('delivery_channel').notNull(),
    recipientUserId: text('recipient_user_id').notNull(),
    enabled: boolean('enabled').notNull(),
    status: text('status').notNull(),
    invalidReason: text('invalid_reason'),
    nextRunAt: tstz('next_run_at'),
    lastScheduledSlot: tstz('last_scheduled_slot'),
    lastSuccessfulDeliveryAt: tstz('last_successful_delivery_at'),
    lastFailureAt: tstz('last_failure_at'),
    lastError: text('last_error'),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [
    index('report_subscriptions_workspace_idx').on(t.workspaceId, t.ownerUserId),
    index('report_subscriptions_due_idx')
      .on(t.nextRunAt)
      .where(sql`${t.enabled} = true and ${t.status} = 'active'`),
    check(
      'report_subscriptions_slice_type',
      sql`${t.sliceType} in ('analytics_view', 'saved_dataset', 'native_saved_view', 'call_analysis', 'metric_report')`,
    ),
    check('report_subscriptions_frequency', sql`${t.frequency} in ('daily', 'weekly', 'monthly')`),
    check('report_subscriptions_status', sql`${t.status} in ('active', 'invalid')`),
  ],
)

/** One row per scheduled slot: the unique key makes a slot deliverable at most once. */
export const reportDeliveries = pgTable(
  'report_deliveries',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    subscriptionId: text('subscription_id')
      .notNull()
      .references(() => reportSubscriptions.id, { onDelete: 'cascade' }),
    slot: tstz('slot').notNull(),
    status: text('status').notNull(),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: tstz('next_attempt_at').notNull(),
    leaseOwner: text('lease_owner'),
    leaseExpiresAt: tstz('lease_expires_at'),
    providerMessageId: text('provider_message_id'),
    errorCode: text('error_code'),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
    sentAt: tstz('sent_at'),
  },
  (t) => [
    uniqueIndex('report_deliveries_slot_uq').on(t.subscriptionId, t.slot),
    index('report_deliveries_open_idx')
      .on(t.workspaceId, t.nextAttemptAt)
      .where(sql`${t.status} in ('pending', 'claimed', 'sending')`),
    index('report_deliveries_sent_idx').on(t.workspaceId, t.sentAt),
    check(
      'report_deliveries_status',
      sql`${t.status} in ('pending', 'claimed', 'sending', 'sent', 'failed', 'skipped')`,
    ),
  ],
)

/** Pending Airtable OAuth selections are scoped by the authenticated user and workspace.
 * The payload is entirely AES-256-GCM ciphertext with a per-session AAD; not a token or
 * provider metadata is available in plaintext in PostgreSQL.
 */
export const airtablePendingSelections = pgTable(
  'airtable_pending_selections',
  {
    selectionHash: text('selection_hash').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    sealed: jsonb('sealed_payload').notNull().$type<import('@aera/ingestion').StoredConnectorCredential>(),
    version: integer('version').notNull().default(1),
    expiresAt: tstz('expires_at').notNull(),
    createdAt: tstz('created_at').notNull(),
    reservationKey: text('reservation_key'),
    reservedUntil: tstz('reserved_until'),
  },
  (t) => [
    index('airtable_pending_selections_expires_idx').on(t.expiresAt),
    check(
      'airtable_pending_selections_hash',
      sql`${t.selectionHash} ~ '^[a-f0-9]{64}$'`,
    ),
    check(
      'airtable_pending_selections_lease_pair',
      sql`(${t.reservationKey} IS NULL AND ${t.reservedUntil} IS NULL) OR (${t.reservationKey} IS NOT NULL AND ${t.reservedUntil} IS NOT NULL)`,
    ),
  ],
)

export const TENANT_TABLES = [
  airtablePendingSelections,
  reportSubscriptions,
  reportDeliveries,
  oauthStateConsumptions,
  workspaceMemberships,
  workspaceInvites,
  dashboardLayouts,
  analyticsViews,
  analyticsAnnotations,
  savedCharts,
  workspaceDocuments,
  staleDealPolicies,
  mailSlaPolicies,
  dealCyclePolicies,
  connectAttempts,
  connectionPauses,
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
  nativeContacts,
  nativeCompanies,
  nativePipelines,
  nativeStages,
  nativeDeals,
  nativePropertyDefinitions,
  nativePropertyValues,
  nativeAssociations,
  nativeSavedViews,
  nativeMerges,
  nativeIdempotency,
  lifecycleSubjects,
  lifecycleSegments,
  lifecycleSegmentMembers,
  lifecycleResources,
  lifecycleEffects,
  lifecycleProviderEvents,
  lifecycleFeedback,
  lifecycleHealthFactors,
  lifecyclePortalGrants,
  customObjectDefinitions,
  customObjectProperties,
  customObjectRecords,
  customObjectValues,
  customObjectAssociations,
  permissionSets,
  permissionSetGrants,
  permissionSetMembers,
  enterpriseIdpConfigs,
  enterpriseSsoAssertions,
  workspaceExtensions,
  savedDatasets,
  datasetExports,
  automationBots,
  automationSteps,
  platformAutomationOutbox,
  contentEntries,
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
] as const

/**
 * Immutable external-write authorization boundary. No provider payload or credentials
 * are stored here; it is an authority ledger, NOT an outbound write executor.
 */
export const externalWriteProposals = pgTable(
  'external_write_proposals',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    actorId: text('actor_id').notNull(),
    connectionId: text('connection_id')
      .notNull()
      .references(() => connections.id, { onDelete: 'cascade' }),
    providerKey: text('provider_key').notNull(),
    operation: text('operation').notNull(),
    targetId: text('target_id').notNull(),
    exactPayloadHash: text('exact_payload_hash').notNull(),
    expectedVersion: text('expected_version'),
    presentedAt: tstz('presented_at').notNull(),
    expiresAt: tstz('expires_at').notNull(),
    confirmedAt: tstz('confirmed_at'),
    consumedAt: tstz('consumed_at'),
    status: text('status').notNull().default('prepared'),
    outcomeAt: tstz('outcome_at'),
  },
  (t) => [
    index('external_write_proposals_workspace_actor_idx').on(t.workspaceId, t.actorId, t.status),
    check('external_write_proposals_expiry', sql`${t.expiresAt} > ${t.presentedAt}`),
    check('external_write_proposals_hash', sql`${t.exactPayloadHash} ~ '^[a-f0-9]{64}$'`),
    check(
      'external_write_proposals_operation',
      sql`${t.operation} in ('create', 'update', 'delete', 'send', 'transition')`,
    ),
    check(
      'external_write_proposals_status',
      sql`${t.status} in ('prepared', 'approved', 'claimed', 'rejected', 'unknown', 'succeeded', 'failed')`,
    ),
  ],
)

/** First-party Data Quality decision: suppress an exact pair only while unchanged. */
export const dataQualityNotDuplicateDecisions = pgTable(
  'data_quality_not_duplicate_decisions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    pairHash: text('pair_hash').notNull(),
    materialHash: text('material_hash').notNull(),
    actorId: text('actor_id').notNull(),
    reason: text('reason').notNull(),
    createdAt: tstz('created_at').notNull(),
    invalidatedAt: tstz('invalidated_at'),
    undoneAt: tstz('undone_at'),
    undoneBy: text('undone_by'),
  },
  (t) => [
    uniqueIndex('not_duplicate_one_active_per_pair_idx')
      .on(t.workspaceId, t.pairHash)
      .where(sql`${t.undoneAt} IS NULL AND ${t.invalidatedAt} IS NULL`),
    index('not_duplicate_pair_history_idx').on(t.workspaceId, t.pairHash, t.createdAt),
    check('not_duplicate_pair_hash_format', sql`${t.pairHash} ~ '^[a-f0-9]{64}$'`),
    check('not_duplicate_material_hash_format', sql`${t.materialHash} ~ '^[a-f0-9]{64}$'`),
    check(
      'not_duplicate_reason',
      sql`${t.reason} IN ('different_entities','same_name_only','related_but_distinct','manual_review')`,
    ),
  ],
)

/** Owner-approved, bounded full-fidelity MoySklad inventory store; no canonical revenue joins. */
export const moyskladReadConsents = pgTable(
  'moysklad_read_consents',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    connectionId: text('connection_id')
      .notNull()
      .references(() => connections.id, { onDelete: 'cascade' }),
    approvedBy: text('approved_by').notNull(),
    approvedAt: tstz('approved_at').notNull(),
    expiresAt: tstz('expires_at').notNull(),
    collections: jsonb('collections').$type<string[]>().notNull(),
    enabled: boolean('enabled').notNull().default(false),
    revokedAt: tstz('revoked_at'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.connectionId] }),
    index('moysklad_read_consents_expiry_idx').on(t.expiresAt),
  ],
)

/**
 * ASK reads of selected canonical record fields: separate from connector sync,
 * provider token rights, model disclosure and any external write consent.
 * First-party purpose only; approval does not authorize LLM/MCP publication.
 */
export const askFieldReadConsents = pgTable(
  'ask_field_read_consents',
  {
    workspaceId: text('workspace_id')
      .notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
    connectionId: text('connection_id')
      .notNull().references(() => connections.id, { onDelete: 'cascade' }),
    canonicalType: text('canonical_type').notNull(),
    purpose: text('purpose').notNull(),
    fields: jsonb('fields').$type<string[]>().notNull(),
    approvedBy: text('approved_by').notNull(),
    approvedAt: tstz('approved_at').notNull(),
    expiresAt: tstz('expires_at').notNull(),
    revision: text('revision').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    revokedAt: tstz('revoked_at'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.connectionId, t.canonicalType, t.purpose] }),
    index('ask_field_read_consents_expiry_idx').on(t.expiresAt),
    check('ask_field_read_consents_first_party_only',
      sql`${t.purpose} = 'first_party_answer'`),
  ],
)

/**
 * Separate consent for FIRST-PARTY ASK inspection of stored, encrypted
 * provider-native MoySklad rows. It is not the archive ingestion consent.
 * Model use and external actions have no implied authority here.
 */
/**
 * Provider-neutral first-party ASK authorization for the saved REST integration
 * resource. Grants are bound to the complete server-validated resource digest,
 * so any endpoint/auth/source mapping change invalidates prior permission.
 */
export const askSourceNativeConsents = pgTable(
  'ask_source_native_consents',
  {
    workspaceId: text('workspace_id')
      .notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
    connectionId: text('connection_id')
      .notNull().references(() => connections.id, { onDelete: 'cascade' }),
    resourceKey: text('resource_key').notNull(),
    purpose: text('purpose').notNull(),
    fields: jsonb('fields').$type<string[]>().notNull(),
    configDigest: text('config_digest').notNull(),
    approvedBy: text('approved_by').notNull(),
    approvedAt: tstz('approved_at').notNull(),
    expiresAt: tstz('expires_at').notNull(),
    revision: text('revision').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    revokedAt: tstz('revoked_at'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.connectionId, t.resourceKey, t.purpose] }),
    index('ask_source_native_expiry_idx').on(t.expiresAt),
    check('ask_source_native_first_party_only',
      sql`${t.purpose} = 'first_party_answer'`),
  ],
)

export const askMoyskladNativeConsents = pgTable(
  'ask_moysklad_native_consents',
  {
    workspaceId: text('workspace_id')
      .notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
    connectionId: text('connection_id')
      .notNull().references(() => connections.id, { onDelete: 'cascade' }),
    collection: text('collection').notNull(),
    purpose: text('purpose').notNull(),
    fields: jsonb('fields').$type<string[]>().notNull(),
    approvedBy: text('approved_by').notNull(),
    approvedAt: tstz('approved_at').notNull(),
    expiresAt: tstz('expires_at').notNull(),
    /** Pin to archive scope. Renewing the archive invalidates this ASK consent. */
    archiveApprovedAt: tstz('archive_approved_at').notNull(),
    revision: text('revision').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    revokedAt: tstz('revoked_at'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.connectionId, t.collection, t.purpose] }),
    index('ask_moysklad_native_expiry_idx').on(t.expiresAt),
    check('ask_moysklad_native_first_party_only', sql`${t.purpose} = 'first_party_answer'`),
  ],
)

export const moyskladReadObjects = pgTable(
  'moysklad_read_objects',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    connectionId: text('connection_id')
      .notNull()
      .references(() => connections.id, { onDelete: 'cascade' }),
    collection: text('collection').notNull(),
    providerId: text('provider_id').notNull(),
    iv: text('iv').notNull(),
    authTag: text('auth_tag').notNull(),
    ciphertext: text('ciphertext').notNull(),
    payloadHash: text('payload_hash').notNull(),
    seenAt: tstz('seen_at').notNull(),
    /** Full pass that last saw this row (0079). */
    lastSeenPass: integer('last_seen_pass').notNull().default(1),
    /** Set when a stable full pass no longer sees the row; cleared if it comes back. */
    deletedAt: tstz('deleted_at'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.connectionId, t.collection, t.providerId] }),
    index('moysklad_read_objects_connection_idx').on(t.workspaceId, t.connectionId, t.collection),
  ],
)

export const moyskladReadProgress = pgTable(
  'moysklad_read_progress',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    connectionId: text('connection_id')
      .notNull()
      .references(() => connections.id, { onDelete: 'cascade' }),
    collection: text('collection').notNull(),
    nextOffset: integer('next_offset').notNull().default(0),
    fetchedCount: integer('fetched_count').notNull().default(0),
    reportedTotal: integer('reported_total'),
    state: text('state').notNull().default('not_started'),
    checkedAt: tstz('checked_at').notNull(),
    /** Current full pass; a re-scan starts the next one (0079). */
    pass: integer('pass').notNull().default(1),
    /** False once the provider total moved during this pass; such a pass deletes nothing. */
    passStable: boolean('pass_stable').notNull().default(true),
    lastCompletedAt: tstz('last_completed_at'),
    lastCompletedCount: integer('last_completed_count'),
    lastTombstoned: integer('last_tombstoned'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.connectionId, t.collection] }),
    check('moysklad_read_progress_offset', sql`${t.nextOffset} >= 0`),
    check(
      'moysklad_read_progress_state',
      sql`${t.state} in ('not_started', 'partial', 'page_exhausted_unverified', 'provider_total_changed')`,
    ),
  ],
)

/**
 * Airtable's request budget is global per provider base, not per workspace.
 * A short row-lock transaction reserves each 230ms slot; external HTTP and
 * provider 429 cooldown never hold a database connection or transaction.
 * No credentials, personal data, workspace IDs or provider responses are stored.
 */
export const airtableRequestBudgets = pgTable('airtable_request_budgets', {
  baseId: text('base_id').primaryKey(),
  nextAt: tstz('next_at').notNull(),
  blockedUntil: tstz('blocked_until').notNull(),
  /** Actual last HTTP dispatch, not just an allocated future reservation. */
  lastStartedAt: tstz('last_started_at').notNull(),
})

/**
 * Provider-neutral distributed per-credential read rate budget.
 * A one-way fingerprint is stored, not merchant credentials.
 */
export const providerRequestBudgets = pgTable('provider_request_budgets', {
  scopeHash: text('scope_hash').primaryKey(),
  lastStartedAt: tstz('last_started_at').notNull(),
  blockedUntil: tstz('blocked_until').notNull(),
})

/**
 * A MoySklad Vendor callback proves only the account's installation lifecycle.
 * No tenant ownership is inferred until a separately authenticated AERA owner
 * proves the provider account and the first read. Tokens remain encrypted.
 */
export const moyskladVendorJti = pgTable(
  'moysklad_vendor_jti',
  {
    jti: text('jti').primaryKey(),
    expiresAt: tstz('expires_at').notNull(),
  },
  (t) => [index('moysklad_vendor_jti_expiry').on(t.expiresAt)],
)

export const moyskladVendorRequests = pgTable(
  'moysklad_vendor_requests',
  {
    requestId: text('request_id').primaryKey(),
    expiresAt: tstz('expires_at').notNull(),
    /** SHA-256 of canonical method/app/account/raw body. No tokens stored here. */
    requestFingerprint: text('request_fingerprint'),
    /** Provider response after a fully committed installation transaction. */
    responseStatus: text('response_status'),
  },
  (t) => [index('moysklad_vendor_requests_expiry').on(t.expiresAt)],
)

export const moyskladVendorInstallations = pgTable(
  'moysklad_vendor_installations',
  {
    appId: text('app_id').notNull(),
    accountId: text('account_id').notNull(),
    phase: text('phase').notNull(),
    workspaceId: text('workspace_id').references(() => workspaces.id, { onDelete: 'set null' }),
    connectionId: text('connection_id').references(() => connections.id, { onDelete: 'set null' }),
    tokenCiphertext: text('token_ciphertext'),
    claimExpiresAt: tstz('claim_expires_at'),
    activationAckAt: tstz('activation_ack_at'),
    activationAttemptAt: tstz('activation_attempt_at'),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.appId, t.accountId] }),
    uniqueIndex('moysklad_vendor_connection_unique').on(t.connectionId),
    check('moysklad_vendor_installations_phase',
      sql`${t.phase} in ('PENDING_OWNER_CLAIM', 'CLAIMING', 'ACTIVE', 'SUSPENDED', 'UNINSTALLED')`),
    check('moysklad_vendor_installations_tenant', sql`
      (${t.phase} = 'ACTIVE' and ${t.workspaceId} is not null and ${t.connectionId} is not null and ${t.tokenCiphertext} is not null and ${t.claimExpiresAt} is null)
      or (${t.phase} = 'CLAIMING' and ${t.workspaceId} is not null and ${t.connectionId} is null and ${t.tokenCiphertext} is not null and ${t.claimExpiresAt} is not null)
      or (${t.phase} = 'PENDING_OWNER_CLAIM' and ${t.workspaceId} is null and ${t.connectionId} is null and ${t.tokenCiphertext} is not null and ${t.claimExpiresAt} is null)
      or (${t.phase} in ('SUSPENDED','UNINSTALLED') and ${t.workspaceId} is null and ${t.connectionId} is null and ${t.tokenCiphertext} is null and ${t.claimExpiresAt} is null)
    `),
  ],
)


/** Short-lived, single-use proof that a MoySklad admin opened our installed iframe. */
export const moyskladVendorClaimTickets = pgTable(
  'moysklad_vendor_claim_tickets',
  {
    ticketHash: text('ticket_hash').primaryKey(),
    appId: text('app_id').notNull(),
    accountId: text('account_id').notNull(),
    userUidHash: text('user_uid_hash').notNull(),
    expiresAt: tstz('expires_at').notNull(),
    consumedAt: tstz('consumed_at'),
  },
  (t) => [
    foreignKey({ columns: [t.appId, t.accountId], foreignColumns: [moyskladVendorInstallations.appId, moyskladVendorInstallations.accountId], name: 'moysklad_vendor_claim_tickets_identity' }).onDelete('cascade'),
    index('moysklad_vendor_claim_tickets_expiry').on(t.expiresAt),
    index('moysklad_vendor_claim_tickets_account').on(t.appId, t.accountId),
    check('moysklad_vendor_ticket_hash_format', sql`${t.ticketHash} ~ '^[a-f0-9]{64}$'`),
    check('moysklad_vendor_ticket_user_hash_format', sql`${t.userUidHash} ~ '^[a-f0-9]{64}$'`),
  ],
)

/**
 * Bitrix24 mass-market installation events are unattached to any AERA tenant.
 * OAuth grants are sealed with a provider-specific key, NOT exposed to the
 * customer or treated as workspace owner authorization.
 */
export const bitrix24Installations = pgTable('bitrix24_app_installations', {
  memberId: text('member_id').primaryKey(),
  portal: text('portal').notNull(),
  appTokenDigest: text('application_token_digest').notNull(),
  installerGrantCipher: text('installer_grant_ciphertext'),
  systemGrantCipher: text('system_grant_ciphertext'),
  installerEventAt: tstz('installer_event_at'),
  systemEventAt: tstz('system_event_at'),
  updatedAt: tstz('updated_at').notNull(),
}, (t) => [
  check('bitrix24_app_token_digest_format', sql`${t.appTokenDigest} ~ '^[a-f0-9]{64}$'`),
])

/**
 * Fiscal receipts are evidence, NOT canonical payments. Never count their
 * amounts again in the paid revenue metric. Only fields sanitized by the
 * dedicated OFD adapter may be stored; no customer/cashier/marking PII or raw
 * provider JSON. Owner-managed imports have no provider write credentials.
 */
export const fiscalEvidenceReceipts = pgTable(
  'fiscal_evidence_receipts',
  {
    workspaceId: text('workspace_id').notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** SHA-256 of OFD organisation and register identity, not an API secret. */
    sourceKey: text('source_key').notNull(),
    providerId: text('provider_id').notNull(),
    kkmRegId: text('kkm_reg_id').notNull(),
    fiscalDriveNumber: text('fiscal_drive_number').notNull(),
    fiscalDocumentNumber: integer('fiscal_document_number').notNull(),
    fiscalSign: text('fiscal_sign').notNull(),
    operation: text('operation').notNull(),
    totalMinor: bigint('total_minor', { mode: 'number' }).notNull(),
    cashRegisterLocalTime: text('cash_register_local_time').notNull(),
    ofdReceivedAtUtc: tstz('ofd_received_at_utc').notNull(),
    fnsFlcStatus: text('fns_flc_status'),
    fiscalValidity: text('fiscal_validity').notNull(),
    itemsCoverage: text('items_coverage').notNull(),
    items: jsonb('items').$type<Array<{
      position: number
      name: string
      quantity: number
      priceMinor: number
      amountMinor: number
      vatRateCode: number | null
    }> | null>(),
    importedAt: tstz('imported_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.sourceKey, t.providerId] }),
    index('fiscal_evidence_workspace_time_idx')
      .on(t.workspaceId, t.ofdReceivedAtUtc),
    check('fiscal_evidence_nonnegative_total', sql`${t.totalMinor} >= 0`),
    check('fiscal_evidence_validity', sql`${t.fiscalValidity} in ('accepted','not_confirmed')`),
    check('fiscal_evidence_items_coverage', sql`${t.itemsCoverage} in ('provided','not_available')`),
    check('fiscal_evidence_operation', sql`${t.operation} in ('sale','sale_refund','expense','expense_refund')`),
  ],
)
