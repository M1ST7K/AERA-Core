import { sql } from 'drizzle-orm'
import {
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
import { workspaces } from './schema'

const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' })

export const investigationStatus = pgEnum('investigation_status', ['open', 'resolved', 'archived'])

export const investigations = pgTable(
  'investigations',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    summary: text('summary'),
    status: investigationStatus('status').notNull().default('open'),
    ownerUserId: text('owner_user_id').notNull(),
    createdBy: text('created_by').notNull(),
    version: integer('version').notNull().default(1),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
    resolvedAt: tstz('resolved_at'),
    archivedAt: tstz('archived_at'),
  },
  (table) => [
    uniqueIndex('investigations_workspace_id_id_uq').on(table.workspaceId, table.id),
    index('investigations_workspace_status_updated_idx').on(
      table.workspaceId,
      table.status,
      table.updatedAt,
    ),
    index('investigations_workspace_owner_idx').on(
      table.workspaceId,
      table.ownerUserId,
      table.updatedAt,
    ),
    check('investigations_title_nonempty', sql`length(btrim(${table.title})) > 0`),
    check('investigations_version_positive', sql`${table.version} > 0`),
    check(
      'investigations_terminal_timestamps_check',
      sql`(${table.status} = 'open' and ${table.resolvedAt} is null and ${table.archivedAt} is null)
        or (${table.status} = 'resolved' and ${table.resolvedAt} is not null and ${table.archivedAt} is null)
        or (${table.status} = 'archived' and ${table.archivedAt} is not null)`,
    ),
  ],
)

export const investigationParticipants = pgTable(
  'investigation_participants',
  {
    workspaceId: text('workspace_id').notNull(),
    investigationId: text('investigation_id').notNull(),
    userId: text('user_id').notNull(),
    addedBy: text('added_by').notNull(),
    addedAt: tstz('added_at').notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.investigationId, table.userId] }),
    foreignKey({
      columns: [table.workspaceId, table.investigationId],
      foreignColumns: [investigations.workspaceId, investigations.id],
      name: 'investigation_participants_investigation_fk',
    }).onDelete('cascade'),
    index('investigation_participants_workspace_user_idx').on(table.workspaceId, table.userId),
  ],
)

export const investigationTimeline = pgTable(
  'investigation_timeline',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    investigationId: text('investigation_id').notNull(),
    sequence: integer('sequence').notNull(),
    kind: text('kind').notNull(),
    actorUserId: text('actor_user_id'),
    at: tstz('at').notNull().defaultNow(),
    details: jsonb('details')
      .notNull()
      .default(sql`'{}'::jsonb`),
  },
  (table) => [
    foreignKey({
      columns: [table.workspaceId, table.investigationId],
      foreignColumns: [investigations.workspaceId, investigations.id],
      name: 'investigation_timeline_investigation_fk',
    }).onDelete('cascade'),
    uniqueIndex('investigation_timeline_workspace_investigation_sequence_uq').on(
      table.workspaceId,
      table.investigationId,
      table.sequence,
    ),
    uniqueIndex('investigation_timeline_workspace_investigation_id_uq').on(
      table.workspaceId,
      table.investigationId,
      table.id,
    ),
    index('investigation_timeline_workspace_investigation_idx').on(
      table.workspaceId,
      table.investigationId,
      table.sequence,
    ),
    check('investigation_timeline_sequence_positive', sql`${table.sequence} > 0`),
    check(
      'investigation_timeline_kind_check',
      sql`${table.kind} in ('created', 'metadata_changed', 'owner_changed', 'participant_added', 'participant_removed', 'status_changed', 'note_added', 'signal_attached', 'conclusion_recorded')`,
    ),
  ],
)

export const investigationSignalAttachments = pgTable(
  'investigation_signal_attachments',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    investigationId: text('investigation_id').notNull(),
    timelineEventId: text('timeline_event_id').notNull(),
    signalId: text('signal_id').notNull(),
    signalSnapshot: jsonb('signal_snapshot').notNull(),
    attachedBy: text('attached_by').notNull(),
    attachedAt: tstz('attached_at').notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      columns: [table.workspaceId, table.investigationId],
      foreignColumns: [investigations.workspaceId, investigations.id],
      name: 'investigation_signal_attachments_investigation_fk',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.workspaceId, table.investigationId, table.timelineEventId],
      foreignColumns: [
        investigationTimeline.workspaceId,
        investigationTimeline.investigationId,
        investigationTimeline.id,
      ],
      name: 'investigation_signal_attachments_timeline_fk',
    }).onDelete('cascade'),
    uniqueIndex('investigation_signal_attachments_workspace_investigation_id_uq').on(
      table.workspaceId,
      table.investigationId,
      table.id,
    ),
    index('investigation_signal_attachments_signal_idx').on(
      table.workspaceId,
      table.signalId,
      table.attachedAt,
    ),
  ],
)

export const investigationEvidenceSnapshots = pgTable(
  'investigation_evidence_snapshots',
  {
    workspaceId: text('workspace_id').notNull(),
    investigationId: text('investigation_id').notNull(),
    attachmentId: text('attachment_id').notNull(),
    evidenceId: text('evidence_id').notNull(),
    position: integer('position').notNull(),
    evidenceSnapshot: jsonb('evidence_snapshot').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.investigationId, table.attachmentId, table.evidenceId],
    }),
    uniqueIndex('investigation_evidence_snapshots_attachment_position_uq').on(
      table.workspaceId,
      table.investigationId,
      table.attachmentId,
      table.position,
    ),
    foreignKey({
      columns: [table.workspaceId, table.investigationId, table.attachmentId],
      foreignColumns: [
        investigationSignalAttachments.workspaceId,
        investigationSignalAttachments.investigationId,
        investigationSignalAttachments.id,
      ],
      name: 'investigation_evidence_snapshots_attachment_fk',
    }).onDelete('cascade'),
    check('investigation_evidence_snapshots_position_nonnegative', sql`${table.position} >= 0`),
  ],
)

export const investigationMutations = pgTable(
  'investigation_mutations',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    actorId: text('actor_id').notNull(),
    operation: text('operation').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    requestHash: text('request_hash').notNull(),
    result: jsonb('result').notNull(),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.actorId, table.operation, table.idempotencyKey] }),
    index('investigation_mutations_created_idx').on(table.workspaceId, table.createdAt),
    check(
      'investigation_mutations_key_nonempty',
      sql`length(btrim(${table.idempotencyKey})) > 0`,
    ),
    check(
      'investigation_mutations_request_hash_nonempty',
      sql`length(btrim(${table.requestHash})) > 0`,
    ),
  ],
)

export const INVESTIGATION_TENANT_TABLES = [
  investigations,
  investigationParticipants,
  investigationTimeline,
  investigationSignalAttachments,
  investigationEvidenceSnapshots,
  investigationMutations,
] as const
