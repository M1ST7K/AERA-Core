import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core'
import type { BusinessHours, ServiceTopic, SlaTargets, TicketTagsOrigin } from '@aera/domain'
import { users, workspaces } from './schema'

const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' })

/** SLA goals per priority; one default policy per workspace is applied to new tickets. */
export const serviceSlaPolicies = pgTable(
  'service_sla_policies',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    isDefault: boolean('is_default').notNull().default(false),
    targets: jsonb('targets').$type<SlaTargets>().notNull(),
    /** Working schedule in the workspace time zone; null = 24/7 (migration 0115). */
    businessHours: jsonb('business_hours').$type<BusinessHours>(),
    pauseOnPending: boolean('pause_on_pending').notNull().default(false),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
    version: integer('version').notNull().default(1),
  },
  (t) => [
    index('service_sla_policies_workspace_idx').on(t.workspaceId),
    uniqueIndex('service_sla_policies_default_uq')
      .on(t.workspaceId)
      .where(sql`${t.isDefault}`),
  ],
)

/** Help desk tickets. contact_id/company_id point at CRM records (Major 3) by id. */
export const serviceTickets = pgTable(
  'service_tickets',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    number: integer('number').notNull(),
    subject: text('subject').notNull(),
    description: text('description').notNull(),
    status: text('status').notNull(),
    priority: text('priority').notNull(),
    channel: text('channel').notNull(),
    assigneeUserId: text('assignee_user_id').references(() => users.id, { onDelete: 'set null' }),
    contactId: text('contact_id'),
    companyId: text('company_id'),
    sourceFormId: text('source_form_id'),
    tags: jsonb('tags').$type<string[]>().notNull(),
    /** Who last set the tags: the model (`ai`) or a person (`user`). Null = none. */
    tagsOrigin: text('tags_origin').$type<TicketTagsOrigin>(),
    topicId: text('topic_id'),
    slaPolicyId: text('sla_policy_id').references(() => serviceSlaPolicies.id, {
      onDelete: 'set null',
    }),
    firstResponseDueAt: tstz('first_response_due_at'),
    resolutionDueAt: tstz('resolution_due_at'),
    firstRespondedAt: tstz('first_responded_at'),
    solvedAt: tstz('solved_at'),
    closedAt: tstz('closed_at'),
    slaPausedAt: tstz('sla_paused_at'),
    slaPausedMinutes: integer('sla_paused_minutes').notNull().default(0),
    createdBy: text('created_by'),
    idempotencyKey: text('idempotency_key'),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
    version: integer('version').notNull().default(1),
  },
  (t) => [
    uniqueIndex('service_tickets_number_uq').on(t.workspaceId, t.number),
    uniqueIndex('service_tickets_idempotency_uq').on(t.workspaceId, t.idempotencyKey),
    index('service_tickets_updated_idx').on(t.workspaceId, t.updatedAt),
    index('service_tickets_status_idx').on(t.workspaceId, t.status),
    check(
      'service_tickets_status_check',
      sql`${t.status} in ('new', 'open', 'pending', 'on_hold', 'solved', 'closed')`,
    ),
    check(
      'service_tickets_priority_check',
      sql`${t.priority} in ('low', 'normal', 'high', 'urgent')`,
    ),
    check(
      'service_tickets_tags_origin_check',
      sql`${t.tagsOrigin} is null or ${t.tagsOrigin} in ('ai', 'user')`,
    ),
  ],
)

