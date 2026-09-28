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

export const workspaceRole = pgEnum('workspace_role', ['owner', 'admin', 'viewer'])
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
    check(
      'workspaces_expected_business_sources_range',
      sql`${t.expectedBusinessSources} is null or (${t.expectedBusinessSources} >= 1 and ${t.expectedBusinessSources} <= ${t.maxBusinessConnections})`,
    ),
  ],
)

export const retentionPolicies = pgTable('retention_policies', {
  workspaceId: text('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  rawEnvelopeDays: integer('raw_envelope_days').notNull(),
  canonicalRecordDays: integer('canonical_record_days').notNull(),
  operationalSignalDays: integer('operational_signal_days').notNull(),
  updatedBy: text('updated_by').notNull(),
  updatedAt: tstz('updated_at').notNull(),
})

export const workspaceMemberships = pgTable(
  'workspace_memberships',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    // Users are owned by the identity provider; a membership may precede the local profile row.
    userId: text('user_id').notNull(),
    role: workspaceRole('role').notNull(),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.userId] }),
    index('workspace_memberships_user_idx').on(t.userId),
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

export const oauthTransactions = pgTable(
  'oauth_transactions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    providerKey: text('provider_key').notNull(),
    actorId: text('actor_id').notNull(),
    connectionKind: connectionKind('connection_kind').notNull(),
    stateHash: text('state_hash').notNull(),
    requestedScopes: jsonb('requested_scopes').notNull(),
    createdAt: tstz('created_at').notNull(),
    expiresAt: tstz('expires_at').notNull(),
    consumedAt: tstz('consumed_at'),
  },
  (t) => [
    uniqueIndex('oauth_transactions_state_uq').on(t.stateHash),
    index('oauth_transactions_workspace_provider_idx').on(
      t.workspaceId,
      t.providerKey,
      t.expiresAt,
    ),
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

export const businessGraphEdges = pgTable(
  'business_graph_edges',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    fromRecordId: text('from_record_id')
      .notNull()
      .references(() => canonicalRecords.id, { onDelete: 'cascade' }),
    toRecordId: text('to_record_id')
      .notNull()
      .references(() => canonicalRecords.id, { onDelete: 'cascade' }),
    relationType: text('relation_type').notNull(),
    sourceConnectionId: text('source_connection_id').references(() => connections.id, {
      onDelete: 'cascade',
    }),
    attributionMethod: text('attribution_method').notNull(),
    confidence: integer('confidence').notNull(),
    validFrom: tstz('valid_from').notNull(),
    validTo: tstz('valid_to'),
    calculatedAt: tstz('calculated_at').notNull(),
  },
  (t) => [
    primaryKey({
      columns: [t.workspaceId, t.fromRecordId, t.toRecordId, t.relationType, t.attributionMethod],
    }),
    index('business_graph_edges_from_idx').on(t.workspaceId, t.fromRecordId, t.relationType),
    index('business_graph_edges_to_idx').on(t.workspaceId, t.toRecordId, t.relationType),
  ],
)

export const investigations = pgTable(
  'investigations',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    triggerKind: text('trigger_kind').notNull(),
    triggerId: text('trigger_id').notNull(),
    triggerType: text('trigger_type').notNull(),
    titleKey: text('title_key').notNull(),
    status: text('status').notNull(),
    periodFrom: tstz('period_from').notNull(),
    periodTo: tstz('period_to').notNull(),
    comparisonFrom: tstz('comparison_from').notNull(),
    comparisonTo: tstz('comparison_to').notNull(),
    primaryMetricKey: text('primary_metric_key'),
    evidence: jsonb('evidence').notNull(),
    hypotheses: jsonb('hypotheses').notNull(),
    confidence: text('confidence').notNull(),
    estimatedImpact: jsonb('estimated_impact'),
    recommendations: jsonb('recommendations').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [index('investigations_workspace_created_idx').on(t.workspaceId, t.createdAt)],
)

export const alertRules = pgTable(
  'alert_rules',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    kinds: jsonb('kinds').notNull(),
    minimumSeverity: text('minimum_severity').notNull(),
    destinations: jsonb('destinations').notNull(),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [index('alert_rules_workspace_idx').on(t.workspaceId, t.createdAt)],
)

export const alerts = pgTable(
  'alerts',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    ruleId: text('rule_id').notNull(),
    fingerprint: text('fingerprint').notNull(),
    kind: text('kind').notNull(),
    sourceType: text('source_type').notNull(),
    sourceId: text('source_id').notNull(),
    severity: text('severity').notNull(),
    titleKey: text('title_key').notNull(),
    params: jsonb('params').notNull(),
    status: text('status').notNull(),
    firstTriggeredAt: tstz('first_triggered_at').notNull(),
    lastTriggeredAt: tstz('last_triggered_at').notNull(),
    occurrences: integer('occurrences').notNull().default(1),
    acknowledgedBy: text('acknowledged_by'),
    acknowledgedAt: tstz('acknowledged_at'),
    resolvedAt: tstz('resolved_at'),
    deliveries: jsonb('deliveries').notNull(),
  },
  (t) => [
    uniqueIndex('alerts_fingerprint_uq').on(t.workspaceId, t.ruleId, t.fingerprint),
    index('alerts_workspace_time_idx').on(t.workspaceId, t.lastTriggeredAt),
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

export const TENANT_TABLES = [
  retentionPolicies,
  workspaceMemberships,
  dashboardLayouts,
  oauthTransactions,
  connections,
  connectorCredentials,
  mappingProfiles,
  authorityPolicies,
  crossConnectionLinkRules,
  rawIngestionEnvelopes,
  canonicalRecords,
  businessGraphEdges,
  investigations,
  alertRules,
  alerts,
  recordIdentifiers,
  dataQualityIssues,
  auditLog,
  syncJobs,
  syncCursors,
  metricFacts,
] as const
