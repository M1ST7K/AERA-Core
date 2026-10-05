import { randomUUID } from 'node:crypto'
import type { RawIngestionEnvelope } from '@aera/connector-sdk'
import {
  dataQualityIssueKey,
  assertBusinessSourceSlotAvailable,
  initialOnboardingProgress,
  reduceOnboarding,
  nextBusinessConnectionPosition,
  type AuditEntry,
  type CanonicalRecord,
  type Connection,
  type CrossConnectionLinkRule,
  type DashboardLayout,
  type DataQualityIssue,
  type MappingProfile,
  type OnboardingProgress,
  type SourceAuthorityPolicy,
  type SyncJob,
  type TrialClaimInput,
  type TrialClaimResult,
  type TrialGrant,
  type Workspace,
  type WorkspaceInvite,
  type WorkspaceInviteAcceptResult,
  type WorkspaceInviteClaimResult,
  type WorkspaceMembership,
  type WorkspaceMembershipInput,
  type WorkspaceMembershipUpdate,
} from '@aera/domain'
import {
  ActiveSyncJobExistsError,
  assertBundleExtras,
  assertConnectionUpdateAllowed,
  claimedSyncJob,
  ConnectionUpdateError,
  PENDING_SYNC_STATES,
  WorkspaceNotFoundError,
  type DataQualityInput,
  type StoredConnectorCredential,
  type TenantStore,
  type WorkspaceRepository,
} from '@aera/ingestion'
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lt,
  lte,
  max,
  ne,
  or,
  sql,
} from 'drizzle-orm'
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core'
import * as s from './schema'

export type AeraDatabase = PgDatabase<PgQueryResultHKT, typeof s>

/** Postgres returns `YYYY-MM-DD HH:MM:SS+00`; the domain compares ISO-8601 strings. */
const iso = (value: string): string => new Date(value).toISOString()
const isoOrNull = (value: string | null): string | null => (value === null ? null : iso(value))
const optional = <K extends string, V>(
  key: K,
  value: V | null | undefined,
): Partial<Record<K, V>> =>
  value === null || value === undefined ? {} : ({ [key]: value } as Record<K, V>)

function rejectCrossWorkspace(expected: string, actual: string) {
  if (expected !== actual) throw new Error('Cross-workspace write rejected')
}

type RecordRow = typeof s.canonicalRecords.$inferSelect
type ConnectionRow = typeof s.connections.$inferSelect
type IssueRow = typeof s.dataQualityIssues.$inferSelect

function workspaceInvite(row: typeof s.workspaceInvites.$inferSelect): WorkspaceInvite {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    email: row.email,
    role: row.role as WorkspaceInvite['role'],
    tokenHash: row.tokenHash,
    expiresAt: iso(row.expiresAt),
    acceptedAt: isoOrNull(row.acceptedAt),
    revokedAt: isoOrNull(row.revokedAt),
    createdBy: row.createdBy,
    createdAt: iso(row.createdAt),
  }
}

function toConnection(row: ConnectionRow): Connection {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    kind: row.kind,
    position: row.position,
    providerKey: row.providerKey,
    providerVersion: row.providerVersion,
    displayName: row.displayName,
    accountDescriptor: row.accountDescriptor,
    category: row.category as Connection['category'],
    capabilities: row.capabilities as Connection['capabilities'],
    ...(Object.keys(row.config as object).length > 0
      ? { config: row.config as Record<string, unknown> }
      : {}),
    health: {
      status: row.status,
      errorCount: row.errorCount,
      ...optional('lastApiSuccessAt', isoOrNull(row.lastApiSuccessAt)),
      ...optional('lastWebhookAt', isoOrNull(row.lastWebhookAt)),
      ...optional('lastIncrementalSyncAt', isoOrNull(row.lastIncrementalSyncAt)),
      ...optional('lastReconciliationAt', isoOrNull(row.lastReconciliationAt)),
      ...optional('tokenExpiresAt', isoOrNull(row.tokenExpiresAt)),
      ...optional('lastErrorCode', row.lastErrorCode),
    },
    createdAt: iso(row.createdAt),
  }
}

function connectionRow(c: Connection): typeof s.connections.$inferInsert {
  return {
    id: c.id,
    workspaceId: c.workspaceId,
    kind: c.kind,
    position: c.position,
    providerKey: c.providerKey,
    providerVersion: c.providerVersion,
    displayName: c.displayName,
    accountDescriptor: c.accountDescriptor,
    category: c.category,
    capabilities: c.capabilities,
    config: c.config ?? {},
    status: c.health.status,
    lastApiSuccessAt: c.health.lastApiSuccessAt ?? null,
    lastWebhookAt: c.health.lastWebhookAt ?? null,
    lastIncrementalSyncAt: c.health.lastIncrementalSyncAt ?? null,
    lastReconciliationAt: c.health.lastReconciliationAt ?? null,
    tokenExpiresAt: c.health.tokenExpiresAt ?? null,
    errorCount: c.health.errorCount,
    lastErrorCode: c.health.lastErrorCode ?? null,
    createdAt: c.createdAt,
  }
}

type StoredAttributes = Omit<
  CanonicalRecord['attributes'],
  'expectedValue' | 'amount' | 'direction' | 'confirmed'
>

function recordRow(r: CanonicalRecord): typeof s.canonicalRecords.$inferInsert {
  const { expectedValue, amount, direction, confirmed, ...rest } = r.attributes
  return {
    id: r.id,
    workspaceId: r.workspaceId,
    connectionId: r.connectionId,
    canonicalType: r.canonicalType,
    providerEntityType: r.source.providerEntityType,
    providerEntityId: r.source.providerEntityId,
    state: r.state ?? null,
    nativeStatus: r.nativeStatus ?? null,
    mappingVersion: r.mappingVersion,
    expectedValueMinor: expectedValue?.amountMinor ?? null,
    expectedValueCurrency: expectedValue?.currency ?? null,
    amountMinor: amount?.amountMinor ?? null,
    amountCurrency: amount?.currency ?? null,
    paymentDirection: direction ?? null,
    paymentConfirmed: confirmed ?? null,
    attributes: rest satisfies StoredAttributes,
    relations: r.relations,
    crossReferences: r.crossReferences,
    presentFields: r.presentFields,
    occurredAt: r.occurredAt,
    updatedAt: r.updatedAt,
    deleted: r.deleted,
    provider: r.provenance.provider,
    connectorVersion: r.provenance.connectorVersion,
  }
}

