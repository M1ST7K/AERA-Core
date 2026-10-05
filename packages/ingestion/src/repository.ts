import { randomUUID } from 'node:crypto'
import type { RawIngestionEnvelope } from '@aera/connector-sdk'
import {
  assertBusinessSourceSlotAvailable,
  dataQualityIssueKey,
  externalReferenceKey,
  initialOnboardingProgress,
  nextBusinessConnectionPosition,
  reduceOnboarding,
  type AuditEntry,
  type CanonicalRecord,
  type Connection,
  type CrossConnectionLinkRule,
  type DashboardLayout,
  type DataQualityIssue,
  type MappingProfile,
  type OnboardingEvent,
  type OnboardingProgress,
  type ProviderRef,
  type SourceAuthorityPolicy,
  type SyncJob,
  type SyncJobKind,
  type SyncJobState,
  type TrialClaimInput,
  type TrialClaimResult,
  type TrialGrant,
  type Workspace,
  type WorkspaceStatus,
  type WorkspaceInvite,
  type WorkspaceInviteAcceptResult,
  type WorkspaceInviteClaimResult,
  type WorkspaceInviteInput,
  type WorkspaceMembership,
  type WorkspaceMembershipInput,
  type WorkspaceMembershipUpdate,
} from '@aera/domain'

/** Job states that still represent outstanding work for a connection. */
export const PENDING_SYNC_STATES = ['queued', 'running', 'rate_limited'] as const

export const isPendingSyncState = (state: SyncJobState): boolean =>
  (PENDING_SYNC_STATES as readonly string[]).includes(state)

export type SyncJobClaim = {
  limit: number
  at: string
  /** Lease expiry written to every claimed job; renewed by the holder while it makes progress. */
  leaseUntil: string
  /** Fencing token for this claim. */
  leaseOwner: string
}

/** Thrown when a write would create a second active job for one connection and kind. */
export class ActiveSyncJobExistsError extends Error {
  constructor(readonly existingJobId: string) {
    super('An active sync job already exists for this connection and kind')
    this.name = 'ActiveSyncJobExistsError'
  }
}

export type ConnectionUpdateErrorCode = 'CONNECTION_NOT_FOUND' | 'IMMUTABLE_CONNECTION_FIELD'

export class ConnectionUpdateError extends Error {
  constructor(
    readonly code: ConnectionUpdateErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'ConnectionUpdateError'
  }
}

/**
 * Existing connections may be updated, but their identity/source semantics are immutable.
 * New connections must use createConnectionBundle so entitlement + credential + audit invariants
 * cannot be bypassed.
 */
export function assertConnectionUpdateAllowed(existing: Connection, next: Connection): void {
  const immutable: Array<
    keyof Pick<Connection, 'id' | 'workspaceId' | 'kind' | 'providerKey' | 'createdAt'>
  > = ['id', 'workspaceId', 'kind', 'providerKey', 'createdAt']
  for (const field of immutable) {
    if (existing[field] !== next[field]) {
      throw new ConnectionUpdateError(
        'IMMUTABLE_CONNECTION_FIELD',
        `Connection field "${field}" is immutable`,
      )
    }
  }
}

/** Checks the optional parts of a creation bundle; both stores run it before writing. */
export function assertBundleExtras(
  workspaceId: string,
  connection: Connection,
  mapping: MappingProfile | undefined,
  linkRules: readonly CrossConnectionLinkRule[],
): void {
  if (mapping) {
    if (mapping.workspaceId !== workspaceId) throw new Error('Cross-workspace write rejected')
    if (mapping.connectionId !== connection.id)
      throw new Error('Mapping does not belong to the connection')
    if (mapping.version !== 1) throw new Error('A new connection starts at mapping version 1')
  }
  for (const rule of linkRules) {
    if (rule.workspaceId !== workspaceId) throw new Error('Cross-workspace write rejected')
    if (rule.fromConnectionId !== connection.id)
      throw new Error('Link rule does not start at the new connection')
    if (rule.toConnectionId === connection.id)
      throw new Error('Link rule must point into another connection')
  }
}

/**
 * The fields a claim resets. Results of a previous attempt (finishedAt, durationMs, errorCode,
 * nextRetryAt) must not survive into the new run. Reclaiming a job whose lease expired counts
 * as a retry, because its previous holder crashed or stalled mid-run.
 */
export function claimedSyncJob(job: SyncJob, claim: SyncJobClaim): SyncJob {
  return {
    ...job,
    state: 'running',
    startedAt: claim.at,
    finishedAt: null,
    durationMs: null,
    errorCode: null,
    nextRetryAt: null,
    retryCount: job.state === 'running' ? job.retryCount + 1 : job.retryCount,
    leaseExpiresAt: claim.leaseUntil,
    leaseOwner: claim.leaseOwner,
  }
}

