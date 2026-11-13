import { randomUUID } from 'node:crypto'
import { and, eq, gt, inArray, isNull, lt } from 'drizzle-orm'
import { connections, externalWriteProposals } from './schema'
import type { AeraDatabase } from './store'

export type ExternalWriteProposalStatus =
  'prepared' | 'approved' | 'claimed' | 'rejected' | 'unknown' | 'succeeded' | 'failed'
export type PreparedExternalWrite = {
  id: string
  workspaceId: string
  actorId: string
  connectionId: string
  providerKey: string
  operation: 'create' | 'update' | 'delete' | 'send' | 'transition'
  targetId: string
  /** A complete, canonical exact payload digest, including its precondition/version. */
  exactPayloadHash: string
  expectedVersion: string | null
  /** Server-confirmed instant the immutable exact-change preview was presented. */
  presentedAt: string
  expiresAt: string
}
export type ExternalWriteProposal = PreparedExternalWrite & {
  status: ExternalWriteProposalStatus
  confirmedAt: string | null
  consumedAt: string | null
  outcomeAt: string | null
}
export type ExternalWriteClaim = {
  proposalId: string
  workspaceId: string
  actorId: string
  connectionId: string
  providerKey: string
  operation: PreparedExternalWrite['operation']
  targetId: string
  exactPayloadHash: string
  expectedVersion: string | null
  now: string
  canWriteWorkspace: boolean
  providerHasWritePermission: boolean
  /** Validated by authoritative Core at execution, never the client. */
  providerVersionMatches: boolean
  sessionActive: boolean
  workspaceActive: boolean
}

/**
 * Creation MUST happen only from a server-owned, provider-verified read-only preview.
 * Client/model-provided payloads cannot be passed through as a "prepared" proposal.
 * An external write adapter cannot run until an approved proposal has been claimed.
 */
export function newExternalWriteProposal(
  action: Omit<PreparedExternalWrite, 'id'>,
): PreparedExternalWrite {
  if (
    !/^[a-f0-9]{64}$/.test(action.exactPayloadHash) ||
    !action.targetId ||
    !action.connectionId ||
    !action.providerKey ||
    !Number.isFinite(Date.parse(action.presentedAt)) ||
    !Number.isFinite(Date.parse(action.expiresAt)) ||
    Date.parse(action.expiresAt) <= Date.parse(action.presentedAt) ||
    Date.parse(action.expiresAt) - Date.parse(action.presentedAt) > 10 * 60_000
  )
    throw new Error('Untrusted external write preview')
  return { ...action, id: randomUUID() }
}

const normalized = (value: string | null) => (value === null ? null : new Date(value).toISOString())
function fromRow(row: typeof externalWriteProposals.$inferSelect): ExternalWriteProposal {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    actorId: row.actorId,
    connectionId: row.connectionId,
    providerKey: row.providerKey,
    operation: row.operation as PreparedExternalWrite['operation'],
    targetId: row.targetId,
    exactPayloadHash: row.exactPayloadHash,
    expectedVersion: row.expectedVersion,
    presentedAt: normalized(row.presentedAt)!,
    expiresAt: normalized(row.expiresAt)!,
    confirmedAt: normalized(row.confirmedAt),
    consumedAt: normalized(row.consumedAt),
    outcomeAt: normalized(row.outcomeAt),
    status: row.status as ExternalWriteProposalStatus,
  }
}

/** Drizzle CAS operations are authoritative in Postgres across API instances. */
export class DrizzleExternalWriteApprovalStore {
  constructor(private readonly db: AeraDatabase) {}

  async prepare(proposal: PreparedExternalWrite): Promise<void> {
    // A client-provided connection/provider association must never cross tenant or provider.
    const [connection] = await this.db
      .select({
        id: connections.id,
        providerKey: connections.providerKey,
        config: connections.config,
        status: connections.status,
      })
      .from(connections)
      .where(
        and(
          eq(connections.id, proposal.connectionId),
          eq(connections.workspaceId, proposal.workspaceId),
        ),
      )
      .limit(1)
    const configuredProvider =
      connection?.providerKey === 'rest-api'
        ? (connection.config as { template?: unknown }).template
        : connection?.providerKey
    if (
      !connection ||
      connection.status === 'disconnected' ||
      configuredProvider !== proposal.providerKey
    )
      throw new Error('EXTERNAL_WRITE_CONNECTION_MISMATCH')
    // No upsert: the proposal id and immutable contents are never replaced.
    await this.db.insert(externalWriteProposals).values({
      ...proposal,
      status: 'prepared',
      confirmedAt: null,
      consumedAt: null,
      outcomeAt: null,
    })
  }

  async get(
    workspaceId: string,
    proposalId: string,
    actorId: string,
  ): Promise<ExternalWriteProposal | null> {
    const [row] = await this.db
      .select()
      .from(externalWriteProposals)
      .where(
        and(
          eq(externalWriteProposals.workspaceId, workspaceId),
          eq(externalWriteProposals.id, proposalId),
          eq(externalWriteProposals.actorId, actorId),
        ),
      )
      .limit(1)
    return row ? fromRow(row) : null
  }

