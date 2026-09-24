import type { RawIngestionEnvelope } from '@aera/connector-sdk'
import {
  dataQualityIssueKey,
  externalReferenceKey,
  type AuditEntry,
  type CanonicalRecord,
  type Connection,
  type CrossConnectionLinkRule,
  type DataQualityIssue,
  type MappingProfile,
  type ProviderRef,
  type SourceAuthorityPolicy,
  type SyncJob,
  type SyncJobKind,
  type Workspace,
  type WorkspaceMembership,
} from '@aera/domain'

export type DataQualityInput = Omit<
  DataQualityIssue,
  'id' | 'firstSeenAt' | 'lastSeenAt' | 'occurrences' | 'workspaceId'
>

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

  listConnections(): Promise<Connection[]>
  getConnection(connectionId: string): Promise<Connection | undefined>
  saveConnection(connection: Connection): Promise<void>
  removeConnection(connectionId: string): Promise<void>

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

  saveSyncJob(job: SyncJob): Promise<void>
  /** Inserts only if no job with this id exists; returns false when it already existed. */
  insertSyncJob(job: SyncJob): Promise<boolean>
  getSyncJob(jobId: string): Promise<SyncJob | undefined>
  listSyncJobs(connectionId?: string): Promise<SyncJob[]>
  /**
   * Atomically moves due queued/rate-limited jobs to running. Jobs still running since before
   * `staleRunningBefore` are treated as abandoned by a crashed worker and reclaimed.
   */
  claimSyncJobs(limit: number, at: string, staleRunningBefore?: string): Promise<SyncJob[]>
  getCursor(connectionId: string, kind: SyncJobKind): Promise<string | null>
  setCursor(connectionId: string, kind: SyncJobKind, cursor: string | null): Promise<void>
}

export interface TenantStore {
  createWorkspace(workspace: Workspace): Promise<void>
  addMembership(membership: WorkspaceMembership): Promise<void>
  listMemberships(userId: string): Promise<WorkspaceMembership[]>
  listWorkspaceIds(): Promise<string[]>
  /** Membership is resolved server-side; callers never pass a trusted workspace id alone. */
  forWorkspace(workspaceId: string): Promise<WorkspaceRepository>
}

type WorkspaceData = {
  workspace: Workspace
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
}

const clone = <T>(value: T): T => structuredClone(value)

export class MemoryTenantStore implements TenantStore {
  private readonly data = new Map<string, WorkspaceData>()
  private readonly memberships: WorkspaceMembership[] = []
  private issueSeq = 0

  async createWorkspace(workspace: Workspace): Promise<void> {
    if (this.data.has(workspace.id)) throw new Error(`Workspace ${workspace.id} exists`)
    this.data.set(workspace.id, {
      workspace: clone(workspace),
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
    })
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

  async forWorkspace(workspaceId: string): Promise<WorkspaceRepository> {
    const d = this.data.get(workspaceId)
    if (!d) throw new Error('Workspace not found')
    const nextIssueId = () => `dq_${(this.issueSeq += 1)}`

    return {
      workspaceId,
      getWorkspace: async () => clone(d.workspace),

      listConnections: async () =>
        [...d.connections.values()].sort((a, b) => a.position - b.position).map(clone),
      getConnection: async (id) =>
        d.connections.has(id) ? clone(d.connections.get(id)!) : undefined,
      saveConnection: async (connection) => {
        if (connection.workspaceId !== workspaceId)
          throw new Error('Cross-workspace write rejected')
        d.connections.set(connection.id, clone(connection))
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
        const index = d.jobs.findIndex((j) => j.id === job.id)
        if (index === -1) d.jobs.push(clone(job))
        else d.jobs[index] = clone(job)
      },
      insertSyncJob: async (job) => {
        if (job.workspaceId !== workspaceId) throw new Error('Cross-workspace write rejected')
        if (d.jobs.some((j) => j.id === job.id)) return false
        d.jobs.push(clone(job))
        return true
      },
      getSyncJob: async (jobId) => {
        const job = d.jobs.find((j) => j.id === jobId)
        return job ? clone(job) : undefined
      },
      listSyncJobs: async (connectionId) =>
        d.jobs.filter((j) => !connectionId || j.connectionId === connectionId).map(clone),
      claimSyncJobs: async (limit, at, staleRunningBefore) => {
        if (limit <= 0) return []
        const due = d.jobs
          .filter(
            (j) =>
              ((j.state === 'queued' || j.state === 'rate_limited') &&
                (j.nextRetryAt === null || j.nextRetryAt <= at)) ||
              (staleRunningBefore !== undefined &&
                j.state === 'running' &&
                j.startedAt <= staleRunningBefore),
          )
          .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
          .slice(0, limit)
        for (const job of due) {
          job.state = 'running'
          job.startedAt = at
        }
        return due.map(clone)
      },
      getCursor: async (connectionId, kind) => d.cursors.get(`${connectionId}:${kind}`) ?? null,
      setCursor: async (connectionId, kind, cursor) => {
        d.cursors.set(`${connectionId}:${kind}`, cursor)
      },
    }
  }
}