export const isClaimableSyncJob = (job: SyncJob, at: string): boolean =>
  ((job.state === 'queued' || job.state === 'rate_limited') &&
    (job.nextRetryAt === null || job.nextRetryAt <= at)) ||
  (job.state === 'running' && (job.leaseExpiresAt === null || job.leaseExpiresAt <= at))

export type DataQualityInput = Omit<
  DataQualityIssue,
  'id' | 'firstSeenAt' | 'lastSeenAt' | 'occurrences' | 'workspaceId'
>

export type ConnectionCreationBundle = {
  connection: Connection
  credential: StoredConnectorCredential
  /** Resolved server-side entitlement limit. Legacy callers omit it and use workspace fallback. */
  maxBusinessConnections?: number
  audit: Omit<AuditEntry, 'workspaceId'>
  /** First mapping version, committed with the connection so it never runs unmapped. */
  mapping?: MappingProfile
  /** Link rules from the new connection into existing ones. */
  linkRules?: CrossConnectionLinkRule[]
}

export type WorkspaceSettingsPatch = {
  name?: string
  baseCurrency?: string
  timezone?: string
  locale?: string
  expectedBusinessSources?: number
}

export type StoredConnectorCredential = {
  workspaceId: string
  connectionId: string
  providerKey: string
  iv: string
  tag: string
  ciphertext: string
  keyVersion: number
  createdAt: string
  rotatedAt: string | null
  expiresAt: string | null
}

/**
 * All tenant data access goes through a repository bound to one workspace (blueprint §57).
 * There is deliberately no API that accepts a workspace id per call.
 */
export interface WorkspaceRepository {
  readonly workspaceId: string
  getWorkspace(): Promise<Workspace>
  /** Company settings only; entitlements, lifecycle status and demo flag are immutable here. */
  updateWorkspace(patch: WorkspaceSettingsPatch): Promise<Workspace>
  getOnboarding(): Promise<OnboardingProgress>
  advanceOnboarding(event: OnboardingEvent, at: string): Promise<OnboardingProgress>

  getDashboardLayout(userId: string, dashboardId: string): Promise<DashboardLayout | undefined>
  saveDashboardLayout(userId: string, layout: DashboardLayout): Promise<DashboardLayout>

  listConnections(): Promise<Connection[]>
  getConnection(connectionId: string): Promise<Connection | undefined>
  /**
   * Update-only. Rejects if the id is missing in this workspace (`CONNECTION_NOT_FOUND`).
   * Never inserts a connection and never changes id, workspaceId, kind, providerKey, or
   * createdAt (`IMMUTABLE_CONNECTION_FIELD`). New connections go through createConnectionBundle.
   */
  saveConnection(connection: Connection): Promise<void>
  removeConnection(connectionId: string): Promise<void>
  /**
   * Inserts a new connection, its already-encrypted credential, and the creation audit
   * as one all-or-nothing write. Does not upsert an existing connection. For business
   * sources, the workspace entitlement is re-checked and the position assigned inside
   * this write; the returned connection is the committed row.
   */
  createConnectionBundle(bundle: ConnectionCreationBundle): Promise<Connection>

  getCredential(connectionId: string): Promise<StoredConnectorCredential | undefined>
  saveCredential(credential: StoredConnectorCredential): Promise<void>
  deleteCredential(connectionId: string): Promise<void>

  getMapping(connectionId: string): Promise<MappingProfile | undefined>
  listMappingVersions(connectionId: string): Promise<MappingProfile[]>
  saveMapping(profile: MappingProfile): Promise<void>

  getAuthority(): Promise<SourceAuthorityPolicy | undefined>
  saveAuthority(policy: SourceAuthorityPolicy): Promise<void>

  listLinkRules(): Promise<CrossConnectionLinkRule[]>
  saveLinkRule(rule: CrossConnectionLinkRule): Promise<void>

  hasRawEnvelope(deduplicationKey: string): Promise<boolean>
  saveRawEnvelope(envelope: RawIngestionEnvelope): Promise<void>
  listDeadLetters(): Promise<RawIngestionEnvelope[]>

  getRecordByRef(connectionId: string, ref: ProviderRef): Promise<CanonicalRecord | undefined>
  saveRecord(record: CanonicalRecord): Promise<void>
  listRecords(): Promise<CanonicalRecord[]>

  upsertDataQualityIssue(issue: DataQualityInput, at: string): Promise<DataQualityIssue>
  listDataQualityIssues(): Promise<DataQualityIssue[]>
  clearDataQualityIssues(predicate: (issue: DataQualityIssue) => boolean): Promise<void>