function toRecord(row: RecordRow, identifiers: CanonicalRecord['identifiers']): CanonicalRecord {
  const attributes: CanonicalRecord['attributes'] = { ...(row.attributes as StoredAttributes) }
  if (row.expectedValueMinor !== null && row.expectedValueCurrency !== null) {
    attributes.expectedValue = {
      amountMinor: row.expectedValueMinor,
      currency: row.expectedValueCurrency,
    }
  }
  if (row.amountMinor !== null && row.amountCurrency !== null) {
    attributes.amount = { amountMinor: row.amountMinor, currency: row.amountCurrency }
  }
  if (row.paymentDirection !== null)
    attributes.direction = row.paymentDirection as NonNullable<
      CanonicalRecord['attributes']['direction']
    >
  if (row.paymentConfirmed !== null) attributes.confirmed = row.paymentConfirmed
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    connectionId: row.connectionId,
    canonicalType: row.canonicalType as CanonicalRecord['canonicalType'],
    source: { providerEntityType: row.providerEntityType, providerEntityId: row.providerEntityId },
    ...optional('state', row.state as CanonicalRecord['state'] | null),
    ...optional('nativeStatus', row.nativeStatus),
    mappingVersion: row.mappingVersion,
    attributes,
    relations: row.relations as CanonicalRecord['relations'],
    identifiers,
    crossReferences: row.crossReferences as CanonicalRecord['crossReferences'],
    presentFields: row.presentFields as string[],
    occurredAt: iso(row.occurredAt),
    updatedAt: iso(row.updatedAt),
    deleted: row.deleted,
    provenance: { provider: row.provider, connectorVersion: row.connectorVersion },
  }
}

function toIssue(row: IssueRow): DataQualityIssue {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    section: row.section as DataQualityIssue['section'],
    code: row.code as DataQualityIssue['code'],
    severity: row.severity,
    ...optional('connectionId', row.connectionId),
    affectedMetrics: row.affectedMetrics as string[],
    messageKey: row.messageKey,
    messageParams: row.messageParams as DataQualityIssue['messageParams'],
    recommendedActionKey: row.recommendedActionKey,
    firstSeenAt: iso(row.firstSeenAt),
    lastSeenAt: iso(row.lastSeenAt),
    occurrences: row.occurrences,
  }
}

function toRaw(row: typeof s.rawIngestionEnvelopes.$inferSelect): RawIngestionEnvelope {
  return {
    ...row,
    eventType: row.eventType as RawIngestionEnvelope['eventType'],
    occurredAt: iso(row.occurredAt),
    receivedAt: iso(row.receivedAt),
    createdAt: iso(row.createdAt),
    processedAt: isoOrNull(row.processedAt),
  }
}

function toSyncJob(row: typeof s.syncJobs.$inferSelect): SyncJob {
  return {
    ...row,
    kind: row.kind as SyncJob['kind'],
    warnings: row.warnings as string[],
    nextRetryAt: isoOrNull(row.nextRetryAt),
    startedAt: iso(row.startedAt),
    finishedAt: isoOrNull(row.finishedAt),
    leaseExpiresAt: isoOrNull(row.leaseExpiresAt),
  }
}

const UNIQUE_VIOLATION = '23505'

