import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core'
import { workspaces } from './schema'

/**
 * Native CRM records (Major 3). Every row carries workspace_id; queries always filter by it.
 * Custom property values live in `properties` keyed by definition key and are validated by the
 * service against crm_property_definitions. Records are soft-deleted (`deleted_at`) and restorable.
 */

const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' })
const workspaceId = () =>
  text('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' })

const recordColumns = () => ({
  id: text('id').primaryKey(),
  workspaceId: workspaceId(),
  ownerUserId: text('owner_user_id'),
  /** Lower-cased display name: the stable sort and search key. */
  sortName: text('sort_name').notNull(),
  properties: jsonb('properties')
    .notNull()
    .default(sql`'{}'::jsonb`),
  version: integer('version').notNull().default(1),
  createdAt: tstz('created_at').notNull(),
  updatedAt: tstz('updated_at').notNull(),
  createdBy: text('created_by'),
  updatedBy: text('updated_by'),
  deletedAt: tstz('deleted_at'),
})

export const crmCompanies = pgTable(
  'crm_companies',
  {
    ...recordColumns(),
    name: text('name').notNull(),
    domain: text('domain'),
    industry: text('industry'),
    phone: text('phone'),
  },
  (t) => [
    index('crm_companies_ws_updated_idx').on(t.workspaceId, t.updatedAt, t.id),
    index('crm_companies_ws_name_idx').on(t.workspaceId, t.sortName, t.id),
    index('crm_companies_ws_domain_idx').on(t.workspaceId, t.domain),
  ],
)

export const crmContacts = pgTable(
  'crm_contacts',
  {
    ...recordColumns(),
    firstName: text('first_name'),
    lastName: text('last_name'),
    email: text('email'),
    phone: text('phone'),
    jobTitle: text('job_title'),
    primaryCompanyId: text('primary_company_id').references(() => crmCompanies.id, {
      onDelete: 'set null',
    }),
  },
  (t) => [
    index('crm_contacts_ws_updated_idx').on(t.workspaceId, t.updatedAt, t.id),
    index('crm_contacts_ws_name_idx').on(t.workspaceId, t.sortName, t.id),
    index('crm_contacts_ws_email_idx').on(t.workspaceId, t.email),
    index('crm_contacts_ws_company_idx').on(t.workspaceId, t.primaryCompanyId),
  ],
)