  appendAudit(entry: Omit<AuditEntry, 'workspaceId'>): Promise<void>
  listAudit(): Promise<AuditEntry[]>

  /**
   * Unfenced upsert, for jobs nobody holds a lease on. Rejects with ActiveSyncJobExistsError
   * when it would create a second active job for the same connection and kind.
   */
  saveSyncJob(job: SyncJob): Promise<void>
  /**
   * Atomically inserts `job` unless a job with the same id, or a pending job (queued, running,
   * rate_limited) for the same connection and kind, already exists. In that case the existing
   * job is returned with `created: false`, so pending sync work never piles up. Enforced by a
   * unique constraint, so concurrent processes cannot both insert.
   */
  insertSyncJobUnlessPending(job: SyncJob): Promise<{ job: SyncJob; created: boolean }>
  getSyncJob(jobId: string): Promise<SyncJob | undefined>
  listSyncJobs(connectionId?: string): Promise<SyncJob[]>
  /**
   * Atomically moves due queued/rate-limited jobs, and running jobs whose lease has expired,
   * to running under a new lease held by `claim.leaseOwner`.
   */
  claimSyncJobs(claim: SyncJobClaim): Promise<SyncJob[]>
  /** Extends the lease if `leaseOwner` still holds it. Returns false when the lease was lost. */
  renewSyncJobLease(jobId: string, leaseOwner: string, leaseUntil: string): Promise<boolean>
  /**
   * Fenced write of a running job's progress or outcome. Applies only while `leaseOwner` still
   * holds the job's lease and returns false otherwise, so a stalled worker whose job has been
   * reclaimed can never overwrite the new holder's state.
   */
  updateLeasedSyncJob(job: SyncJob, leaseOwner: string): Promise<boolean>
  getCursor(connectionId: string, kind: SyncJobKind): Promise<string | null>
  setCursor(connectionId: string, kind: SyncJobKind, cursor: string | null): Promise<void>
}

export class WorkspaceNotFoundError extends Error {
  constructor(readonly workspaceId: string) {
    super('Workspace not found')
    this.name = 'WorkspaceNotFoundError'
  }
}

export interface TenantStore {
  createWorkspace(workspace: Workspace): Promise<void>
  /** Creates a workspace and its owner membership as one write. */
  createOwnedWorkspace(workspace: Workspace, ownerUserId: string): Promise<void>
  addMembership(membership: WorkspaceMembershipInput): Promise<void>
  listMemberships(userId: string): Promise<WorkspaceMembership[]>
  listWorkspaceMemberships(workspaceId: string): Promise<WorkspaceMembership[]>
  updateWorkspaceMembership(
    workspaceId: string,
    userId: string,
    patch: WorkspaceMembershipUpdate,
  ): Promise<WorkspaceMembership | undefined>
  removeWorkspaceMembership(workspaceId: string, userId: string): Promise<boolean>
  claimWorkspaceInvite(
    invite: WorkspaceInviteInput,
    maxMembers: number,
  ): Promise<WorkspaceInviteClaimResult>
  listWorkspaceInvites(workspaceId: string): Promise<WorkspaceInvite[]>
  getWorkspaceInviteByTokenHash(tokenHash: string): Promise<WorkspaceInvite | undefined>
  acceptWorkspaceInvite(input: {
    tokenHash: string
    userId: string
    email: string
    at: string
    maxMembers: number
  }): Promise<WorkspaceInviteAcceptResult>
  revokeWorkspaceInvite(workspaceId: string, inviteId: string, at: string): Promise<boolean>
  claimTrialGrant(input: TrialClaimInput): Promise<TrialClaimResult>
  getTrialGrantForWorkspace(workspaceId: string): Promise<TrialGrant | undefined>
  getTrialGrantForUser(userId: string): Promise<TrialGrant | undefined>
  markTrialEnded(workspaceId: string, endedAt: string): Promise<boolean>
  extendTrial(workspaceId: string, endsAt: string): Promise<TrialGrant | undefined>
  setWorkspaceStatus(workspaceId: string, status: WorkspaceStatus): Promise<Workspace | undefined>
  listWorkspaceIds(): Promise<string[]>
  /** Membership is resolved server-side; callers never pass a trusted workspace id alone. */
  forWorkspace(workspaceId: string): Promise<WorkspaceRepository>
}

