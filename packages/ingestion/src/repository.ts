import type { RawIngestionEnvelope } from '@aera/connector-sdk'
import {
  assertBusinessSourceSlotAvailable,
  dataQualityIssueKey,
  externalReferenceKey,
  nextBusinessConnectionPosition,
  type AlertInstance,
  type AlertRule,
  type AuditEntry,
  type BusinessGraphEdge,
  type CanonicalRecord,
  type Connection,
  type CrossConnectionLinkRule,
  type DashboardLayout,
  type DataQualityIssue,
  type Investigation,
  type MappingProfile,
  type OAuthTransaction,
  type PrivacyDeleteResult,
  type ProviderRef,
  type RetentionPolicy,
  type RetentionRunResult,
  type SourceAuthorityPolicy,
  type SyncJob,
  type SyncJobKind,
  type SyncJobState,
  type Workspace,
  type WorkspaceMembership,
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
  audit: Omit<AuditEntry, 'workspaceId'>
  /** First mapping version, committed with the connection so it never runs unmapped. */
  mapping?: MappingProfile
  /** Link rules from the new connection into existing ones. */
  linkRules?: CrossConnectionLinkRule[]
}

export type WorkspaceSettingsPatch = {
  name?: string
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
  /** Only display name and planning settings; entitlements and demo flag are immutable here. */
  updateWorkspace(patch: WorkspaceSettingsPatch): Promise<Workspace>

  getDashboardLayout(userId: string, dashboardId: string): Promise<DashboardLayout | undefined>
  saveDashboardLayout(userId: string, layout: DashboardLayout): Promise<DashboardLayout>

  saveOAuthTransaction(transaction: OAuthTransaction): Promise<void>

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

  getRetentionPolicy(): Promise<RetentionPolicy | undefined>
  saveRetentionPolicy(policy: RetentionPolicy): Promise<void>
  applyRetention(at: string): Promise<RetentionRunResult>
  deleteProviderDerivedData(at: string): Promise<PrivacyDeleteResult>

  listLinkRules(): Promise<CrossConnectionLinkRule[]>
  saveLinkRule(rule: CrossConnectionLinkRule): Promise<void>

  hasRawEnvelope(deduplicationKey: string): Promise<boolean>
  saveRawEnvelope(envelope: RawIngestionEnvelope): Promise<void>
  listDeadLetters(): Promise<RawIngestionEnvelope[]>

  getRecordByRef(connectionId: string, ref: ProviderRef): Promise<CanonicalRecord | undefined>
  saveRecord(record: CanonicalRecord): Promise<void>
  listRecords(): Promise<CanonicalRecord[]>

  /** Atomically replaces the workspace's deterministic materialized business graph. */
  replaceBusinessGraphEdges(edges: readonly BusinessGraphEdge[]): Promise<void>
  listBusinessGraphEdges(): Promise<BusinessGraphEdge[]>

  saveInvestigation(investigation: Investigation): Promise<void>
  getInvestigation(investigationId: string): Promise<Investigation | undefined>
  listInvestigations(): Promise<Investigation[]>

  saveAlertRule(rule: AlertRule): Promise<void>
  getAlertRule(ruleId: string): Promise<AlertRule | undefined>
  listAlertRules(): Promise<AlertRule[]>
  saveAlert(alert: AlertInstance): Promise<AlertInstance>
  getAlert(alertId: string): Promise<AlertInstance | undefined>
  listAlerts(): Promise<AlertInstance[]>
  acknowledgeAlert(alertId: string, actorId: string, at: string): Promise<AlertInstance | undefined>
  resolveAlert(alertId: string, actorId: string, at: string): Promise<AlertInstance | undefined>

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

export interface TenantStore {
  createWorkspace(workspace: Workspace): Promise<void>
  /** Creates a workspace and its owner membership as one write. */
  createOwnedWorkspace(workspace: Workspace, ownerUserId: string): Promise<void>
  addMembership(membership: WorkspaceMembership): Promise<void>
  listMemberships(userId: string): Promise<WorkspaceMembership[]>
  listWorkspaceIds(): Promise<string[]>
  /** OAuth callback bridge: consumes one high-entropy state exactly once across workspaces. */
  consumeOAuthTransaction(input: {
    providerKey: string
    stateHash: string
    at: string
  }): Promise<OAuthTransaction | undefined>
  /** Membership is resolved server-side; callers never pass a trusted workspace id alone. */
  forWorkspace(workspaceId: string): Promise<WorkspaceRepository>
}

type WorkspaceData = {
  workspace: Workspace
  connections: Map<string, Connection>
  credentials: Map<string, StoredConnectorCredential>
  mappings: Map<string, MappingProfile[]>
  authority: SourceAuthorityPolicy | undefined
  retentionPolicy: RetentionPolicy | undefined
  linkRules: Map<string, CrossConnectionLinkRule>
  raw: Map<string, RawIngestionEnvelope>
  records: Map<string, CanonicalRecord>
  businessGraphEdges: BusinessGraphEdge[]
  investigations: Map<string, Investigation>
  alertRules: Map<string, AlertRule>
  alerts: Map<string, AlertInstance>
  issues: Map<string, DataQualityIssue>
  audit: AuditEntry[]
  jobs: SyncJob[]
  cursors: Map<string, string | null>
  dashboardLayouts: Map<string, DashboardLayout>
  oauthTransactions: Map<string, OAuthTransaction>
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
  private readonly slotQueues = new Map<string, SerialQueue>()
  private issueSeq = 0

  async createWorkspace(workspace: Workspace): Promise<void> {
    if (this.data.has(workspace.id)) throw new Error(`Workspace ${workspace.id} exists`)
    this.data.set(workspace.id, {
      workspace: clone(workspace),
      connections: new Map(),
      credentials: new Map(),
      mappings: new Map(),
      authority: undefined,
      retentionPolicy: undefined,
      linkRules: new Map(),
      raw: new Map(),
      records: new Map(),
      businessGraphEdges: [],
      investigations: new Map(),
      alertRules: new Map(),
      alerts: new Map(),
      issues: new Map(),
      audit: [],
      jobs: [],
      cursors: new Map(),
      dashboardLayouts: new Map(),
      oauthTransactions: new Map(),
    })
  }

  async createOwnedWorkspace(workspace: Workspace, ownerUserId: string): Promise<void> {
    await this.createWorkspace(workspace)
    this.memberships.push({ workspaceId: workspace.id, userId: ownerUserId, role: 'owner' })
  }

  async addMembership(membership: WorkspaceMembership): Promise<void> {
    this.memberships.push({ ...membership })
  }

  async listMemberships(userId: string): Promise<WorkspaceMembership[]> {
    return this.memberships.filter((m) => m.userId === userId).map((m) => ({ ...m }))
  }

  async listWorkspaceIds(): Promise<string[]> {
    return [...this.data.keys()].sort()
  }

  async consumeOAuthTransaction(input: {
    providerKey: string
    stateHash: string
    at: string
  }): Promise<OAuthTransaction | undefined> {
    for (const data of this.data.values()) {
      const transaction = [...data.oauthTransactions.values()].find(
        (item) =>
          item.providerKey === input.providerKey &&
          item.stateHash === input.stateHash &&
          item.consumedAt === null &&
          item.expiresAt > input.at,
      )
      if (!transaction) continue
      const consumed = { ...transaction, consumedAt: input.at }
      data.oauthTransactions.set(consumed.id, clone(consumed))
      return clone(consumed)
    }
    return undefined
  }

  async forWorkspace(workspaceId: string): Promise<WorkspaceRepository> {
    const d = this.data.get(workspaceId)
    if (!d) throw new Error('Workspace not found')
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
          ...(patch.expectedBusinessSources !== undefined
            ? { expectedBusinessSources: patch.expectedBusinessSources }
            : {}),
        }
        return clone(d.workspace)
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
      saveOAuthTransaction: async (transaction) => {
        if (transaction.workspaceId !== workspaceId)
          throw new Error('Cross-workspace write rejected')
        if (
          [...d.oauthTransactions.values()].some((item) => item.stateHash === transaction.stateHash)
        )
          throw new Error('OAuth state already exists')
        d.oauthTransactions.set(transaction.id, clone(transaction))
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
      createConnectionBundle: ({ connection, credential, audit, mapping, linkRules = [] }) => {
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
            const business = [...d.connections.values()].filter((c) => c.kind === 'business')
            assertBusinessSourceSlotAvailable(
              business.length,
              d.workspace.entitlements.maxBusinessConnections,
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

      getRetentionPolicy: async () => (d.retentionPolicy ? clone(d.retentionPolicy) : undefined),
      saveRetentionPolicy: async (policy) => {
        if (policy.workspaceId !== workspaceId) throw new Error('Cross-workspace write rejected')
        d.retentionPolicy = clone(policy)
      },
      applyRetention: async (at) => {
        const policy =
          d.retentionPolicy ??
          ({
            workspaceId,
            rawEnvelopeDays: 90,
            canonicalRecordDays: 365,
            operationalSignalDays: 90,
            updatedBy: 'system',
            updatedAt: at,
          } satisfies RetentionPolicy)
        const timestamp = Date.parse(at)
        const cutoff = (days: number) => timestamp - days * 86_400_000

        let rawEnvelopesDeleted = 0
        for (const [key, envelope] of d.raw.entries()) {
          if (Date.parse(envelope.receivedAt) < cutoff(policy.rawEnvelopeDays)) {
            d.raw.delete(key)
            rawEnvelopesDeleted += 1
          }
        }

        let canonicalRecordsDeleted = 0
        let operationalSignalsDeleted = 0
        const deletedIds = new Set<string>()
        for (const [id, record] of d.records.entries()) {
          const isOperational = record.canonicalType === 'operational_signal'
          const days = isOperational ? policy.operationalSignalDays : policy.canonicalRecordDays
          if (Date.parse(record.occurredAt) < cutoff(days)) {
            d.records.delete(id)
            deletedIds.add(id)
            if (isOperational) operationalSignalsDeleted += 1
            else canonicalRecordsDeleted += 1
          }
        }
        if (deletedIds.size > 0)
          d.businessGraphEdges = d.businessGraphEdges.filter(
            (edge) => !deletedIds.has(edge.fromRecordId) && !deletedIds.has(edge.toRecordId),
          )

        return {
          workspaceId,
          rawEnvelopesDeleted,
          canonicalRecordsDeleted,
          operationalSignalsDeleted,
          ranAt: at,
        }
      },
      deleteProviderDerivedData: async (at) => {
        const result = {
          workspaceId,
          connectionsDeleted: d.connections.size,
          rawEnvelopesDeleted: d.raw.size,
          canonicalRecordsDeleted: d.records.size,
          investigationsDeleted: d.investigations.size,
          alertsDeleted: d.alerts.size,
          dataQualityIssuesDeleted: d.issues.size,
          completedAt: at,
        }
        d.connections.clear()
        d.credentials.clear()
        d.mappings.clear()
        d.authority = undefined
        d.linkRules.clear()
        d.raw.clear()
        d.records.clear()
        d.businessGraphEdges = []
        d.investigations.clear()
        d.alerts.clear()
        d.issues.clear()
        d.jobs = []
        d.cursors.clear()
        d.oauthTransactions.clear()
        return result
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
      replaceBusinessGraphEdges: async (edges) => {
        if (edges.some((edge) => edge.workspaceId !== workspaceId))
          throw new Error('Cross-workspace write rejected')
        const recordIds = new Set([...d.records.values()].map((record) => record.id))
        const connectionIds = new Set(d.connections.keys())
        if (
          edges.some(
            (edge) =>
              !recordIds.has(edge.fromRecordId) ||
              !recordIds.has(edge.toRecordId) ||
              (edge.sourceConnectionId !== null && !connectionIds.has(edge.sourceConnectionId)),
          )
        )
          throw new Error('Cross-workspace graph edge rejected')
        d.businessGraphEdges = edges.map(clone)
      },
      listBusinessGraphEdges: async () => d.businessGraphEdges.map(clone),
      saveInvestigation: async (investigation) => {
        if (investigation.workspaceId !== workspaceId)
          throw new Error('Cross-workspace write rejected')
        if (d.investigations.has(investigation.id)) throw new Error('Investigation already exists')
        d.investigations.set(investigation.id, clone(investigation))
      },
      getInvestigation: async (id) => {
        const investigation = d.investigations.get(id)
        return investigation ? clone(investigation) : undefined
      },
      listInvestigations: async () =>
        [...d.investigations.values()]
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .map(clone),

      saveAlertRule: async (rule) => {
        if (rule.workspaceId !== workspaceId) throw new Error('Cross-workspace write rejected')
        d.alertRules.set(rule.id, clone(rule))
      },
      getAlertRule: async (id) => {
        const rule = d.alertRules.get(id)
        return rule ? clone(rule) : undefined
      },
      listAlertRules: async () => [...d.alertRules.values()].map(clone),
      saveAlert: async (alert) => {
        if (alert.workspaceId !== workspaceId) throw new Error('Cross-workspace write rejected')
        const existing = d.alerts.get(alert.id)
        if (existing) return clone(existing)
        d.alerts.set(alert.id, clone(alert))
        return clone(alert)
      },
      getAlert: async (id) => {
        const alert = d.alerts.get(id)
        return alert ? clone(alert) : undefined
      },
      listAlerts: async () =>
        [...d.alerts.values()]
          .sort((a, b) => b.lastTriggeredAt.localeCompare(a.lastTriggeredAt))
          .map(clone),
      acknowledgeAlert: async (id, actorId, at) => {
        const alert = d.alerts.get(id)
        if (!alert) return undefined
        const updated = {
          ...alert,
          status: 'acknowledged' as const,
          acknowledgedBy: actorId,
          acknowledgedAt: at,
        }
        d.alerts.set(id, clone(updated))
        return clone(updated)
      },
      resolveAlert: async (id, _actorId, at) => {
        const alert = d.alerts.get(id)
        if (!alert) return undefined
        const updated = { ...alert, status: 'resolved' as const, resolvedAt: at }
        d.alerts.set(id, clone(updated))
        return clone(updated)
      },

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
