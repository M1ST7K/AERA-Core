import {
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
import { sql } from 'drizzle-orm'
import { connections, syncJobs, users, workspaces } from './schema'

const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' })

export const workspaceOnboardingStage = pgEnum('workspace_onboarding_stage', [
  'workspace_created',
  'business_connection_connected',
  'activated',
])

/**
 * Server-owned onboarding progress. The grantee is fixed when the first active owner membership
 * creates this row and is never rewritten by ownership changes.
 */
export const workspaceOnboarding = pgTable(
  'workspace_onboarding',
  {
    workspaceId: text('workspace_id')
      .primaryKey()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    granteeUserId: text('grantee_user_id').notNull(),
    stage: workspaceOnboardingStage('stage').notNull().default('workspace_created'),
    firstBusinessConnectionId: text('first_business_connection_id').references(
      () => connections.id,
      {
        onDelete: 'set null',
      },
    ),
    activatedConnectionId: text('activated_connection_id').references(() => connections.id, {
      onDelete: 'set null',
    }),
    activatedSyncJobId: text('activated_sync_job_id').references(() => syncJobs.id, {
      onDelete: 'set null',
    }),
    firstIntegrationActivatedAt: tstz('first_integration_activated_at'),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (table) => [
    index('workspace_onboarding_grantee_idx').on(table.granteeUserId),
    index('workspace_onboarding_stage_idx').on(table.stage),
  ],
)

/**
 * Immutable anti-abuse evidence. Provenance ids intentionally do not cascade with operational
 * tenant data: deleting a workspace must not make the same grantee eligible for a fresh trial.
 */
export const trialGrants = pgTable(
  'trial_grants',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    granteeUserId: text('grantee_user_id').notNull(),
    trigger: text('trigger').notNull(),
    sourceConnectionId: text('source_connection_id').notNull(),
    sourceSyncJobId: text('source_sync_job_id').notNull(),
    grantedAt: tstz('granted_at').notNull(),
    expiresAt: tstz('expires_at').notNull(),
  },
  (table) => [
    uniqueIndex('trial_grants_grantee_uq').on(table.granteeUserId),
    uniqueIndex('trial_grants_workspace_uq').on(table.workspaceId),
    uniqueIndex('trial_grants_source_sync_job_uq').on(table.sourceSyncJobId),
    index('trial_grants_expires_idx').on(table.expiresAt),
    check('trial_grants_trigger_check', sql`${table.trigger} = 'FIRST_INTEGRATION_ACTIVATED'`),
    check('trial_grants_expiry_check', sql`${table.expiresAt} > ${table.grantedAt}`),
  ],
)

/**
 * Immutable 7×24h UTC trial granted at successful registration. One row per user; workspace_id is
 * the owner workspace created in the same register transaction. Logout, CRM reconnect and extra
 * workspaces must not insert or rewrite this row.
 */
export const registrationTrials = pgTable(
  'registration_trials',
  {
    userId: text('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').notNull(),
    trialStartedAt: tstz('trial_started_at').notNull(),
    trialEndsAt: tstz('trial_ends_at').notNull(),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('registration_trials_workspace_uq').on(table.workspaceId),
    index('registration_trials_ends_idx').on(table.trialEndsAt),
    check(
      'registration_trials_window_check',
      sql`${table.trialEndsAt} = ${table.trialStartedAt} + interval '168 hours'`,
    ),
  ],
)

export const freeAccessStatus = pgEnum('free_access_status', ['ACTIVE', 'EXHAUSTED', 'CONVERTED'])

/**
 * No-card Revenue Control access. `trial_grants` remain historical evidence and are never rewritten
 * by this table.
 */
export const freeAccess = pgTable(
  'free_access',
  {
    workspaceId: text('workspace_id')
      .primaryKey()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    activatedAt: tstz('activated_at').notNull(),
    firstBriefGeneratedAt: tstz('first_brief_generated_at'),
    firstBriefViewedAt: tstz('first_brief_viewed_at'),
    status: freeAccessStatus('status').notNull().default('ACTIVE'),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (table) => [index('free_access_status_idx').on(table.status)],
)

export const insightLifecycle = pgEnum('insight_lifecycle', [
  'OPEN',
  'ACKNOWLEDGED',
  'RESOLVED',
  'DISMISSED',
])

export const insightStates = pgTable(
  'insight_states',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    fingerprint: text('fingerprint').notNull(),
    lifecycle: insightLifecycle('lifecycle').notNull().default('OPEN'),
    usefulness: text('usefulness'),
    updatedAt: tstz('updated_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.fingerprint] }),
    index('insight_states_workspace_idx').on(table.workspaceId, table.updatedAt),
    check(
      'insight_states_usefulness_check',
      sql`${table.usefulness} is null or ${table.usefulness} in ('USEFUL', 'NOT_USEFUL')`,
    ),
  ],
)

export const forecastSnapshots = pgTable(
  'forecast_snapshots',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    horizon: text('horizon').notNull(),
    asOf: tstz('as_of').notNull(),
    projectedMinor: integer('projected_minor'),
    actualMinor: integer('actual_minor'),
    createdAt: tstz('created_at').notNull(),
  },
  (table) => [
    index('forecast_snapshots_workspace_idx').on(table.workspaceId, table.asOf),
    check('forecast_snapshots_horizon_check', sql`${table.horizon} in ('D30', 'D14', 'D7')`),
  ],
)

export const askAeraMessages = pgTable(
  'ask_aera_messages',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    sessionId: text('session_id').notNull(),
    role: text('role').notNull(),
    text: text('text').notNull(),
    kind: text('kind'),
    /** Typed answer blocks (ADR-025) so history shows the cards again; null for older turns. */
    blocks: jsonb('blocks'),
    createdAt: tstz('created_at').notNull(),
  },
  (table) => [
    index('ask_aera_messages_user_idx').on(table.workspaceId, table.userId, table.createdAt),
    index('ask_aera_messages_session_idx').on(
      table.workspaceId,
      table.userId,
      table.sessionId,
      table.createdAt,
    ),
    check('ask_aera_messages_role_check', sql`${table.role} in ('user', 'assistant')`),
  ],
)