export const crmPipelines = pgTable(
  'crm_pipelines',
  {
    id: text('id').primaryKey(),
    workspaceId: workspaceId(),
    name: text('name').notNull(),
    position: integer('position').notNull(),
    isDefault: boolean('is_default').notNull().default(false),
    archivedAt: tstz('archived_at'),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [
    index('crm_pipelines_ws_idx').on(t.workspaceId, t.position),
    uniqueIndex('crm_pipelines_one_default_uq')
      .on(t.workspaceId)
      .where(sql`${t.isDefault}`),
  ],
)

export const crmPipelineStages = pgTable(
  'crm_pipeline_stages',
  {
    id: text('id').primaryKey(),
    workspaceId: workspaceId(),
    pipelineId: text('pipeline_id')
      .notNull()
      .references(() => crmPipelines.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    position: integer('position').notNull(),
    kind: text('kind', { enum: ['open', 'won', 'lost'] }).notNull(),
    probability: integer('probability'),
    forecastCategory: text('forecast_category', {
      enum: ['pipeline', 'best_case', 'commit', 'closed_won', 'closed_lost'],
    }).notNull(),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [
    index('crm_stages_pipeline_idx').on(t.workspaceId, t.pipelineId, t.position),
    check('crm_stages_kind_check', sql`${t.kind} in ('open', 'won', 'lost')`),
    check(
      'crm_stages_forecast_check',
      sql`${t.forecastCategory} in ('pipeline', 'best_case', 'commit', 'closed_won', 'closed_lost')`,
    ),
    check(
      'crm_stages_probability_check',
      sql`${t.probability} is null or (${t.probability} >= 0 and ${t.probability} <= 100)`,
    ),
  ],
)

export const crmDeals = pgTable(
  'crm_deals',
  {
    ...recordColumns(),
    name: text('name').notNull(),
    pipelineId: text('pipeline_id')
      .notNull()
      .references(() => crmPipelines.id),
    stageId: text('stage_id')
      .notNull()
      .references(() => crmPipelineStages.id),
    amountMinor: bigint('amount_minor', { mode: 'number' }),
    currency: text('currency').notNull(),
    amountSource: text('amount_source', { enum: ['manual', 'line_items'] })
      .notNull()
      .default('manual'),
    expectedCloseDate: text('expected_close_date'),
    stageChangedAt: tstz('stage_changed_at').notNull(),
    closedAt: tstz('closed_at'),
    lostReason: text('lost_reason'),
    /** Where the deal came from (сайт, Авито, рекомендация); free text, null = unknown. */
    source: text('source'),
  },
  (t) => [
    index('crm_deals_ws_updated_idx').on(t.workspaceId, t.updatedAt, t.id),
    index('crm_deals_ws_name_idx').on(t.workspaceId, t.sortName, t.id),
    index('crm_deals_ws_stage_idx').on(t.workspaceId, t.pipelineId, t.stageId),
    check('crm_deals_currency_check', sql`${t.currency} ~ '^[A-Z]{3}$'`),
    check('crm_deals_amount_source_check', sql`${t.amountSource} in ('manual', 'line_items')`),
  ],
)

export const crmPropertyDefinitions = pgTable(
  'crm_property_definitions',
  {
    id: text('id').primaryKey(),
    workspaceId: workspaceId(),
    objectType: text('object_type').notNull(),
    key: text('key').notNull(),
    label: text('label').notNull(),
    type: text('type').notNull(),
    options: jsonb('options')
      .notNull()
      .default(sql`'[]'::jsonb`),
    required: boolean('required').notNull().default(false),
    position: integer('position').notNull(),
    archivedAt: tstz('archived_at'),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [uniqueIndex('crm_property_key_uq').on(t.workspaceId, t.objectType, t.key)],
)

export const crmAssociations = pgTable(
  'crm_associations',
  {
    id: text('id').primaryKey(),
    workspaceId: workspaceId(),
    fromType: text('from_type').notNull(),
    fromId: text('from_id').notNull(),
    toType: text('to_type').notNull(),
    toId: text('to_id').notNull(),
    label: text('label'),
    createdAt: tstz('created_at').notNull(),
    createdBy: text('created_by'),
    deletedAt: tstz('deleted_at'),
  },
  (t) => [
    uniqueIndex('crm_associations_pair_uq')
      .on(t.workspaceId, t.fromType, t.fromId, t.toType, t.toId)
      .where(sql`${t.deletedAt} is null`),
    index('crm_associations_to_idx').on(t.workspaceId, t.toType, t.toId),
  ],
)

export const crmTags = pgTable(
  'crm_tags',
  {
    id: text('id').primaryKey(),
    workspaceId: workspaceId(),
    name: text('name').notNull(),
    /** Lower-cased name; one tag per name in a workspace. */
    nameKey: text('name_key').notNull(),
    color: text('color'),
    createdAt: tstz('created_at').notNull(),
  },
  (t) => [uniqueIndex('crm_tags_name_uq').on(t.workspaceId, t.nameKey)],
)

export const crmRecordTags = pgTable(
  'crm_record_tags',
  {
    workspaceId: workspaceId(),
    objectType: text('object_type').notNull(),
    objectId: text('object_id').notNull(),
    tagId: text('tag_id')
      .notNull()
      .references(() => crmTags.id, { onDelete: 'cascade' }),
    createdAt: tstz('created_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.objectType, t.objectId, t.tagId] }),
    index('crm_record_tags_tag_idx').on(t.workspaceId, t.tagId),
  ],
)

/** Append-only (DB trigger). object_type is open: other modules log their objects here too. */
export const crmAuditEvents = pgTable(
  'crm_audit_events',
  {
    id: text('id').primaryKey(),
    workspaceId: workspaceId(),
    at: tstz('at').notNull(),
    actorId: text('actor_id'),
    origin: text('origin', {
      enum: ['user', 'workflow', 'integration', 'system', 'ai'],
    }).notNull(),
    correlationId: text('correlation_id'),
    action: text('action').notNull(),
    objectType: text('object_type').notNull(),
    objectId: text('object_id').notNull(),
    before: jsonb('before'),
    after: jsonb('after'),
  },
  (t) => [
    index('crm_audit_object_idx').on(t.workspaceId, t.objectType, t.objectId, t.at, t.id),
    index('crm_audit_ws_time_idx').on(t.workspaceId, t.at, t.id),
    check(
      'crm_audit_origin_check',
      sql`${t.origin} in ('user', 'workflow', 'integration', 'system', 'ai')`,
    ),
  ],
)

/** A repeated create with the same Idempotency-Key returns the first result. */
export const crmIdempotencyKeys = pgTable(
  'crm_idempotency_keys',
  {
    workspaceId: workspaceId(),
    scope: text('scope').notNull(),
    key: text('key').notNull(),
    responseObjectId: text('response_object_id').notNull(),
    createdAt: tstz('created_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.scope, t.key] })],
)

/**
 * Cabinet working set for views, merges and idempotent replays. Contacts, companies and deals
 * themselves live in crm_*; this document is not a second CRM.
 */
export const crmCabinetState = pgTable('crm_cabinet_state', {
  workspaceId: text('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  document: jsonb('document').notNull(),
  updatedAt: tstz('updated_at').notNull(),
})
