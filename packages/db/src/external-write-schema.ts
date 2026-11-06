import { index, pgTable, text, timestamp } from 'drizzle-orm/pg-core'
import { connections, workspaces } from './schema'

const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' })

export type ExternalWriteProposalState =
  | 'draft'
  | 'pending'
  | 'approved'
  | 'claimed'
  | 'succeeded'
  | 'failed'
  | 'unknown'
  | 'rejected'

/**
 * Authoritative Core-only approvals. All provider request and preview details are AES-GCM
 * encrypted with a server-held key. Nothing here grants OAuth scopes or executes writes.
 */
export const externalWriteProposals = pgTable(
  'external_write_proposals',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
    connectionId: text('connection_id').notNull().references(() => connections.id, { onDelete: 'cascade' }),
    actorId: text('actor_id').notNull(),
    providerKey: text('provider_key').notNull(),
    operation: text('operation').$type<'create' | 'update' | 'delete' | 'send' | 'transition'>().notNull(),
    targetId: text('target_id').notNull(),
    providerVersion: text('provider_version').notNull(),
    exactPayloadHash: text('exact_payload_hash').notNull(),
    previewIv: text('preview_iv').notNull(),
    previewTag: text('preview_tag').notNull(),
    previewCiphertext: text('preview_ciphertext').notNull(),
    requestIv: text('request_iv').notNull(),
    requestTag: text('request_tag').notNull(),
    requestCiphertext: text('request_ciphertext').notNull(),
    state: text('state').$type<ExternalWriteProposalState>().notNull().default('draft'),
    createdAt: timestamptz('created_at').notNull(),
    presentedAt: timestamptz('presented_at'),
    confirmedAt: timestamptz('confirmed_at'),
    expiresAt: timestamptz('expires_at').notNull(),
    claimedAt: timestamptz('claimed_at'),
    finishedAt: timestamptz('finished_at'),
    providerReference: text('provider_reference'),
    outcomeCode: text('outcome_code'),
  },
  (t) => [
    index('external_write_proposals_workspace_actor_idx').on(t.workspaceId, t.actorId, t.createdAt),
    index('external_write_proposals_expiry_idx').on(t.state, t.expiresAt),
  ],
)

/** Strictly append-only audit events, deliberately never store request/preview/PII. */
export const externalWriteEvents = pgTable(
  'external_write_events',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
    proposalId: text('proposal_id').notNull().references(() => externalWriteProposals.id, { onDelete: 'cascade' }),
    actorId: text('actor_id').notNull(),
    event: text('event').$type<'prepared' | 'presented' | 'confirmed' | 'claimed' | 'succeeded' | 'failed' | 'unknown' | 'rejected'>().notNull(),
    occurredAt: timestamptz('occurred_at').notNull(),
  },
  (t) => [index('external_write_events_workspace_idx').on(t.workspaceId, t.proposalId, t.occurredAt)],
)