/** Writes Ask proposed and the person confirms with a button (ADR-025 step 7, ADR-023). */
export const askPendingActions = pgTable(
  'ask_pending_actions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    actorId: text('actor_id').notNull(),
    sessionId: text('session_id').notNull(),
    tool: text('tool').notNull(),
    risk: text('risk').notNull(),
    args: jsonb('args').notNull(),
    argsHash: text('args_hash').notNull(),
    preview: jsonb('preview').notNull(),
    status: text('status').notNull(),
    createdAt: tstz('created_at').notNull(),
    expiresAt: tstz('expires_at').notNull(),
    decidedAt: tstz('decided_at'),
    result: jsonb('result'),
    failure: text('failure'),
  },
  (table) => [
    index('ask_pending_actions_actor_idx').on(table.workspaceId, table.actorId, table.createdAt),
    check(
      'ask_pending_actions_status_check',
      sql`${table.status} in ('proposed', 'confirmed', 'rejected', 'expired', 'failed', 'unknown', 'superseded')`,
    ),
  ],
)

export const ONBOARDING_TENANT_TABLES = [
  workspaceOnboarding,
  trialGrants,
  freeAccess,
  insightStates,
  forecastSnapshots,
  askAeraMessages,
] as const

/** Requests per caller per fixed window (Ask questions), shared by every API instance. */
export const requestRateWindows = pgTable(
  'request_rate_windows',
  {
    key: text('key').notNull(),
    windowStart: tstz('window_start').notNull(),
    count: integer('count').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.key, table.windowStart] }),
    index('request_rate_windows_start_idx').on(table.windowStart),
  ],
)

/** Idempotency keys of client-visible requests (chat sends): one outcome per key, with a TTL. */
export const requestIdempotency = pgTable(
  'request_idempotency',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    fingerprint: text('fingerprint').notNull(),
    status: text('status').notNull(),
    result: jsonb('result'),
    createdAt: tstz('created_at').notNull(),
    expiresAt: tstz('expires_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.key] }),
    index('request_idempotency_expires_idx').on(table.expiresAt),
    check('request_idempotency_status_check', sql`${table.status} in ('pending', 'done')`),
  ],
)

/**
 * One Free plan per verified owner email (anti-abuse evidence). `email_key` is a SHA-256 of the
 * normalised email. Rows never cascade: deleting the user or workspace must not free the email
 * for another Free workspace.
 */
export const freePlanGrants = pgTable(
  'free_plan_grants',
  {
    emailKey: text('email_key').primaryKey(),
    userId: text('user_id').notNull(),
    workspaceId: text('workspace_id').notNull(),
    /** SHA-256 of the owner's verified E.164 phone; one Free per phone. */
    phoneKey: text('phone_key'),
    grantedAt: tstz('granted_at').notNull(),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('free_plan_grants_user_uq').on(table.userId),
    uniqueIndex('free_plan_grants_workspace_uq').on(table.workspaceId),
    uniqueIndex('free_plan_grants_phone_uq')
      .on(table.phoneKey)
      .where(sql`${table.phoneKey} is not null`),
  ],
)

/**
 * The owner's phone, verified by Telegram: the AERA bot accepts only a contact that belongs to the
 * same Telegram account that is linked to this AERA user. Only a hash of the number is kept.
 */
export const ownerPhoneVerifications = pgTable(
  'owner_phone_verifications',
  {
    userId: text('user_id').primaryKey(),
    phoneKey: text('phone_key').notNull(),
    telegramUserId: text('telegram_user_id').notNull(),
    verifiedAt: tstz('verified_at').notNull(),
  },
  (table) => [index('owner_phone_verifications_phone_idx').on(table.phoneKey)],
)