type WorkspaceData = {
  workspace: Workspace
  onboarding: OnboardingProgress
  connections: Map<string, Connection>
  credentials: Map<string, StoredConnectorCredential>
  mappings: Map<string, MappingProfile[]>
  authority: SourceAuthorityPolicy | undefined
  linkRules: Map<string, CrossConnectionLinkRule>
  raw: Map<string, RawIngestionEnvelope>
  records: Map<string, CanonicalRecord>
  issues: Map<string, DataQualityIssue>
  audit: AuditEntry[]
  jobs: SyncJob[]
  cursors: Map<string, string | null>
  dashboardLayouts: Map<string, DashboardLayout>
}

const clone = <T>(value: T): T => structuredClone(value)

class SerialQueue {
  private chain = Promise.resolve()

  enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.chain.then(fn, fn)
    this.chain = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
}

export class MemoryTenantStore implements TenantStore {
  private readonly data = new Map<string, WorkspaceData>()
  private readonly memberships: WorkspaceMembership[] = []
  private readonly invites = new Map<string, WorkspaceInvite>()
  private readonly teamQueues = new Map<string, SerialQueue>()
  private readonly slotQueues = new Map<string, SerialQueue>()
  private readonly trialQueue = new SerialQueue()
  private readonly trials: TrialGrant[] = []
  private issueSeq = 0

  private teamQueue(workspaceId: string): SerialQueue {
    let queue = this.teamQueues.get(workspaceId)
    if (!queue) {
      queue = new SerialQueue()
      this.teamQueues.set(workspaceId, queue)
    }
    return queue
  }

  async createWorkspace(workspace: Workspace): Promise<void> {
    if (this.data.has(workspace.id)) throw new Error(`Workspace ${workspace.id} exists`)
    const at = new Date().toISOString()
    this.data.set(workspace.id, {
      workspace: clone({ ...workspace, status: workspace.status ?? 'active' }),
      onboarding: initialOnboardingProgress(workspace.id, at),
      connections: new Map(),
      credentials: new Map(),
      mappings: new Map(),
      authority: undefined,
      linkRules: new Map(),
      raw: new Map(),
      records: new Map(),
      issues: new Map(),
      audit: [],
      jobs: [],
      cursors: new Map(),
      dashboardLayouts: new Map(),
    })
  }

  async createOwnedWorkspace(workspace: Workspace, ownerUserId: string): Promise<void> {
    await this.createWorkspace(workspace)
    const createdAt = new Date().toISOString()
    this.memberships.push({
      id: `mem_${randomUUID()}`,
      workspaceId: workspace.id,
      userId: ownerUserId,
      role: 'owner',
      status: 'active',
      invitedAt: null,
      joinedAt: createdAt,
      createdAt,
    })
  }

  async addMembership(membership: WorkspaceMembershipInput): Promise<void> {
    const index = this.memberships.findIndex(
      (item) => item.workspaceId === membership.workspaceId && item.userId === membership.userId,
    )
    const existing = index === -1 ? undefined : this.memberships[index]
    const now = new Date().toISOString()
    const createdAt = existing?.createdAt ?? membership.createdAt ?? now
    const status = membership.status ?? existing?.status ?? 'active'
    const normalized: WorkspaceMembership = {
      id: existing?.id ?? membership.id ?? `mem_${randomUUID()}`,
      workspaceId: membership.workspaceId,
      userId: membership.userId,
      role: membership.role,
      status,
      invitedAt: existing?.invitedAt ?? membership.invitedAt ?? (status === 'invited' ? now : null),
      joinedAt: existing?.joinedAt ?? membership.joinedAt ?? (status === 'active' ? now : null),
      createdAt,
    }
    if (index === -1) this.memberships.push(normalized)
    else this.memberships[index] = normalized
  }

  async listMemberships(userId: string): Promise<WorkspaceMembership[]> {
    return this.memberships.filter((m) => m.userId === userId).map((m) => ({ ...m }))
  }

  async listWorkspaceMemberships(workspaceId: string): Promise<WorkspaceMembership[]> {
    return this.memberships
      .filter((membership) => membership.workspaceId === workspaceId)
      .map((membership) => ({ ...membership }))
  }