/** Drivers surface the SQLSTATE directly or on the wrapped cause. */
function pgErrorCode(error: unknown): string | undefined {
  for (let e: unknown = error; e && typeof e === 'object'; e = (e as { cause?: unknown }).cause) {
    const code = (e as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return undefined
}

/**
 * PostgreSQL tenant store (blueprint §57). Every statement is scoped by workspace_id taken from
 * the bound repository, never from the payload being written.
 */
export class DrizzleTenantStore implements TenantStore {
  constructor(private readonly db: AeraDatabase) {}

  async createWorkspace(workspace: Workspace): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.insert(s.workspaces).values(workspaceRow(workspace))
      await tx
        .insert(s.onboardingProgress)
        .values(initialOnboardingProgress(workspace.id, new Date().toISOString()))
    })
  }

  async createOwnedWorkspace(workspace: Workspace, ownerUserId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.insert(s.workspaces).values(workspaceRow(workspace))
      await tx
        .insert(s.onboardingProgress)
        .values(initialOnboardingProgress(workspace.id, new Date().toISOString()))
      await tx.insert(s.workspaceMemberships).values({
        id: `mem_${randomUUID()}`,
        workspaceId: workspace.id,
        userId: ownerUserId,
        role: 'owner',
        status: 'active',
        invitedAt: null,
        joinedAt: new Date().toISOString(),
      })
    })
  }

  async addMembership(membership: WorkspaceMembershipInput): Promise<void> {
    const createdAt = membership.createdAt ?? new Date().toISOString()
    const status = membership.status ?? 'active'
    const values: typeof s.workspaceMemberships.$inferInsert = {
      id: membership.id ?? `mem_${randomUUID()}`,
      workspaceId: membership.workspaceId,
      userId: membership.userId,
      role: membership.role,
      status,
      invitedAt: membership.invitedAt ?? (status === 'invited' ? createdAt : null),
      joinedAt: membership.joinedAt ?? (status === 'active' ? createdAt : null),
      createdAt,
    }
    const lifecycleSpecified = membership.status !== undefined
    const joinedAt = !lifecycleSpecified
      ? s.workspaceMemberships.joinedAt
      : status === 'active'
        ? sql`coalesce(${s.workspaceMemberships.joinedAt}, excluded.joined_at)`
        : s.workspaceMemberships.joinedAt
    const invitedAt = !lifecycleSpecified
      ? s.workspaceMemberships.invitedAt
      : status === 'invited'
        ? sql`coalesce(${s.workspaceMemberships.invitedAt}, excluded.invited_at)`
        : s.workspaceMemberships.invitedAt
    await this.db
      .insert(s.workspaceMemberships)
      .values(values)
      .onConflictDoUpdate({
        target: [s.workspaceMemberships.workspaceId, s.workspaceMemberships.userId],
        set: {
          role: values.role,
          status: lifecycleSpecified ? values.status : s.workspaceMemberships.status,
          invitedAt,
          joinedAt,
        },
      })
  }

  async listMemberships(userId: string): Promise<WorkspaceMembership[]> {
    const rows = await this.db
      .select()
      .from(s.workspaceMemberships)
      .where(eq(s.workspaceMemberships.userId, userId))
    return rows.map((r) => ({
      id: r.id,
      workspaceId: r.workspaceId,
      userId: r.userId,
      role: r.role,
      status: r.status,
      invitedAt: r.invitedAt,
      joinedAt: r.joinedAt,
      createdAt: r.createdAt,
    }))
  }

  async listWorkspaceMemberships(workspaceId: string): Promise<WorkspaceMembership[]> {
    const rows = await this.db
      .select()
      .from(s.workspaceMemberships)
      .where(eq(s.workspaceMemberships.workspaceId, workspaceId))
    return rows.map((r) => ({
      id: r.id,
      workspaceId: r.workspaceId,
      userId: r.userId,
      role: r.role,
      status: r.status,
      invitedAt: r.invitedAt,
      joinedAt: r.joinedAt,
      createdAt: r.createdAt,
    }))
  }

  async updateWorkspaceMembership(
    workspaceId: string,
    userId: string,
    patch: WorkspaceMembershipUpdate,
  ): Promise<WorkspaceMembership | undefined> {
    const values: Partial<typeof s.workspaceMemberships.$inferInsert> = {
      ...(patch.role !== undefined ? { role: patch.role } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
    }
    if (patch.status === 'active')
      values.joinedAt = sql`coalesce(${s.workspaceMemberships.joinedAt}, now())`
    const [row] = await this.db
      .update(s.workspaceMemberships)
      .set(values)
      .where(
        and(
          eq(s.workspaceMemberships.workspaceId, workspaceId),
          eq(s.workspaceMemberships.userId, userId),
          ne(s.workspaceMemberships.role, 'owner'),
        ),
      )
      .returning()
    return row
      ? {
          id: row.id,
          workspaceId: row.workspaceId,
          userId: row.userId,
          role: row.role,
          status: row.status,
          invitedAt: row.invitedAt,
          joinedAt: row.joinedAt,
          createdAt: row.createdAt,
        }
      : undefined
  }

  async removeWorkspaceMembership(workspaceId: string, userId: string): Promise<boolean> {
    const rows = await this.db
      .delete(s.workspaceMemberships)
      .where(
        and(
          eq(s.workspaceMemberships.workspaceId, workspaceId),
          eq(s.workspaceMemberships.userId, userId),
          ne(s.workspaceMemberships.role, 'owner'),
        ),
      )
      .returning({ id: s.workspaceMemberships.id })
    return rows.length === 1
  }

  async claimWorkspaceInvite(invite, maxMembers: number): Promise<WorkspaceInviteClaimResult> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`team:${invite.workspaceId}`}))`)

      const [workspace] = await tx
        .select({ status: s.workspaces.status })
        .from(s.workspaces)
        .where(eq(s.workspaces.id, invite.workspaceId))
        .limit(1)
      if (!workspace || workspace.status !== 'active') return { outcome: 'WORKSPACE_INACTIVE' }

      const [existing] = await tx
        .select()
        .from(s.workspaceInvites)
        .where(
          and(
            eq(s.workspaceInvites.workspaceId, invite.workspaceId),
            eq(s.workspaceInvites.email, invite.email),
            isNull(s.workspaceInvites.acceptedAt),
            isNull(s.workspaceInvites.revokedAt),
          ),
        )
        .limit(1)

      if (existing) {
        const [updated] = await tx
          .update(s.workspaceInvites)
          .set({
            role: invite.role,
            tokenHash: invite.tokenHash,
            expiresAt: invite.expiresAt,
            createdBy: invite.createdBy,
            createdAt: invite.createdAt,
          })
          .where(eq(s.workspaceInvites.id, existing.id))
          .returning()
        if (!updated) throw new Error('Workspace invite replacement failed')
        return { outcome: 'REPLACED', invite: workspaceInvite(updated) }
      }

      const [[members], [pending]] = await Promise.all([
        tx
          .select({ value: count() })
          .from(s.workspaceMemberships)
          .where(
            and(
              eq(s.workspaceMemberships.workspaceId, invite.workspaceId),
              inArray(s.workspaceMemberships.status, ['active', 'suspended']),
            ),
          ),
        tx
          .select({ value: count() })
          .from(s.workspaceInvites)
          .where(
            and(
              eq(s.workspaceInvites.workspaceId, invite.workspaceId),
              isNull(s.workspaceInvites.acceptedAt),
              isNull(s.workspaceInvites.revokedAt),
              gt(s.workspaceInvites.expiresAt, invite.createdAt),
            ),
          ),
      ])
      if ((members?.value ?? 0) + (pending?.value ?? 0) >= maxMembers)
        return { outcome: 'LIMIT_EXCEEDED' }

      const [created] = await tx.insert(s.workspaceInvites).values(invite).returning()
      if (!created) throw new Error('Workspace invite was not persisted')
      return { outcome: 'CREATED', invite: workspaceInvite(created) }
    })
  }

  async listWorkspaceInvites(workspaceId: string): Promise<WorkspaceInvite[]> {
    return (
      await this.db
        .select()
        .from(s.workspaceInvites)
        .where(eq(s.workspaceInvites.workspaceId, workspaceId))
        .orderBy(desc(s.workspaceInvites.createdAt))
    ).map(workspaceInvite)
  }

  async getWorkspaceInviteByTokenHash(tokenHash: string): Promise<WorkspaceInvite | undefined> {
    const [row] = await this.db
      .select()
      .from(s.workspaceInvites)
      .where(eq(s.workspaceInvites.tokenHash, tokenHash))
      .limit(1)
    return row ? workspaceInvite(row) : undefined
  }

  async acceptWorkspaceInvite(input): Promise<WorkspaceInviteAcceptResult> {
    return this.db.transaction(async (tx) => {
      const [found] = await tx
        .select()
        .from(s.workspaceInvites)
        .where(eq(s.workspaceInvites.tokenHash, input.tokenHash))
        .limit(1)
      if (!found) return { outcome: 'NOT_FOUND' }

      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`team:${found.workspaceId}`}))`)

      const [workspace] = await tx
        .select({ status: s.workspaces.status })
        .from(s.workspaces)
        .where(eq(s.workspaces.id, found.workspaceId))
        .limit(1)
      if (!workspace || workspace.status !== 'active') return { outcome: 'WORKSPACE_INACTIVE' }

      const [row] = await tx
        .select()
        .from(s.workspaceInvites)
        .where(eq(s.workspaceInvites.id, found.id))
        .limit(1)
      if (!row) return { outcome: 'NOT_FOUND' }
      if (row.revokedAt !== null) return { outcome: 'REVOKED' }
      if (row.acceptedAt !== null) return { outcome: 'ALREADY_ACCEPTED' }
      if (iso(row.expiresAt) <= input.at) return { outcome: 'EXPIRED' }
      if (row.email !== input.email) return { outcome: 'EMAIL_MISMATCH' }

      const [existingMembership] = await tx
        .select()
        .from(s.workspaceMemberships)
        .where(
          and(
            eq(s.workspaceMemberships.workspaceId, row.workspaceId),
            eq(s.workspaceMemberships.userId, input.userId),
          ),
        )
        .limit(1)
      if (
        existingMembership &&
        (existingMembership.status === 'active' || existingMembership.status === 'suspended')
      )
        return { outcome: 'ALREADY_MEMBER' }

      const [[occupied]] = await Promise.all([
        tx
          .select({ value: count() })
          .from(s.workspaceMemberships)
          .where(
            and(
              eq(s.workspaceMemberships.workspaceId, row.workspaceId),
              inArray(s.workspaceMemberships.status, ['active', 'suspended']),
            ),
          ),
      ])
      if ((occupied?.value ?? 0) >= input.maxMembers) return { outcome: 'LIMIT_EXCEEDED' }

      const [accepted] = await tx
        .update(s.workspaceInvites)
        .set({ acceptedAt: input.at })
        .where(
          and(
            eq(s.workspaceInvites.id, row.id),
            isNull(s.workspaceInvites.acceptedAt),
            isNull(s.workspaceInvites.revokedAt),
          ),
        )
        .returning()
      if (!accepted) return { outcome: 'ALREADY_ACCEPTED' }

      const membershipValues: typeof s.workspaceMemberships.$inferInsert = {
        id: existingMembership?.id ?? `mem_${randomUUID()}`,
        workspaceId: row.workspaceId,
        userId: input.userId,
        role: row.role,
        status: 'active',
        invitedAt: existingMembership?.invitedAt ?? row.createdAt,
        joinedAt: existingMembership?.joinedAt ?? input.at,
        createdAt: existingMembership?.createdAt ?? row.createdAt,
      }

      const [membershipRow] = await tx
        .insert(s.workspaceMemberships)
        .values(membershipValues)
        .onConflictDoUpdate({
          target: [s.workspaceMemberships.workspaceId, s.workspaceMemberships.userId],
          set: {
            role: row.role,
            status: 'active',
            invitedAt: membershipValues.invitedAt,
            joinedAt: membershipValues.joinedAt,
          },
        })
        .returning()
      if (!membershipRow) throw new Error('Workspace membership was not persisted')

      return {
        outcome: 'ACCEPTED',
        invite: workspaceInvite(accepted),
        membership: {
          id: membershipRow.id,
          workspaceId: membershipRow.workspaceId,
          userId: membershipRow.userId,
          role: membershipRow.role,
          status: membershipRow.status,
          invitedAt: membershipRow.invitedAt,
          joinedAt: membershipRow.joinedAt,
          createdAt: membershipRow.createdAt,
        },
      }
    })
  }

  async revokeWorkspaceInvite(workspaceId: string, inviteId: string, at: string): Promise<boolean> {
    const rows = await this.db
      .update(s.workspaceInvites)
      .set({ revokedAt: at })
      .where(
        and(
          eq(s.workspaceInvites.id, inviteId),
          eq(s.workspaceInvites.workspaceId, workspaceId),
          isNull(s.workspaceInvites.acceptedAt),
          isNull(s.workspaceInvites.revokedAt),
        ),
      )
      .returning({ id: s.workspaceInvites.id })
    return rows.length === 1
  }

  async claimTrialGrant(input: TrialClaimInput): Promise<TrialClaimResult> {
    return this.db.transaction(async (tx) => {
      const [created] = await tx
        .insert(s.trialGrants)
        .values({ ...input, endedAt: null })
        .onConflictDoNothing()
        .returning()
      if (created) return { outcome: 'CREATED', grant: trialGrant(created) }

      const [byWorkspace] = await tx
        .select()
        .from(s.trialGrants)
        .where(eq(s.trialGrants.workspaceId, input.workspaceId))
        .limit(1)
      if (byWorkspace) return { outcome: 'EXISTING_WORKSPACE', grant: trialGrant(byWorkspace) }

      const [byUser] = await tx
        .select()
        .from(s.trialGrants)
        .where(eq(s.trialGrants.userId, input.userId))
        .limit(1)
      if (byUser) return { outcome: 'USER_ALREADY_USED', grant: trialGrant(byUser) }
      throw new Error('Trial grant conflict could not be resolved')
    })
  }

  async getTrialGrantForWorkspace(workspaceId: string): Promise<TrialGrant | undefined> {
    const [row] = await this.db
      .select()
      .from(s.trialGrants)
      .where(eq(s.trialGrants.workspaceId, workspaceId))
      .limit(1)
    return row ? trialGrant(row) : undefined
  }

  async getTrialGrantForUser(userId: string): Promise<TrialGrant | undefined> {
    const [row] = await this.db
      .select()
      .from(s.trialGrants)
      .where(eq(s.trialGrants.userId, userId))
      .limit(1)
    return row ? trialGrant(row) : undefined
  }

  async markTrialEnded(workspaceId: string, endedAt: string): Promise<boolean> {
    const rows = await this.db
      .update(s.trialGrants)
      .set({ endedAt })
      .where(and(eq(s.trialGrants.workspaceId, workspaceId), isNull(s.trialGrants.endedAt)))
      .returning({ id: s.trialGrants.id })
    return rows.length > 0
  }

  async extendTrial(workspaceId: string, endsAt: string): Promise<TrialGrant | undefined> {
    const [row] = await this.db
      .update(s.trialGrants)
      .set({ endsAt, endedAt: null })
      .where(
        and(
          eq(s.trialGrants.workspaceId, workspaceId),
          lt(s.trialGrants.startedAt, endsAt),
          lt(s.trialGrants.endsAt, endsAt),
        ),
      )
      .returning()
    if (row) return trialGrant(row)

    const [existing] = await this.db
      .select()
      .from(s.trialGrants)
      .where(and(eq(s.trialGrants.workspaceId, workspaceId), eq(s.trialGrants.endsAt, endsAt)))
      .limit(1)
    return existing && existing.startedAt < endsAt ? trialGrant(existing) : undefined
  }

  async setWorkspaceStatus(
    workspaceId: string,
    status: 'active' | 'suspended' | 'deleted',
  ): Promise<Workspace | undefined> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`team:${workspaceId}`}))`)
      const [row] = await tx
        .update(s.workspaces)
        .set({ status })
        .where(
          status === 'deleted'
            ? eq(s.workspaces.id, workspaceId)
            : and(eq(s.workspaces.id, workspaceId), ne(s.workspaces.status, 'deleted')),
        )
        .returning()
      return row ? toWorkspace(row) : undefined
    })
  }

  async listWorkspaceIds(): Promise<string[]> {
    const rows = await this.db.select({ id: s.workspaces.id }).from(s.workspaces)
    return rows.map((r) => r.id).sort()
  }

  async forWorkspace(workspaceId: string): Promise<WorkspaceRepository> {
    const db = this.db
    const [ws] = await db
      .select({ id: s.workspaces.id })
      .from(s.workspaces)
      .where(eq(s.workspaces.id, workspaceId))
    if (!ws) throw new WorkspaceNotFoundError(workspaceId)
    const W = <T extends { workspaceId: unknown }>(table: T) =>
      eq(table.workspaceId as never, workspaceId)

    const activeSyncJob = async (job: Pick<SyncJob, 'connectionId' | 'kind'>) => {
      const [row] = await db
        .select()
        .from(s.syncJobs)
        .where(
          and(
            W(s.syncJobs),
            eq(s.syncJobs.connectionId, job.connectionId),
            eq(s.syncJobs.kind, job.kind),
            inArray(s.syncJobs.state, [...PENDING_SYNC_STATES]),
          ),
        )
        .limit(1)
      return row
    }

    const identifiersFor = async (recordIds?: string[]) => {
      const where = recordIds
        ? and(W(s.recordIdentifiers), inArray(s.recordIdentifiers.recordId, recordIds))
        : W(s.recordIdentifiers)
      const rows = await db.select().from(s.recordIdentifiers).where(where)
      const map = new Map<string, CanonicalRecord['identifiers']>()
      for (const row of rows) {
        const list = map.get(row.recordId) ?? []
        list.push({
          method: row.method as CanonicalRecord['identifiers'][number]['method'],
          value: row.value,
        })
        map.set(row.recordId, list)
      }
      return map
    }

    const repo: WorkspaceRepository = {
      workspaceId,

      async getWorkspace() {
        const [row] = await db.select().from(s.workspaces).where(eq(s.workspaces.id, workspaceId))
        if (!row) throw new WorkspaceNotFoundError(workspaceId)
        return toWorkspace(row)
      },
      async getOnboarding(): Promise<OnboardingProgress> {
        const [row] = await db
          .select()
          .from(s.onboardingProgress)
          .where(eq(s.onboardingProgress.workspaceId, workspaceId))
          .limit(1)
        if (!row) {
          const initial = initialOnboardingProgress(workspaceId, new Date().toISOString())
          await db.insert(s.onboardingProgress).values(initial).onConflictDoNothing()
          return initial
        }
        return {
          workspaceId: row.workspaceId,
          currentStep: row.currentStep,
          selectedProvider: row.selectedProvider,
          connectionCompleted: row.connectionCompleted,
          mappingCompleted: row.mappingCompleted,
          statusesCompleted: row.statusesCompleted,
          initialSyncCompleted: row.initialSyncCompleted,
          completedAt: isoOrNull(row.completedAt),
          updatedAt: iso(row.updatedAt),
        }
      },
      async advanceOnboarding(event, at) {
        return db.transaction(async (tx) => {
          const [row] = await tx
            .select()
            .from(s.onboardingProgress)
            .where(eq(s.onboardingProgress.workspaceId, workspaceId))
            .for('update')
            .limit(1)
          const current: OnboardingProgress = row
            ? {
                workspaceId: row.workspaceId,
                currentStep: row.currentStep,
                selectedProvider: row.selectedProvider,
                connectionCompleted: row.connectionCompleted,
                mappingCompleted: row.mappingCompleted,
                statusesCompleted: row.statusesCompleted,
                initialSyncCompleted: row.initialSyncCompleted,
                completedAt: isoOrNull(row.completedAt),
                updatedAt: iso(row.updatedAt),
              }
            : initialOnboardingProgress(workspaceId, at)
          const next = reduceOnboarding(current, event, at)
          await tx
            .insert(s.onboardingProgress)
            .values(next)
            .onConflictDoUpdate({
              target: s.onboardingProgress.workspaceId,
              set: {
                currentStep: next.currentStep,
                selectedProvider: next.selectedProvider,
                connectionCompleted: next.connectionCompleted,
                mappingCompleted: next.mappingCompleted,
                statusesCompleted: next.statusesCompleted,
                initialSyncCompleted: next.initialSyncCompleted,
                completedAt: next.completedAt,
                updatedAt: next.updatedAt,
              },
            })
          return next
        })
      },
      async updateWorkspace(patch) {
        const set: Partial<typeof s.workspaces.$inferInsert> = {}
        if (patch.name !== undefined) set.name = patch.name
        if (patch.baseCurrency !== undefined) set.baseCurrency = patch.baseCurrency
        if (patch.timezone !== undefined) set.timezone = patch.timezone
        if (patch.locale !== undefined) set.locale = patch.locale
        if (patch.expectedBusinessSources !== undefined)
          set.expectedBusinessSources = patch.expectedBusinessSources
        if (Object.keys(set).length === 0) return repo.getWorkspace()
        const [row] = await db
          .update(s.workspaces)
          .set(set)
          .where(eq(s.workspaces.id, workspaceId))
          .returning()
        if (!row) throw new WorkspaceNotFoundError(workspaceId)
        return toWorkspace(row)
      },
      async getDashboardLayout(userId, dashboardId) {
        const [row] = await db
          .select()
          .from(s.dashboardLayouts)
          .where(
            and(
              W(s.dashboardLayouts),
              eq(s.dashboardLayouts.userId, userId),
              eq(s.dashboardLayouts.dashboardId, dashboardId),
            ),
          )
          .limit(1)
        if (!row) return undefined
        const payload = row.layout as Pick<DashboardLayout, 'widgets'>
        return {
          dashboardId: row.dashboardId as DashboardLayout['dashboardId'],
          schemaVersion: row.schemaVersion,
          widgets: payload.widgets,
          updatedAt: iso(row.updatedAt),
        }
      },
      async saveDashboardLayout(userId, layout) {
        const now = new Date().toISOString()
        const [row] = await db
          .insert(s.dashboardLayouts)
          .values({
            workspaceId,
            userId,
            dashboardId: layout.dashboardId,
            schemaVersion: layout.schemaVersion,
            layout: { widgets: layout.widgets },
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: [
              s.dashboardLayouts.workspaceId,
              s.dashboardLayouts.userId,
              s.dashboardLayouts.dashboardId,
            ],
            set: {
              schemaVersion: layout.schemaVersion,
              layout: { widgets: layout.widgets },
              updatedAt: now,
            },
          })
          .returning()
        if (!row) throw new Error('Dashboard layout save failed')
        return {
          dashboardId: row.dashboardId as DashboardLayout['dashboardId'],
          schemaVersion: row.schemaVersion,
          widgets: (row.layout as Pick<DashboardLayout, 'widgets'>).widgets,
          updatedAt: iso(row.updatedAt),
        }
      },

      async listConnections() {
        const rows = await db
          .select()
          .from(s.connections)
          .where(W(s.connections))
          .orderBy(asc(s.connections.position))
        return rows.map(toConnection)
      },
      async getConnection(id) {
        const [row] = await db
          .select()
          .from(s.connections)
          .where(and(W(s.connections), eq(s.connections.id, id)))
        return row ? toConnection(row) : undefined
      },
      async saveConnection(connection) {
        rejectCrossWorkspace(workspaceId, connection.workspaceId)
        await db.transaction(async (tx) => {
          const [row] = await tx
            .select()
            .from(s.connections)
            .where(and(W(s.connections), eq(s.connections.id, connection.id)))
            .limit(1)
            .for('update')
          if (!row)
            throw new ConnectionUpdateError(
              'CONNECTION_NOT_FOUND',
              'Connection does not exist; create new connections with createConnectionBundle',
            )
          assertConnectionUpdateAllowed(toConnection(row), connection)
          const values = connectionRow(connection)
          const {
            id: _id,
            workspaceId: _workspaceId,
            kind: _kind,
            providerKey: _providerKey,
            createdAt: _createdAt,
            ...update
          } = values
          const updated = await tx
            .update(s.connections)
            .set(update)
            .where(and(W(s.connections), eq(s.connections.id, connection.id)))
            .returning({ id: s.connections.id })
          if (updated.length !== 1)
            throw new ConnectionUpdateError('CONNECTION_NOT_FOUND', 'Connection disappeared')
        })
      },
      async createConnectionBundle({
        connection,
        credential,
        audit,
        mapping,
        linkRules = [],
        maxBusinessConnections,
      }) {
        rejectCrossWorkspace(workspaceId, connection.workspaceId)
        rejectCrossWorkspace(workspaceId, credential.workspaceId)
        if (connection.providerKey !== credential.providerKey)
          throw new Error('Credential providerKey does not match the connection')
        assertBundleExtras(workspaceId, connection, mapping, linkRules)
        try {
          return await db.transaction(async (tx) => {
            let committed = connection
            if (connection.kind === 'business') {
              const lockKey = `aera:business-source-slots:${workspaceId}`
              await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`)
              const [workspace] = await tx
                .select({ maxBusinessConnections: s.workspaces.maxBusinessConnections })
                .from(s.workspaces)
                .where(eq(s.workspaces.id, workspaceId))
              if (!workspace) throw new WorkspaceNotFoundError(workspaceId)
              const resolvedMax = maxBusinessConnections ?? workspace.maxBusinessConnections
              const [slot] = await tx
                .select({
                  used: count(),
                  maxPosition: max(s.connections.position),
                })
                .from(s.connections)
                .where(
                  and(
                    W(s.connections),
                    eq(s.connections.kind, 'business'),
                    ne(s.connections.status, 'disconnected'),
                  ),
                )
              const used = Number(slot?.used ?? 0)
              assertBusinessSourceSlotAvailable(used, resolvedMax)
              committed = {
                ...connection,
                position: nextBusinessConnectionPosition(
                  slot?.maxPosition === null || slot?.maxPosition === undefined
                    ? []
                    : [slot.maxPosition],
                ),
              }
            }
            if (committed.id !== credential.connectionId)
              throw new Error('Credential does not belong to the connection')
            await tx.insert(s.connections).values(connectionRow(committed))
            await tx.insert(s.connectorCredentials).values({
              connectionId: credential.connectionId,
              workspaceId,
              providerKey: credential.providerKey,
              keyVersion: credential.keyVersion,
              iv: credential.iv,
              authTag: credential.tag,
              ciphertext: credential.ciphertext,
              createdAt: credential.createdAt,
              rotatedAt: credential.rotatedAt,
              expiresAt: credential.expiresAt,
            })
            if (mapping) await tx.insert(s.mappingProfiles).values(mappingRow(workspaceId, mapping))
            for (const rule of linkRules) {
              const [target] = await tx
                .select({ id: s.connections.id })
                .from(s.connections)
                .where(and(W(s.connections), eq(s.connections.id, rule.toConnectionId)))
              if (!target) throw new Error('Link rule target connection does not exist')
              await tx.insert(s.crossConnectionLinkRules).values(rule)
            }
            await tx.insert(s.auditLog).values({ ...audit, workspaceId })
            return committed
          })
        } catch (error) {
          if (pgErrorCode(error) === UNIQUE_VIOLATION)
            throw new Error('Connection already exists', { cause: error })
          throw error
        }
      },
      async removeConnection(id) {
        await db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL aera.tenant_purge = 'on'`)
          await tx.delete(s.connections).where(and(W(s.connections), eq(s.connections.id, id)))
        })
      },

      async getCredential(connectionId) {
        const [row] = await db
          .select()
          .from(s.connectorCredentials)
          .where(
            and(W(s.connectorCredentials), eq(s.connectorCredentials.connectionId, connectionId)),
          )
          .limit(1)
        if (!row) return undefined
        const credential: StoredConnectorCredential = {
          workspaceId: row.workspaceId,
          connectionId: row.connectionId,
          providerKey: row.providerKey,
          iv: row.iv,
          tag: row.authTag,
          ciphertext: row.ciphertext,
          keyVersion: row.keyVersion,
          createdAt: iso(row.createdAt),
          rotatedAt: isoOrNull(row.rotatedAt),
          expiresAt: isoOrNull(row.expiresAt),
        }
        return credential
      },
      async saveCredential(credential) {
        rejectCrossWorkspace(workspaceId, credential.workspaceId)
        await db
          .insert(s.connectorCredentials)
          .values({
            connectionId: credential.connectionId,
            workspaceId,
            providerKey: credential.providerKey,
            keyVersion: credential.keyVersion,
            iv: credential.iv,
            authTag: credential.tag,
            ciphertext: credential.ciphertext,
            createdAt: credential.createdAt,
            rotatedAt: credential.rotatedAt,
            expiresAt: credential.expiresAt,
          })
          .onConflictDoUpdate({
            target: s.connectorCredentials.connectionId,
            set: {
              providerKey: credential.providerKey,
              keyVersion: credential.keyVersion,
              iv: credential.iv,
              authTag: credential.tag,
              ciphertext: credential.ciphertext,
              rotatedAt: credential.rotatedAt,
              expiresAt: credential.expiresAt,
            },
          })
      },
      async deleteCredential(connectionId) {
        await db
          .delete(s.connectorCredentials)
          .where(
            and(W(s.connectorCredentials), eq(s.connectorCredentials.connectionId, connectionId)),
          )
      },

      async getMapping(connectionId) {
        const [row] = await db
          .select()
          .from(s.mappingProfiles)
          .where(and(W(s.mappingProfiles), eq(s.mappingProfiles.connectionId, connectionId)))
          .orderBy(desc(s.mappingProfiles.version))
          .limit(1)
        return row ? toMapping(row) : undefined
      },
      async listMappingVersions(connectionId) {
        const rows = await db
          .select()
          .from(s.mappingProfiles)
          .where(and(W(s.mappingProfiles), eq(s.mappingProfiles.connectionId, connectionId)))
          .orderBy(asc(s.mappingProfiles.version))
        return rows.map(toMapping)
      },
      async saveMapping(profile) {
        rejectCrossWorkspace(workspaceId, profile.workspaceId)
        const latest = await repo.getMapping(profile.connectionId)
        if (latest && profile.version <= latest.version)
          throw new Error('Mapping versions are append-only')
        await db.insert(s.mappingProfiles).values(mappingRow(workspaceId, profile))
      },

      async getAuthority() {
        const [row] = await db
          .select()
          .from(s.authorityPolicies)
          .where(W(s.authorityPolicies))
          .orderBy(desc(s.authorityPolicies.version))
          .limit(1)
        return row
          ? {
              workspaceId,
              version: row.version,
              order: row.orderByConcept as SourceAuthorityPolicy['order'],
              confirmed: row.confirmed,
            }
          : undefined
      },
      async saveAuthority(policy) {
        rejectCrossWorkspace(workspaceId, policy.workspaceId)
        await db
          .insert(s.authorityPolicies)
          .values({
            workspaceId,
            version: policy.version,
            orderByConcept: policy.order,
            confirmed: policy.confirmed,
            createdBy: 'system',
          })
          .onConflictDoUpdate({
            target: [s.authorityPolicies.workspaceId, s.authorityPolicies.version],
            set: { orderByConcept: policy.order, confirmed: policy.confirmed },
          })
      },

      async listLinkRules() {
        const rows = await db
          .select()
          .from(s.crossConnectionLinkRules)
          .where(W(s.crossConnectionLinkRules))
        return rows.map((r) => ({ ...r, method: r.method as CrossConnectionLinkRule['method'] }))
      },
      async saveLinkRule(rule) {
        rejectCrossWorkspace(workspaceId, rule.workspaceId)
        const { id: _id, ...update } = rule
        await db
          .insert(s.crossConnectionLinkRules)
          .values(rule)
          .onConflictDoUpdate({ target: s.crossConnectionLinkRules.id, set: update })
      },

      async hasRawEnvelope(key) {
        const [row] = await db
          .select({ id: s.rawIngestionEnvelopes.id })
          .from(s.rawIngestionEnvelopes)
          .where(and(W(s.rawIngestionEnvelopes), eq(s.rawIngestionEnvelopes.deduplicationKey, key)))
          .limit(1)
        return row !== undefined
      },
      async saveRawEnvelope(envelope) {
        rejectCrossWorkspace(workspaceId, envelope.workspaceId)
        const { id: _id, workspaceId: _ws, deduplicationKey: _k, ...update } = envelope
        await db
          .insert(s.rawIngestionEnvelopes)
          .values(envelope)
          .onConflictDoUpdate({
            target: [s.rawIngestionEnvelopes.workspaceId, s.rawIngestionEnvelopes.deduplicationKey],
            set: update,
          })
      },
      async listDeadLetters() {
        const rows = await db
          .select()
          .from(s.rawIngestionEnvelopes)
          .where(
            and(
              W(s.rawIngestionEnvelopes),
              eq(s.rawIngestionEnvelopes.processingStatus, 'dead_lettered'),
            ),
          )
        return rows.map(toRaw)
      },

      async getRecordByRef(connectionId, ref) {
        const [row] = await db
          .select()
          .from(s.canonicalRecords)
          .where(
            and(
              W(s.canonicalRecords),
              eq(s.canonicalRecords.connectionId, connectionId),
              eq(s.canonicalRecords.providerEntityType, ref.providerEntityType),
              eq(s.canonicalRecords.providerEntityId, ref.providerEntityId),
            ),
          )
        if (!row) return undefined
        return toRecord(row, (await identifiersFor([row.id])).get(row.id) ?? [])
      },
      async saveRecord(record) {
        rejectCrossWorkspace(workspaceId, record.workspaceId)
        const values = recordRow(record)
        const {
          id: _id,
          workspaceId: _ws,
          connectionId: _c,
          providerEntityType: _t,
          providerEntityId: _e,
          ...update
        } = values
        await db.transaction(async (tx) => {
          await tx
            .insert(s.canonicalRecords)
            .values(values)
            .onConflictDoUpdate({
              target: [
                s.canonicalRecords.connectionId,
                s.canonicalRecords.providerEntityType,
                s.canonicalRecords.providerEntityId,
              ],
              set: update,
            })
          await tx
            .delete(s.recordIdentifiers)
            .where(and(W(s.recordIdentifiers), eq(s.recordIdentifiers.recordId, record.id)))
          if (record.identifiers.length > 0) {
            await tx
              .insert(s.recordIdentifiers)
              .values(
                record.identifiers.map((i) => ({
                  workspaceId,
                  recordId: record.id,
                  method: i.method,
                  value: i.value,
                })),
              )
              .onConflictDoNothing()
          }
        })
      },
      async listRecords() {
        const [rows, identifiers] = await Promise.all([
          db.select().from(s.canonicalRecords).where(W(s.canonicalRecords)),
          identifiersFor(),
        ])
        return rows.map((row) => toRecord(row, identifiers.get(row.id) ?? []))
      },

      async upsertDataQualityIssue(input: DataQualityInput, at: string) {
        const issueKey = dataQualityIssueKey({ ...input, workspaceId })
        const [row] = await db
          .insert(s.dataQualityIssues)
          .values({
            id: `dq_${randomUUID()}`,
            workspaceId,
            issueKey,
            section: input.section,
            code: input.code,
            severity: input.severity,
            connectionId: input.connectionId ?? null,
            affectedMetrics: input.affectedMetrics,
            messageKey: input.messageKey,
            messageParams: input.messageParams,
            recommendedActionKey: input.recommendedActionKey,
            firstSeenAt: at,
            lastSeenAt: at,
          })
          .onConflictDoUpdate({
            target: [s.dataQualityIssues.workspaceId, s.dataQualityIssues.issueKey],
            set: {
              severity: input.severity,
              affectedMetrics: input.affectedMetrics,
              messageParams: input.messageParams,
              recommendedActionKey: input.recommendedActionKey,
              lastSeenAt: at,
              occurrences: sql`${s.dataQualityIssues.occurrences} + 1`,
            },
          })
          .returning()
        return toIssue(row!)
      },
      async listDataQualityIssues() {
        const rows = await db.select().from(s.dataQualityIssues).where(W(s.dataQualityIssues))
        return rows.map(toIssue)
      },
      async clearDataQualityIssues(predicate) {
        const ids = (await repo.listDataQualityIssues()).filter(predicate).map((i) => i.id)
        if (ids.length)
          await db
            .delete(s.dataQualityIssues)
            .where(and(W(s.dataQualityIssues), inArray(s.dataQualityIssues.id, ids)))
      },

      async appendAudit(entry: Omit<AuditEntry, 'workspaceId'>) {
        await db.insert(s.auditLog).values({ ...entry, workspaceId })
      },
      async listAudit() {
        const rows = await db
          .select()
          .from(s.auditLog)
          .where(W(s.auditLog))
          .orderBy(asc(s.auditLog.at))
        return rows.map((r) => ({
          ...r,
          action: r.action as AuditEntry['action'],
          at: iso(r.at),
          details: r.details as AuditEntry['details'],
        }))
      },

      async saveSyncJob(job) {
        rejectCrossWorkspace(workspaceId, job.workspaceId)
        const { id: _id, workspaceId: _ws, ...update } = job
        try {
          await db
            .insert(s.syncJobs)
            .values(job)
            .onConflictDoUpdate({ target: s.syncJobs.id, set: update, setWhere: W(s.syncJobs) })
        } catch (error) {
          if (pgErrorCode(error) !== UNIQUE_VIOLATION) throw error
          const active = await activeSyncJob(job)
          throw new ActiveSyncJobExistsError(active?.id ?? 'unknown')
        }
      },
      async insertSyncJobUnlessPending(job) {
        rejectCrossWorkspace(workspaceId, job.workspaceId)
        // Enqueues for one connection+kind are serialised by an advisory lock; the unique index
        // sync_jobs_one_active_idx is the backstop for any writer that bypasses it. If the
        // conflicting job finishes before it can be read, the insert is simply retried.
        const lockKey = `sync_jobs:${workspaceId}:${job.connectionId}:${job.kind}`
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const result = await db.transaction(async (tx) => {
            await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`)
            const inserted = await tx
              .insert(s.syncJobs)
              .values(job)
              .onConflictDoNothing()
              .returning({ id: s.syncJobs.id })
            if (inserted.length > 0) return { job, created: true }
            const [sameId] = await tx
              .select()
              .from(s.syncJobs)
              .where(and(W(s.syncJobs), eq(s.syncJobs.id, job.id)))
              .limit(1)
            const [active] = sameId
              ? []
              : await tx
                  .select()
                  .from(s.syncJobs)
                  .where(
                    and(
                      W(s.syncJobs),
                      eq(s.syncJobs.connectionId, job.connectionId),
                      eq(s.syncJobs.kind, job.kind),
                      inArray(s.syncJobs.state, [...PENDING_SYNC_STATES]),
                    ),
                  )
                  .limit(1)
            const existing = sameId ?? active
            return existing ? { job: toSyncJob(existing), created: false } : undefined
          })
          if (result) return result
        }
        throw new Error('Sync job enqueue did not settle under contention')
      },
      async getSyncJob(jobId) {
        const [row] = await db
          .select()
          .from(s.syncJobs)
          .where(and(W(s.syncJobs), eq(s.syncJobs.id, jobId)))
          .limit(1)
        return row ? toSyncJob(row) : undefined
      },
      async listSyncJobs(connectionId) {
        const where = connectionId
          ? and(W(s.syncJobs), eq(s.syncJobs.connectionId, connectionId))
          : W(s.syncJobs)
        const rows = await db
          .select()
          .from(s.syncJobs)
          .where(where)
          .orderBy(asc(s.syncJobs.startedAt))
        return rows.map(toSyncJob)
      },
      async claimSyncJobs(claim) {
        if (claim.limit <= 0) return []
        const due = and(
          inArray(s.syncJobs.state, ['queued', 'rate_limited']),
          or(isNull(s.syncJobs.nextRetryAt), lte(s.syncJobs.nextRetryAt, claim.at)),
        )
        const abandoned = and(
          eq(s.syncJobs.state, 'running'),
          or(isNull(s.syncJobs.leaseExpiresAt), lte(s.syncJobs.leaseExpiresAt, claim.at)),
        )
        return db.transaction(async (tx) => {
          const rows = await tx
            .select()
            .from(s.syncJobs)
            .where(and(W(s.syncJobs), or(due, abandoned)))
            .orderBy(asc(s.syncJobs.startedAt))
            .limit(claim.limit)
            .for('update', { skipLocked: true })
          if (rows.length === 0) return []
          const ids = rows.map((row) => row.id)
          await tx
            .update(s.syncJobs)
            .set({
              state: 'running',
              startedAt: claim.at,
              finishedAt: null,
              durationMs: null,
              errorCode: null,
              nextRetryAt: null,
              retryCount: sql`case when ${s.syncJobs.state} = 'running' then ${s.syncJobs.retryCount} + 1 else ${s.syncJobs.retryCount} end`,
              leaseExpiresAt: claim.leaseUntil,
              leaseOwner: claim.leaseOwner,
            })
            .where(and(W(s.syncJobs), inArray(s.syncJobs.id, ids)))
          return rows.map((row) => claimedSyncJob(toSyncJob(row), claim))
        })
      },
      async renewSyncJobLease(jobId, leaseOwner, leaseUntil) {
        const rows = await db
          .update(s.syncJobs)
          .set({ leaseExpiresAt: leaseUntil })
          .where(
            and(
              W(s.syncJobs),
              eq(s.syncJobs.id, jobId),
              eq(s.syncJobs.state, 'running'),
              eq(s.syncJobs.leaseOwner, leaseOwner),
            ),
          )
          .returning({ id: s.syncJobs.id })
        return rows.length > 0
      },
      async updateLeasedSyncJob(job, leaseOwner) {
        rejectCrossWorkspace(workspaceId, job.workspaceId)
        const { id: _id, workspaceId: _ws, ...update } = job
        const rows = await db
          .update(s.syncJobs)
          .set(update)
          .where(
            and(
              W(s.syncJobs),
              eq(s.syncJobs.id, job.id),
              eq(s.syncJobs.state, 'running'),
              eq(s.syncJobs.leaseOwner, leaseOwner),
            ),
          )
          .returning({ id: s.syncJobs.id })
        return rows.length > 0
      },
      async getCursor(connectionId, kind) {
        const [row] = await db
          .select()
          .from(s.syncCursors)
          .where(
            and(
              W(s.syncCursors),
              eq(s.syncCursors.connectionId, connectionId),
              eq(s.syncCursors.kind, kind),
            ),
          )
        return row?.cursor ?? null
      },
      async setCursor(connectionId, kind, cursor) {
        await db
          .insert(s.syncCursors)
          .values({ workspaceId, connectionId, kind, cursor })
          .onConflictDoUpdate({
            target: [s.syncCursors.connectionId, s.syncCursors.kind],
            set: { cursor, updatedAt: sql`now()` },
          })
      },
    }
    return repo
  }
}