/** Workspace topic catalog. Absence of a row means the built-in default list. */
export const serviceTopicCatalogs = pgTable('service_topic_catalogs', {
  workspaceId: text('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  topics: jsonb('topics').$type<ServiceTopic[]>().notNull(),
  updatedAt: tstz('updated_at').notNull(),
})

/** Append-only ticket history: comments, logged replies and every field change. */
export const serviceTicketEvents = pgTable(
  'service_ticket_events',
  {
    id: text('id').primaryKey(),
    /** Insertion order; events written in the same instant keep the order they happened in. */
    seq: bigint('seq', { mode: 'number' }).generatedAlwaysAsIdentity(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    ticketId: text('ticket_id')
      .notNull()
      .references(() => serviceTickets.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    actorId: text('actor_id'),
    origin: text('origin').notNull(),
    correlationId: text('correlation_id'),
    body: text('body'),
    data: jsonb('data').$type<Record<string, string | number | boolean | null>>().notNull(),
    at: tstz('at').notNull(),
  },
  (t) => [
    index('service_ticket_events_ticket_idx').on(t.ticketId, t.at, t.seq),
    check(
      'service_ticket_events_origin_check',
      sql`${t.origin} in ('user', 'workflow', 'integration', 'system', 'ai')`,
    ),
  ],
)

/** Knowledge base categories (migration 0116). */
export const serviceKbCategories = pgTable(
  'service_kb_categories',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    position: integer('position').notNull().default(0),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [index('service_kb_categories_workspace_idx').on(t.workspaceId, t.position)],
)

/** Knowledge base articles; the help center shows only `published` ones. */
export const serviceKbArticles = pgTable(
  'service_kb_articles',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    categoryId: text('category_id').references(() => serviceKbCategories.id, {
      onDelete: 'set null',
    }),
    title: text('title').notNull(),
    slug: text('slug').notNull(),
    summary: text('summary').notNull().default(''),
    body: text('body').notNull(),
    keywords: jsonb('keywords').$type<string[]>().notNull(),
    status: text('status').notNull(),
    views: integer('views').notNull().default(0),
    helpfulYes: integer('helpful_yes').notNull().default(0),
    helpfulNo: integer('helpful_no').notNull().default(0),
    authorId: text('author_id'),
    publishedAt: tstz('published_at'),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
    version: integer('version').notNull().default(1),
  },
  (t) => [
    index('service_kb_articles_workspace_idx').on(t.workspaceId, t.status, t.updatedAt),
    uniqueIndex('service_kb_articles_slug_uq').on(t.workspaceId, t.slug),
    check(
      'service_kb_articles_status_check',
      sql`${t.status} in ('draft', 'published', 'archived')`,
    ),
  ],
)

/** One public help center per workspace, reachable by a random key. */
export const serviceHelpCenters = pgTable(
  'service_help_centers',
  {
    workspaceId: text('workspace_id')
      .primaryKey()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    publicKey: text('public_key').notNull(),
    enabled: boolean('enabled').notNull().default(false),
    title: text('title').notNull(),
    updatedAt: tstz('updated_at').notNull(),
  },
  (t) => [uniqueIndex('service_help_centers_key_uq').on(t.publicKey)],
)

/** NPS / CSAT survey settings (migration 0117). Absence = defaults, nothing automatic. */
export const serviceSurveySettings = pgTable('service_survey_settings', {
  workspaceId: text('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  csatOnSolve: boolean('csat_on_solve').notNull().default(false),
  followUpLowScores: boolean('follow_up_low_scores').notNull().default(true),
  npsQuestion: text('nps_question').notNull(),
  csatQuestion: text('csat_question').notNull(),
  updatedAt: tstz('updated_at').notNull(),
})

/** One personal survey link. Only the SHA-256 of the token is stored. */
export const serviceSurveyRequests = pgTable(
  'service_survey_requests',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    tokenHash: text('token_hash').notNull(),
    ticketId: text('ticket_id').references(() => serviceTickets.id, { onDelete: 'set null' }),
    recipient: text('recipient'),
    question: text('question').notNull(),
    createdBy: text('created_by'),
    createdAt: tstz('created_at').notNull(),
    expiresAt: tstz('expires_at').notNull(),
    answeredAt: tstz('answered_at'),
    score: integer('score'),
    comment: text('comment'),
    feedbackId: text('feedback_id'),
    followUpTicketId: text('follow_up_ticket_id'),
  },
  (t) => [
    uniqueIndex('service_survey_requests_token_uq').on(t.tokenHash),
    index('service_survey_requests_workspace_idx').on(t.workspaceId, t.createdAt),
    index('service_survey_requests_ticket_idx').on(t.workspaceId, t.ticketId),
    check('service_survey_requests_kind_check', sql`${t.kind} in ('nps', 'csat')`),
    check(
      'service_survey_requests_score_check',
      sql`${t.score} is null or (${t.kind} = 'nps' and ${t.score} between 0 and 10) or (${t.kind} = 'csat' and ${t.score} between 1 and 5)`,
    ),
  ],
)