  /** The SAME actor must explicitly confirm in a later authenticated interaction. */
  async confirm(input: {
    workspaceId: string
    proposalId: string
    actorId: string
    confirmedAt: string
    exactPayloadHash: string
    sessionActive: boolean
    workspaceActive: boolean
    canWriteWorkspace: boolean
  }): Promise<boolean> {
    if (
      !input.sessionActive ||
      !input.workspaceActive ||
      !input.canWriteWorkspace ||
      !Number.isFinite(Date.parse(input.confirmedAt))
    )
      return false
    const rows = await this.db
      .update(externalWriteProposals)
      .set({ status: 'approved', confirmedAt: input.confirmedAt })
      .where(
        and(
          eq(externalWriteProposals.id, input.proposalId),
          eq(externalWriteProposals.workspaceId, input.workspaceId),
          eq(externalWriteProposals.actorId, input.actorId),
          eq(externalWriteProposals.exactPayloadHash, input.exactPayloadHash),
          eq(externalWriteProposals.status, 'prepared'),
          isNull(externalWriteProposals.confirmedAt),
          lt(externalWriteProposals.presentedAt, input.confirmedAt),
          gt(externalWriteProposals.expiresAt, input.confirmedAt),
        ),
      )
      .returning({ id: externalWriteProposals.id })
    return rows.length === 1
  }

  /**
   * Atomic one-time claim BEFORE external network I/O. A separate executor must
   * independently establish fresh RBAC, connection/scope, frozen state and provider
   * version and pass booleans from trusted server-side authority, not the client.
   * An unknown provider outcome is never auto-retryable.
   */
  async claim(input: ExternalWriteClaim): Promise<boolean> {
    if (
      !input.canWriteWorkspace ||
      !input.providerHasWritePermission ||
      !input.providerVersionMatches ||
      !input.sessionActive ||
      !input.workspaceActive ||
      !Number.isFinite(Date.parse(input.now))
    )
      return false
    // A connection may have been reconfigured or suspended AFTER preview.
    // Never let an old approval for provider A authorize a request via provider B.
    // The executor must additionally re-verify the live account, scope and version.
    const [connection] = await this.db
      .select({
        id: connections.id,
        providerKey: connections.providerKey,
        config: connections.config,
      })
      .from(connections)
      .where(
        and(
          eq(connections.id, input.connectionId),
          eq(connections.workspaceId, input.workspaceId),
          eq(connections.status, 'healthy'),
        ),
      )
      .limit(1)
    const configuredProvider =
      connection?.providerKey === 'rest-api'
        ? (connection.config as { template?: unknown }).template
        : connection?.providerKey
    if (!connection || configuredProvider !== input.providerKey) return false
    const rows = await this.db
      .update(externalWriteProposals)
      .set({ status: 'claimed', consumedAt: input.now })
      .where(
        and(
          eq(externalWriteProposals.id, input.proposalId),
          eq(externalWriteProposals.workspaceId, input.workspaceId),
          eq(externalWriteProposals.actorId, input.actorId),
          eq(externalWriteProposals.connectionId, input.connectionId),
          eq(externalWriteProposals.providerKey, input.providerKey),
          eq(externalWriteProposals.operation, input.operation),
          eq(externalWriteProposals.targetId, input.targetId),
          eq(externalWriteProposals.exactPayloadHash, input.exactPayloadHash),
          input.expectedVersion === null
            ? isNull(externalWriteProposals.expectedVersion)
            : eq(externalWriteProposals.expectedVersion, input.expectedVersion),
          eq(externalWriteProposals.status, 'approved'),
          isNull(externalWriteProposals.consumedAt),
          lt(externalWriteProposals.confirmedAt, input.now),
          gt(externalWriteProposals.expiresAt, input.now),
        ),
      )
      .returning({ id: externalWriteProposals.id })
    return rows.length === 1
  }

  /** Rejection or revocation cannot undo an already claimed external side effect. */
  async reject(input: {
    workspaceId: string
    proposalId: string
    actorId: string
  }): Promise<boolean> {
    const rows = await this.db
      .update(externalWriteProposals)
      .set({ status: 'rejected' })
      .where(
        and(
          eq(externalWriteProposals.id, input.proposalId),
          eq(externalWriteProposals.workspaceId, input.workspaceId),
          eq(externalWriteProposals.actorId, input.actorId),
          isNull(externalWriteProposals.consumedAt),
          // Only an unconsumed pending/approved proposal is revocable.
          inArray(externalWriteProposals.status, ['prepared', 'approved']),
        ),
      )
      .returning({ id: externalWriteProposals.id })
    return rows.length === 1
  }

  /** Record provider outcome once. "unknown" must be reconciled, never blindly retried. */
  async settle(input: {
    workspaceId: string
    proposalId: string
    status: 'unknown' | 'succeeded' | 'failed'
    at: string
  }): Promise<boolean> {
    if (!Number.isFinite(Date.parse(input.at))) return false
    const rows = await this.db
      .update(externalWriteProposals)
      .set({ status: input.status, outcomeAt: input.at })
      .where(
        and(
          eq(externalWriteProposals.id, input.proposalId),
          eq(externalWriteProposals.workspaceId, input.workspaceId),
          eq(externalWriteProposals.status, 'claimed'),
        ),
      )
      .returning({ id: externalWriteProposals.id })
    return rows.length === 1
  }
}