function toMapping(row: typeof s.mappingProfiles.$inferSelect): MappingProfile {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    connectionId: row.connectionId,
    version: row.version,
    createdAt: iso(row.createdAt),
    createdBy: row.createdBy,
    statusMaps: row.statusMaps as MappingProfile['statusMaps'],
    requiredFields: row.requiredFields as MappingProfile['requiredFields'],
    ...(Object.keys(row.fieldMaps as object).length > 0
      ? { fieldMaps: row.fieldMaps as NonNullable<MappingProfile['fieldMaps']> }
      : {}),
  }
}

function mappingRow(
  workspaceId: string,
  profile: MappingProfile,
): typeof s.mappingProfiles.$inferInsert {
  return {
    id: profile.id,
    workspaceId,
    connectionId: profile.connectionId,
    version: profile.version,
    statusMaps: profile.statusMaps,
    requiredFields: profile.requiredFields,
    fieldMaps: profile.fieldMaps ?? {},
    createdBy: profile.createdBy,
    createdAt: profile.createdAt,
  }
}

type TrialGrantRow = typeof s.trialGrants.$inferSelect

function trialGrant(row: TrialGrantRow): TrialGrant {
  return {
    id: row.id,
    userId: row.userId,
    workspaceId: row.workspaceId,
    startedAt: iso(row.startedAt),
    endsAt: iso(row.endsAt),
    endedAt: isoOrNull(row.endedAt),
    source: row.source,
    createdAt: iso(row.createdAt),
  }
}

function workspaceRow(workspace: Workspace): typeof s.workspaces.$inferInsert {
  return {
    id: workspace.id,
    name: workspace.name,
    status: workspace.status ?? 'active',
    baseCurrency: workspace.baseCurrency,
    timezone: workspace.timezone,
    locale: workspace.locale,
    isDemo: workspace.isDemo,
    ...workspace.entitlements,
    expectedBusinessSources: workspace.expectedBusinessSources ?? null,
  }
}

function toWorkspace(row: typeof s.workspaces.$inferSelect): Workspace {
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    baseCurrency: row.baseCurrency,
    timezone: row.timezone,
    locale: row.locale,
    isDemo: row.isDemo,
    entitlements: {
      maxBusinessConnections: row.maxBusinessConnections,
      maxUsers: row.maxUsers,
      maxLocations: row.maxLocations,
      historyDays: row.historyDays,
      aiEnabled: row.aiEnabled,
      advancedInsights: row.advancedInsights,
      exportEnabled: row.exportEnabled,
    },
    ...optional('expectedBusinessSources', row.expectedBusinessSources),
  }
}