  async updateWorkspaceMembership(
    workspaceId: string,
    userId: string,
    patch: WorkspaceMembershipUpdate,
  ): Promise<WorkspaceMembership | undefined> {
    const index = this.memberships.findIndex(
      (membership) => membership.workspaceId === workspaceId && membership.userId === userId,
    )
    if (index === -1) return undefined
    const current = this.memberships[index]!
    if (current.role === 'owner') return undefined
    const updated: WorkspaceMembership = {
      ...current,
      ...(patch.role !== undefined ? { role: patch.role } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      joinedAt:
        patch.status === 'active' && current.joinedAt === null
          ? new Date().toISOString()
          : current.joinedAt,
    }
    this.memberships[index] = updated
    return { ...updated }
  }

  async removeWorkspaceMembership(workspaceId: string, userId: string): Promise<boolean> {
    const index = this.memberships.findIndex(
      (membership) => membership.workspaceId === workspaceId && membership.userId === userId,
    )
    if (index === -1 || this.memberships[index]!.role === 'owner') return false
    this.memberships.splice(index, 1)
    return true
  }

  async claimWorkspaceInvite(
    invite: WorkspaceInviteInput,
    maxMembers: number,
  ): Promise<WorkspaceInviteClaimResult> {
    return this.teamQueue(invite.workspaceId).enqueue(async () => {
      const workspace = this.data.get(invite.workspaceId)?.workspace
      if (!workspace || (workspace.status ?? 'active') !== 'active')
        return { outcome: 'WORKSPACE_INACTIVE' }

      const existing = [...this.invites.values()].find(
        (candidate) =>
          candidate.workspaceId === invite.workspaceId &&
          candidate.email === invite.email &&
          candidate.acceptedAt === null &&
          candidate.revokedAt === null,
      )
      if (existing) {
        Object.assign(existing, {
          role: invite.role,
          tokenHash: invite.tokenHash,
          expiresAt: invite.expiresAt,
          createdBy: invite.createdBy,
          createdAt: invite.createdAt,
        })
        return { outcome: 'REPLACED', invite: clone(existing) }
      }

      const occupiedMembers = this.memberships.filter(
        (membership) =>
          membership.workspaceId === invite.workspaceId &&
          (membership.status === 'active' || membership.status === 'suspended'),
      ).length
      const pendingInvites = [...this.invites.values()].filter(
        (candidate) =>
          candidate.workspaceId === invite.workspaceId &&
          candidate.acceptedAt === null &&
          candidate.revokedAt === null &&
          candidate.expiresAt > invite.createdAt,
      ).length
      if (occupiedMembers + pendingInvites >= maxMembers) return { outcome: 'LIMIT_EXCEEDED' }

      this.invites.set(invite.id, clone(invite))
      return { outcome: 'CREATED', invite: clone(invite) }
    })
  }

  async listWorkspaceInvites(workspaceId: string): Promise<WorkspaceInvite[]> {
    return [...this.invites.values()]
      .filter((invite) => invite.workspaceId === workspaceId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(clone)
  }

  async getWorkspaceInviteByTokenHash(tokenHash: string): Promise<WorkspaceInvite | undefined> {
    const invite = [...this.invites.values()].find((candidate) => candidate.tokenHash === tokenHash)
    return invite ? clone(invite) : undefined
  }

  async acceptWorkspaceInvite(input: {
    tokenHash: string
    userId: string
    email: string
    at: string
    maxMembers: number
  }): Promise<WorkspaceInviteAcceptResult> {
    const invite = [...this.invites.values()].find(
      (candidate) => candidate.tokenHash === input.tokenHash,
    )
    if (!invite) return { outcome: 'NOT_FOUND' }

    return this.teamQueue(invite.workspaceId).enqueue(async () => {
      const workspace = this.data.get(invite.workspaceId)?.workspace
      if (!workspace || (workspace.status ?? 'active') !== 'active')
        return { outcome: 'WORKSPACE_INACTIVE' }
      if (invite.revokedAt !== null) return { outcome: 'REVOKED' }
      if (invite.acceptedAt !== null) return { outcome: 'ALREADY_ACCEPTED' }
      if (invite.expiresAt <= input.at) return { outcome: 'EXPIRED' }
      if (invite.email !== input.email) return { outcome: 'EMAIL_MISMATCH' }

      const index = this.memberships.findIndex(
        (membership) =>
          membership.workspaceId === invite.workspaceId && membership.userId === input.userId,
      )
      const existing = index === -1 ? undefined : this.memberships[index]
      if (existing && (existing.status === 'active' || existing.status === 'suspended'))
        return { outcome: 'ALREADY_MEMBER' }

      const occupiedMembers = this.memberships.filter(
        (membership) =>
          membership.workspaceId === invite.workspaceId &&
          (membership.status === 'active' || membership.status === 'suspended'),
      ).length
      if (occupiedMembers >= input.maxMembers) return { outcome: 'LIMIT_EXCEEDED' }

      invite.acceptedAt = input.at
      const membership: WorkspaceMembership = {
        id: existing?.id ?? `mem_${randomUUID()}`,
        workspaceId: invite.workspaceId,
        userId: input.userId,
        role: invite.role,
        status: 'active',
        invitedAt: existing?.invitedAt ?? invite.createdAt,
        joinedAt: existing?.joinedAt ?? input.at,
        createdAt: existing?.createdAt ?? invite.createdAt,
      }
      if (index === -1) this.memberships.push(membership)
      else this.memberships[index] = membership

      return {
        outcome: 'ACCEPTED',
        invite: clone(invite),
        membership: clone(membership),
      }
    })
  }

  async revokeWorkspaceInvite(workspaceId: string, inviteId: string, at: string): Promise<boolean> {
    const invite = this.invites.get(inviteId)
    if (
      !invite ||
      invite.workspaceId !== workspaceId ||
      invite.acceptedAt !== null ||
      invite.revokedAt !== null
    )
      return false
    invite.revokedAt = at
    return true
  }

  async claimTrialGrant(input: TrialClaimInput): Promise<TrialClaimResult> {
    return this.trialQueue.enqueue(async () => {
      const byWorkspace = this.trials.find((trial) => trial.workspaceId === input.workspaceId)
      if (byWorkspace) return { outcome: 'EXISTING_WORKSPACE', grant: clone(byWorkspace) }
      const byUser = this.trials.find((trial) => trial.userId === input.userId)
      if (byUser) return { outcome: 'USER_ALREADY_USED', grant: clone(byUser) }
      const grant: TrialGrant = { ...input, endedAt: null }
      this.trials.push(clone(grant))
      return { outcome: 'CREATED', grant: clone(grant) }
    })
  }

  async getTrialGrantForWorkspace(workspaceId: string): Promise<TrialGrant | undefined> {
    const grant = this.trials.find((trial) => trial.workspaceId === workspaceId)
    return grant ? clone(grant) : undefined
  }

  async getTrialGrantForUser(userId: string): Promise<TrialGrant | undefined> {
    const grant = this.trials.find((trial) => trial.userId === userId)
    return grant ? clone(grant) : undefined
  }

  async markTrialEnded(workspaceId: string, endedAt: string): Promise<boolean> {
    const grant = this.trials.find((trial) => trial.workspaceId === workspaceId)
    if (!grant || grant.endedAt) return false
    grant.endedAt = endedAt
    return true
  }

  async extendTrial(workspaceId: string, endsAt: string): Promise<TrialGrant | undefined> {
    return this.trialQueue.enqueue(async () => {
      const grant = this.trials.find((trial) => trial.workspaceId === workspaceId)
      if (!grant || endsAt <= grant.startedAt || endsAt < grant.endsAt) return undefined
      if (endsAt === grant.endsAt) return clone(grant)
      grant.endsAt = endsAt
      grant.endedAt = null
      return clone(grant)
    })
  }

  async setWorkspaceStatus(
    workspaceId: string,
    status: WorkspaceStatus,
  ): Promise<Workspace | undefined> {
    return this.teamQueue(workspaceId).enqueue(async () => {
      const data = this.data.get(workspaceId)
      if (!data) return undefined
      if ((data.workspace.status ?? 'active') === 'deleted' && status !== 'deleted') return undefined
      data.workspace = { ...data.workspace, status }
      return clone(data.workspace)
    })
  }

  async listWorkspaceIds(): Promise<string[]> {
    return [...this.data.keys()].sort()
  }

  async forWorkspace(workspaceId: string): Promise<WorkspaceRepository> {
    const d = this.data.get(workspaceId)
    if (!d) throw new WorkspaceNotFoundError(workspaceId)
    const slotQueue = this.slotQueues.get(workspaceId) ?? new SerialQueue()
    this.slotQueues.set(workspaceId, slotQueue)
    const nextIssueId = () => `dq_${(this.issueSeq += 1)}`
    const activeJobFor = (job: SyncJob) =>
      d.jobs.find(
        (j) =>
          j.connectionId === job.connectionId && j.kind === job.kind && isPendingSyncState(j.state),
      )

    return {
      workspaceId,
      getWorkspace: async () => clone(d.workspace),
      updateWorkspace: async (patch) => {
        d.workspace = {
          ...d.workspace,
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.baseCurrency !== undefined ? { baseCurrency: patch.baseCurrency } : {}),
          ...(patch.timezone !== undefined ? { timezone: patch.timezone } : {}),
          ...(patch.locale !== undefined ? { locale: patch.locale } : {}),
          ...(patch.expectedBusinessSources !== undefined
            ? { expectedBusinessSources: patch.expectedBusinessSources }
            : {}),
        }
        return clone(d.workspace)
      },
      getOnboarding: async () => clone(d.onboarding),
      advanceOnboarding: async (event, at) => {
        d.onboarding = reduceOnboarding(d.onboarding, event, at)
        return clone(d.onboarding)
      },
      getDashboardLayout: async (userId, dashboardId) => {
        const layout = d.dashboardLayouts.get(`${userId}:${dashboardId}`)
        return layout ? clone(layout) : undefined
      },
      saveDashboardLayout: async (userId, layout) => {
        const saved = { ...clone(layout), updatedAt: new Date().toISOString() }
        d.dashboardLayouts.set(`${userId}:${layout.dashboardId}`, saved)
        return clone(saved)
      },

      listConnections: async () =>
        [...d.connections.values()].sort((a, b) => a.position - b.position).map(clone),
      getConnection: async (id) =>
        d.connections.has(id) ? clone(d.connections.get(id)!) : undefined,
      saveConnection: async (connection) => {
        if (connection.workspaceId !== workspaceId)
          throw new Error('Cross-workspace write rejected')
        const existing = d.connections.get(connection.id)
        if (!existing)
          throw new ConnectionUpdateError(
            'CONNECTION_NOT_FOUND',
            'Connection does not exist; create new connections with createConnectionBundle',
          )
        assertConnectionUpdateAllowed(existing, connection)
        d.connections.set(
          existing.id,
          clone({
            ...connection,
            id: existing.id,
            workspaceId: existing.workspaceId,
            kind: existing.kind,
            providerKey: existing.providerKey,
            createdAt: existing.createdAt,
          }),
        )
      },
      createConnectionBundle: ({
        connection,
        credential,
        audit,
        mapping,
        linkRules = [],
        maxBusinessConnections,
      }) => {
        const write = async () => {
          if (connection.workspaceId !== workspaceId)
            throw new Error('Cross-workspace write rejected')
          if (credential.workspaceId !== workspaceId)
            throw new Error('Cross-workspace write rejected')
          if (connection.providerKey !== credential.providerKey)
            throw new Error('Credential providerKey does not match the connection')
          if (d.connections.has(connection.id)) throw new Error('Connection already exists')
          if (connection.id !== credential.connectionId)
            throw new Error('Credential does not belong to the connection')
          assertBundleExtras(workspaceId, connection, mapping, linkRules)
          for (const rule of linkRules)
            if (!d.connections.has(rule.toConnectionId))
              throw new Error('Link rule target connection does not exist')
          let committed = connection
          if (connection.kind === 'business') {
            const business = [...d.connections.values()].filter(
              (c) => c.kind === 'business' && c.health.status !== 'disconnected',
            )
            assertBusinessSourceSlotAvailable(
              business.length,
              maxBusinessConnections ?? d.workspace.entitlements.maxBusinessConnections,
            )
            committed = {
              ...connection,
              position: nextBusinessConnectionPosition(business.map((c) => c.position)),
            }
          }
          d.connections.set(committed.id, clone(committed))
          d.credentials.set(credential.connectionId, clone(credential))
          if (mapping) d.mappings.set(committed.id, [clone(mapping)])
          for (const rule of linkRules) d.linkRules.set(rule.id, clone(rule))
          d.audit.push(Object.freeze({ ...clone(audit), workspaceId }))
          return clone(committed)
        }
        return connection.kind === 'business' ? slotQueue.enqueue(write) : write()
      },
      removeConnection: async (id) => {
        d.connections.delete(id)
        d.credentials.delete(id)
      },

      getCredential: async (connectionId) =>
        d.credentials.has(connectionId) ? clone(d.credentials.get(connectionId)!) : undefined,
      saveCredential: async (credential) => {
        if (credential.workspaceId !== workspaceId)
          throw new Error('Cross-workspace write rejected')
        d.credentials.set(credential.connectionId, clone(credential))
      },
      deleteCredential: async (connectionId) => {
        d.credentials.delete(connectionId)
      },

      getMapping: async (connectionId) => {
        const versions = d.mappings.get(connectionId)
        return versions?.length ? clone(versions.at(-1)!) : undefined
      },
      listMappingVersions: async (connectionId) => clone(d.mappings.get(connectionId) ?? []),
      saveMapping: async (profile) => {
        if (profile.workspaceId !== workspaceId) throw new Error('Cross-workspace write rejected')
        const versions = d.mappings.get(profile.connectionId) ?? []
        const latest = versions.at(-1)
        if (latest && profile.version <= latest.version) {
          throw new Error('Mapping versions are append-only')
        }
        d.mappings.set(profile.connectionId, [...versions, clone(profile)])
      },

      getAuthority: async () => (d.authority ? clone(d.authority) : undefined),
      saveAuthority: async (policy) => {
        if (policy.workspaceId !== workspaceId) throw new Error('Cross-workspace write rejected')
        d.authority = clone(policy)
      },

      listLinkRules: async () => [...d.linkRules.values()].map(clone),
      saveLinkRule: async (rule) => {
        if (rule.workspaceId !== workspaceId) throw new Error('Cross-workspace write rejected')
        d.linkRules.set(rule.id, clone(rule))
      },

      hasRawEnvelope: async (key) => d.raw.has(key),
      saveRawEnvelope: async (envelope) => {
        if (envelope.workspaceId !== workspaceId) throw new Error('Cross-workspace write rejected')
        d.raw.set(envelope.deduplicationKey, clone(envelope))
      },
      listDeadLetters: async () =>
        [...d.raw.values()].filter((r) => r.processingStatus === 'dead_lettered').map(clone),

      getRecordByRef: async (connectionId, ref) => {
        const key = externalReferenceKey({ connectionId, ...ref })
        const record = d.records.get(key)
        return record ? clone(record) : undefined
      },
      saveRecord: async (record) => {
        if (record.workspaceId !== workspaceId) throw new Error('Cross-workspace write rejected')
        d.records.set(
          externalReferenceKey({ connectionId: record.connectionId, ...record.source }),
          clone(record),
        )
      },
      listRecords: async () => [...d.records.values()].map(clone),

      upsertDataQualityIssue: async (input, at) => {
        const key = dataQualityIssueKey({ ...input, workspaceId })
        const existing = d.issues.get(key)
        const issue: DataQualityIssue = existing
          ? { ...existing, ...input, lastSeenAt: at, occurrences: existing.occurrences + 1 }
          : {
              ...input,
              id: nextIssueId(),
              workspaceId,
              firstSeenAt: at,
              lastSeenAt: at,
              occurrences: 1,
            }
        d.issues.set(key, issue)
        return clone(issue)
      },
      listDataQualityIssues: async () => [...d.issues.values()].map(clone),
      clearDataQualityIssues: async (predicate) => {
        for (const [key, issue] of d.issues) if (predicate(issue)) d.issues.delete(key)
      },

      appendAudit: async (entry) => {
        d.audit.push(Object.freeze({ ...clone(entry), workspaceId }))
      },
      listAudit: async () => d.audit.map(clone),

      saveSyncJob: async (job) => {
        if (job.workspaceId !== workspaceId) throw new Error('Cross-workspace write rejected')
        const active = activeJobFor(job)
        if (active && active.id !== job.id && isPendingSyncState(job.state))
          throw new ActiveSyncJobExistsError(active.id)
        const index = d.jobs.findIndex((j) => j.id === job.id)
        if (index === -1) d.jobs.push(clone(job))
        else d.jobs[index] = clone(job)
      },
      insertSyncJobUnlessPending: async (job) => {
        if (job.workspaceId !== workspaceId) throw new Error('Cross-workspace write rejected')
        const existing = d.jobs.find((j) => j.id === job.id) ?? activeJobFor(job)
        if (existing) return { job: clone(existing), created: false }
        d.jobs.push(clone(job))
        return { job: clone(job), created: true }
      },
      getSyncJob: async (jobId) => {
        const job = d.jobs.find((j) => j.id === jobId)
        return job ? clone(job) : undefined
      },
      listSyncJobs: async (connectionId) =>
        d.jobs.filter((j) => !connectionId || j.connectionId === connectionId).map(clone),
      claimSyncJobs: async (claim) => {
        if (claim.limit <= 0) return []
        const due = d.jobs
          .filter((j) => isClaimableSyncJob(j, claim.at))
          .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
          .slice(0, claim.limit)
        for (const job of due) Object.assign(job, claimedSyncJob(job, claim))
        return due.map(clone)
      },
      renewSyncJobLease: async (jobId, leaseOwner, leaseUntil) => {
        const job = d.jobs.find((j) => j.id === jobId)
        if (!job || job.state !== 'running' || job.leaseOwner !== leaseOwner) return false
        job.leaseExpiresAt = leaseUntil
        return true
      },
      updateLeasedSyncJob: async (job, leaseOwner) => {
        if (job.workspaceId !== workspaceId) throw new Error('Cross-workspace write rejected')
        const index = d.jobs.findIndex((j) => j.id === job.id)
        const current = d.jobs[index]
        if (!current || current.state !== 'running' || current.leaseOwner !== leaseOwner)
          return false
        d.jobs[index] = clone(job)
        return true
      },
      getCursor: async (connectionId, kind) => d.cursors.get(`${connectionId}:${kind}`) ?? null,
      setCursor: async (connectionId, kind, cursor) => {
        d.cursors.set(`${connectionId}:${kind}`, cursor)
      },
    }
  }
}
