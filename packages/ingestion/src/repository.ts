import { randomUUID } from 'node:crypto'
import { createMemorySales } from './sales-memory'
import {
  emptyLifecycleMemory,
  memoryLifecycle,
  type CustomerLifecycleRepository,
  type LifecycleMemory,
} from './customer-lifecycle'
import type { RawIngestionEnvelope } from '@aera/connector-sdk'
import {
  assertBusinessSourceSlotAvailable,
  CANONICAL_TYPES,
  dataQualityIssueKey,
  EntitlementError,
  externalReferenceKey,
  nextBusinessConnectionPosition,
  occupiesSourceSlot,
  type AuditEntry,
  type CanonicalRecord,
  type CanonicalType,
  type OutcomeState,
  type ClientRiskRules,
  type Connection,
  type CrossConnectionLinkRule,
  type PaymentDecision,
  type AnalyticsAnnotation,
  type SavedChart,
  type DealCyclePolicy,
  type MailSlaPolicy,
  type StaleDealPolicy,
  type ConnectAttempt,
  type ConnectAttemptState,
  canTransitionAttempt,
  canAnnotateRetryableAttempt,
  type AnalyticsView,
  type DashboardLayout,
  type DataQualityIssue,
  type MappingProfile,
  type ProviderRef,
  type SalesDocument,
  type SalesWriter,
  type SourceAuthorityPolicy,
  type SyncJob,
  type SyncJobKind,
  type SyncJobState,
  commitWork,
  emptyWorkState,
  WorkEngine,
  type Workspace,
  type WorkspaceMembership,
  type WorkGateway,
  type WorkState,
  type WorkspaceMembershipInput,
  publicContentOf,
  type PublicContent,
  type WorkspaceIndustry,
  type WorkspaceReportingPeriod,
} from '@aera/domain'
import {
  emptyPlatformState,
  platformMemoryMethods,
  type PlatformRepository,
  type PlatformState,
} from './platform-repository'

/** Job states that still represent outstanding work for a connection. */

export type StoredDealCyclePolicy = {
  policy: DealCyclePolicy
  updatedBy: string
  updatedAt: string
}

export type StoredMailSlaPolicy = {
  policy: MailSlaPolicy
  updatedBy: string
  updatedAt: string
}

export type StoredStaleDealPolicy = {
  policy: StaleDealPolicy
  updatedBy: string
  updatedAt: string
}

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
export type ConnectionPause = { connectionId: string; pausedBy: string; pausedAt: string }

export class ConnectionPausedError extends Error {
  readonly code = 'CONNECTION_PAUSED'
  constructor(readonly connectionId: string) {
    super('The connection is paused')
    this.name = 'ConnectionPausedError'
  }
}

export class ActiveSyncJobExistsError extends Error {
  constructor(readonly existingJobId: string) {
    super('An active sync job already exists for this connection and kind')
    this.name = 'ActiveSyncJobExistsError'
  }
}

export type ConnectionUpdateErrorCode =
  'CONNECTION_NOT_FOUND' | 'IMMUTABLE_CONNECTION_FIELD' | 'CONNECTION_DISCONNECTED'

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
  // Removal releases the commercial slot. A stale sync must never reclaim it after another
  // source has taken that slot; a fresh connection requires the atomic creation authority.
  if (existing.health.status === 'disconnected' && next.health.status !== 'disconnected') {
    throw new ConnectionUpdateError(
      'CONNECTION_DISCONNECTED',
      'Removed connection cannot be reactivated',
    )
  }
  const immutable: Array<
    keyof Pick<
      Connection,
      'id' | 'workspaceId' | 'kind' | 'providerKey' | 'createdAt' | 'sourceIdentity'
    >
  > = ['id', 'workspaceId', 'kind', 'providerKey', 'createdAt', 'sourceIdentity']
  for (const field of immutable) {
    if (existing[field] !== next[field]) {
      throw new ConnectionUpdateError(
        'IMMUTABLE_CONNECTION_FIELD',
        `Connection field "${field}" is immutable`,
      )
    }
  }
  // A payment-only source holds no plan slot. Editing it into a CRM-like source would take a
  // slot without the atomic creation check, so that must be a new connection instead.
  if (
    next.health.status !== 'disconnected' &&
    !occupiesSourceSlot(existing) &&
    occupiesSourceSlot(next)
  )
    throw new EntitlementError('A payment-only source cannot take a business source slot')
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
  /** null clears the choice. */
  industry?: WorkspaceIndustry | null
  /** null clears the choice. */
  reportingPeriod?: WorkspaceReportingPeriod | null
  /** null restores the default. */
  reconciliationThresholdPercent?: number | null
  /** `all` or a connection id; null restores the default. */
  mainRevenueSource?: string | null
  /** Full replacement of CAC targets keyed by deterministic attribution channel. */
  cacChannelPlans?: Record<string, number>
  /** null restores default churn-risk rules; an object stores the resolved workspace rules. */
  clientRiskRules?: Partial<ClientRiskRules> | null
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

/** Only encrypted server-side Airtable OAuth selection data enters the store. */
export type SealedAirtableSelection = {
  selectionHash: string
  workspaceId: string
  userId: string
  sealed: StoredConnectorCredential
  version: number
  expiresAt: string
  createdAt: string
  reservationKey: string | null
  reservedUntil: string | null
}

/**
 * All tenant data access goes through a repository bound to one workspace (blueprint §57).
 * There is deliberately no API that accepts a workspace id per call.
 */
export type OAuthStateConsumption = {
  nonceHash: string
  userId: string
  provider: string
  expiresAt: string
  consumedAt: string
}

/** Reject malformed/expired claims before either store writes anything. */
export function validOAuthStateConsumption(input: OAuthStateConsumption): boolean {
  const expires = Date.parse(input.expiresAt)
  const consumed = Date.parse(input.consumedAt)
  return (
    /^[a-f0-9]{64}$/.test(input.nonceHash) &&
    /^[a-z0-9][a-z0-9_-]{0,47}$/.test(input.provider) &&
    input.userId.length > 0 &&
    input.userId.length <= 128 &&
    Number.isFinite(expires) &&
    Number.isFinite(consumed) &&
    expires > consumed
  )
}

/**
 * Durable, server-owned COUNT-only canonical read plane. Never returns labels,
 * provider identifiers, raw records, money or personal fields.
 */
export const MAX_CANONICAL_AGGREGATE_SOURCES = 50
export type CanonicalCountQuery = {
  connectionIds: string[]
  from: string
  to: string
  canonicalType?: CanonicalType
}
export type CanonicalCountGroup = {
  connectionId: string
  canonicalType: CanonicalType
  state: OutcomeState | null
  observedRecords: number
}

/** All-time active canonical group counts, suitable for source-coverage labels.
 * Does not expose raw rows, provider identifiers, attributes or customer data. */
export type StoredCanonicalCountGroup = Pick<
  CanonicalCountGroup,
  'connectionId' | 'canonicalType' | 'observedRecords'
>

export function validateCanonicalCountQuery(query: CanonicalCountQuery): void {
  const ids = query.connectionIds
  if (
    !Array.isArray(ids) ||
    ids.length < 1 ||
    ids.length > MAX_CANONICAL_AGGREGATE_SOURCES ||
    new Set(ids).size !== ids.length ||
    ids.some((id) => typeof id !== 'string' || id.length > 128 || id.length === 0)
  )
    throw new Error('Invalid canonical count source scope')
  const validTime = (value: string) =>
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value))
  if (
    !validTime(query.from) ||
    !validTime(query.to) ||
    Date.parse(query.from) >= Date.parse(query.to) ||
    Date.parse(query.to) - Date.parse(query.from) > 366 * 86_400_000
  )
    throw new Error('Invalid canonical count time scope')
  if (query.canonicalType && !(CANONICAL_TYPES as readonly string[]).includes(query.canonicalType))
    throw new Error('Invalid canonical count entity type')
}

/**
 * Shared, source-agnostic, PII-free event timeline. Storage implementations
 * MUST select only these columns (not raw canonical records/identifiers).
 * Ordered DESC by (occurredAt, id) for deterministic keyset pagination.
 */
export const MAX_CANONICAL_TIMELINE_ROWS = 50
export type CanonicalTimelineQuery = CanonicalCountQuery & {
  limit: number
  beforeOccurredAt?: string
  beforeId?: string
}
export type CanonicalTimelineRow = {
  id: string
  connectionId: string
  canonicalType: CanonicalType
  state: OutcomeState | null
  occurredAt: string
  updatedAt: string
}
export type CanonicalTimelinePage = {
  rows: CanonicalTimelineRow[]
  hasMore: boolean
}

/** Fail closed at both SQL and in-memory storage boundaries. */
export function validateCanonicalTimelineQuery(query: CanonicalTimelineQuery): void {
  validateCanonicalCountQuery(query)
  if (
    !Number.isInteger(query.limit) ||
    query.limit < 1 ||
    query.limit > MAX_CANONICAL_TIMELINE_ROWS
  )
    throw new Error('Invalid canonical timeline page size')
  const hasTime = query.beforeOccurredAt !== undefined
  const hasId = query.beforeId !== undefined
  if (hasTime !== hasId) throw new Error('Incomplete canonical timeline cursor')
  if (hasTime) {
    const cursor = query.beforeOccurredAt!
    if (
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(cursor) ||
      !Number.isFinite(Date.parse(cursor)) ||
      Date.parse(cursor) < Date.parse(query.from) ||
      Date.parse(cursor) >= Date.parse(query.to) ||
      query.beforeId!.length > 256 ||
      query.beforeId!.length < 1 ||
      Array.from(query.beforeId!).some(
        (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
      )
    )
      throw new Error('Invalid canonical timeline cursor')
  }
}

export type WorkspaceDocument = {
  workspaceId: string
  collection: string
  id: string
  doc: Record<string, unknown>
  createdAt: string
  updatedAt: string
}

export interface WorkspaceRepository extends PlatformRepository {
  readonly workspaceId: string
  getWorkspace(): Promise<Workspace>
  /** Only display name and planning settings; entitlements and demo flag are immutable here. */
  updateWorkspace(patch: WorkspaceSettingsPatch): Promise<Workspace>

  getDashboardLayout(userId: string, dashboardId: string): Promise<DashboardLayout | undefined>
  saveDashboardLayout(userId: string, layout: DashboardLayout): Promise<DashboardLayout>
  readonly customerLifecycle: CustomerLifecycleRepository

  listConnections(): Promise<Connection[]>
  getConnection(connectionId: string): Promise<Connection | undefined>
  /**
   * Update-only. Rejects if the id is missing in this workspace (`CONNECTION_NOT_FOUND`).
   * Never inserts a connection and never changes id, workspaceId, kind, providerKey, or
   * createdAt (`IMMUTABLE_CONNECTION_FIELD`). New connections go through createConnectionBundle.
   */
  saveConnection(connection: Connection): Promise<void>
  /**
   * Atomically update an existing connection's configuration and its already-encrypted
   * credential. Both writes succeed together or neither becomes visible.
   */
  saveConnectionWithCredential(
    connection: Connection,
    seal: (previous: StoredConnectorCredential) => StoredConnectorCredential,
  ): Promise<void>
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
  /**
   * Runs `fn` holding this connection's credential lock, shared by every API and worker process,
   * so a rotating OAuth refresh token is spent once. Not reentrant.
   */
  withCredentialLock<T>(connectionId: string, fn: () => Promise<T>): Promise<T>
  /**
   * Global per-Airtable-base request gate, shared across workspaces and worker
   * processes (PostgreSQL advisory lock), including the provider's 429 cooldown.
   * Only invoke with a syntactically validated Airtable base ID.
   */
  withAirtableRequestGate<T extends { status: number }>(
    baseId: string,
    send: () => Promise<T>,
  ): Promise<T>
  /**
   * Distributed read-only provider cadence. `scopeHash` is a SHA-256 fingerprint
   * of provider+credential (not a token or workspace identifier). PostgreSQL
   * fences HTTP dispatch across API/worker; only a short row-lock transaction
   * touches the DB, never an upstream network call.
   */
  withScopedProviderRequestGate<T extends { status: number }>(
    scopeHash: string,
    intervalMs: number,
    send: () => Promise<T>,
  ): Promise<T>
  /** Atomic, durable one-time OAuth callback acceptance in this workspace. No token is stored. */
  consumeOAuthState(input: OAuthStateConsumption): Promise<boolean>

  getMapping(connectionId: string): Promise<MappingProfile | undefined>
  listMappingVersions(connectionId: string): Promise<MappingProfile[]>
  saveMapping(profile: MappingProfile): Promise<void>

  getAuthority(): Promise<SourceAuthorityPolicy | undefined>
  saveAuthority(policy: SourceAuthorityPolicy): Promise<void>

  /** Optional connection scope is evaluated in SQL for source detail; no argument returns all. */
  listLinkRules(fromConnectionId?: string): Promise<CrossConnectionLinkRule[]>
  saveLinkRule(rule: CrossConnectionLinkRule): Promise<void>

  /** People's answers on the payment check; one per payment, replaced on a new answer. */
  listPaymentDecisions(): Promise<PaymentDecision[]>
  savePaymentDecision(decision: PaymentDecision): Promise<void>
  /** Returns false when the payment had no decision. */
  deletePaymentDecision(paymentId: string): Promise<boolean>

  hasRawEnvelope(deduplicationKey: string): Promise<boolean>
  /** Atomic, tenant-scoped claim of an already failed snapshot. A dead-letter is never
   * automatically retried, and a pending claim needs a 30-minute stale lease to reclaim. */
  claimFailedRawEnvelope(
    deduplicationKey: string,
    at: string,
    maxAttempts: number,
    expectedPayloadHash: string,
  ): Promise<RawIngestionEnvelope | undefined>
  /** Failed or dead-lettered rows must remain visible after a later HTTP-success sync. */
  hasUnprocessedRawEnvelopes(connectionId: string, mappingVersion: number | null): Promise<boolean>
  saveRawEnvelope(envelope: RawIngestionEnvelope): Promise<void>
  listDeadLetters(): Promise<RawIngestionEnvelope[]>

  getRecordByRef(connectionId: string, ref: ProviderRef): Promise<CanonicalRecord | undefined>
  saveRecord(record: CanonicalRecord): Promise<void>
  listRecords(): Promise<CanonicalRecord[]>
  /** Tenant/source-scoped all-time active canonical row COUNT; no PII materialization. */
  countActiveCanonicalRecords(connectionId: string): Promise<number>
  /** Bounded source-id selection; all-time, tenant-scoped, count-only groups. */
  aggregateStoredCanonicalRows(
    connectionIds: readonly string[],
  ): Promise<StoredCanonicalCountGroup[]>
  /** Mapping impact only needs a deduplicated count. A status change maps to one
   * source resource and native status; a field change affects the entire resource.
   * Historical deleted rows are included to match the original impact semantics. */
  countMappingImpactRecords(
    connectionId: string,
    filter: {
      fieldResources: readonly string[]
      statuses: Readonly<Record<string, readonly string[]>>
    },
  ): Promise<number>
  /** Tenant/source-scoped all-time canonical product-card COUNT only. No PII rows. */
  countStoredProductCards(connectionId: string): Promise<number>
  /**
   * Count-only, database-scoped aggregate. Implementations MUST apply tenant,
   * connection, canonical type and time predicates before grouping; the Ask
   * caller never needs plaintext canonical rows to answer record counts.
   */
  aggregateCanonicalRecords(query: CanonicalCountQuery): Promise<CanonicalCountGroup[]>
  /** A PII-free, DB-scoped event page; never return full CanonicalRecord objects. */
  listCanonicalTimeline(query: CanonicalTimelineQuery): Promise<CanonicalTimelinePage>

  upsertDataQualityIssue(issue: DataQualityInput, at: string): Promise<DataQualityIssue>
  /** Optional source scope; workspace boundary is always applied by the repository. */
  listDataQualityIssues(connectionId?: string): Promise<DataQualityIssue[]>
  clearDataQualityIssues(predicate: (issue: DataQualityIssue) => boolean): Promise<void>

  listAnalyticsViews(): Promise<AnalyticsView[]>
  getAnalyticsView(id: string): Promise<AnalyticsView | undefined>
  insertAnalyticsView(view: AnalyticsView): Promise<AnalyticsView>
  /**
   * Replaces a view when `expectedVersion` matches. Returns `conflict` when another write won,
   * `missing` when the id is not in this workspace.
   */
  replaceAnalyticsView(
    view: AnalyticsView,
    expectedVersion: number,
  ): Promise<AnalyticsView | 'conflict' | 'missing'>
  deleteAnalyticsView(id: string): Promise<boolean>
  listAnalyticsAnnotations(): Promise<AnalyticsAnnotation[]>
  insertAnalyticsAnnotation(annotation: AnalyticsAnnotation): Promise<void>
  deleteAnalyticsAnnotation(id: string): Promise<boolean>

  /** Saved chart specs («Сохранить в дашборд»). Immutable: no update, only insert and delete. */
  listSavedCharts(): Promise<SavedChart[]>
  getSavedChart(id: string): Promise<SavedChart | undefined>
  insertSavedChart(chart: SavedChart): Promise<void>
  deleteSavedChart(id: string): Promise<boolean>

  /**
   * Small workspace documents for product features (signal suppressions, imported plans, call
   * scripts, follow-ups, onboarding dialog state). The API validates each collection's shape;
   * the store only keeps JSON by (collection, id). Never holds secrets.
   */
  listWorkspaceDocuments(collection: string): Promise<WorkspaceDocument[]>
  getWorkspaceDocument(collection: string, id: string): Promise<WorkspaceDocument | undefined>
  putWorkspaceDocument(document: WorkspaceDocument): Promise<void>
  deleteWorkspaceDocument(collection: string, id: string): Promise<boolean>

  /**
   * Smart Connect attempt (ТЗ §10.1). Creation is idempotent per actor and key: a repeated create
   * returns the existing attempt with `created: false` and never a second one.
   */
  createConnectAttempt(
    attempt: ConnectAttempt,
  ): Promise<{ attempt: ConnectAttempt; created: boolean }>
  getConnectAttempt(id: string): Promise<ConnectAttempt | undefined>
  /** At most ten newest attempts created by this actor in the current workspace. */
  listConnectAttempts(actorId: string): Promise<ConnectAttempt[]>
  /**
   * Moves a non-terminal attempt to `state` when the transition is allowed; returns the updated
   * attempt, or undefined when it was already terminal or the move is not allowed.
   */
  transitionConnectAttempt(
    id: string,
    change: {
      state: ConnectAttemptState
      at: string
      failureCode?: string | null
      connectionId?: string | null
    },
  ): Promise<ConnectAttempt | undefined>
  /** Paused connections get no new sync jobs; their data stays readable (ТЗ FR-010). */
  getConnectionPause(connectionId: string): Promise<ConnectionPause | undefined>
  setConnectionPause(pause: ConnectionPause): Promise<void>
  clearConnectionPause(connectionId: string): Promise<boolean>
  listConnectionPauses(): Promise<ConnectionPause[]>

  /** Stale-deal thresholds (R04); undefined until the owner saves one, then the default applies. */
  getStaleDealPolicy(): Promise<StoredStaleDealPolicy | undefined>
  setStaleDealPolicy(policy: StoredStaleDealPolicy): Promise<void>
  /** E-mail reply SLA (R05); undefined until the owner saves one, then the default applies. */
  getMailSlaPolicy(): Promise<StoredMailSlaPolicy | undefined>
  /** «Цикл сделки» stage pairs (#364); undefined until saved, then creation → won applies. */
  getDealCyclePolicy(): Promise<StoredDealCyclePolicy | undefined>
  setDealCyclePolicy(policy: StoredDealCyclePolicy): Promise<void>
  setMailSlaPolicy(policy: StoredMailSlaPolicy): Promise<void>

  appendAudit(entry: Omit<AuditEntry, 'workspaceId'>): Promise<void>
  /** Target-specific source detail avoids loading the entire workspace audit log. */
  listAudit(target?: Pick<AuditEntry, 'targetType' | 'targetId'>): Promise<AuditEntry[]>
  /** Bounded source-detail projection: oldest creator + newest valid OAuth grant.
   * Neither full audit history nor opaque details are returned to the route. */
  getConnectionAuditSummary(connectionId: string): Promise<{
    createdBy: string | null
    grantedScopes: string | null
  }>
  /** Security/admin feed returns only display-safe columns, never opaque audit details. */
  listAuditPage(
    actions: readonly AuditEntry['action'][],
    limit: number,
    offset: number,
  ): Promise<{ entries: Array<Pick<AuditEntry, 'id' | 'actorId' | 'action' | 'targetType' | 'targetId' | 'at'>>; total: number }>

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
  /** Bounded, tenant-scoped descending history for source detail and paginated UI. */
  listSyncJobsPage(connectionId: string, limit: number, offset: number): Promise<{ jobs: SyncJob[]; total: number }>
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
  /**
   * Runs a sales mutation and its audit insert without interleaving another sales write
   * for this workspace. The writer cannot see another workspace's rows.
   */
  runSales<T>(
    fn: (
      writer: SalesWriter,
      audit: (entry: Omit<AuditEntry, 'workspaceId'>) => Promise<void>,
    ) => Promise<T>,
  ): Promise<T>
  /** Tasks, notes, imports and the other Major 4 records for this workspace only. */
  work(): WorkGateway
}

export interface TenantStore {
  /** Hashed random selection IDs only; plaintext OAuth secrets are AES-GCM sealed. */
  createAirtableSelection(row: SealedAirtableSelection, now: Date): Promise<boolean>
  /** Actor-filtered lookup; never resolves another user's selection. */
  getAirtableSelection(
    selectionHash: string,
    userId: string,
    now: Date,
  ): Promise<SealedAirtableSelection | null>
  /** Optimistic metadata update, rejected while any live reservation exists. */
  updateAirtableSelection(
    selectionHash: string,
    userId: string,
    expectedVersion: number,
    sealed: StoredConnectorCredential,
    now: Date,
  ): Promise<boolean>
  /** Exclusive, crash-recoverable lease across API instances; no DB transaction spans HTTP. */
  claimAirtableSelection(
    selectionHash: string,
    userId: string,
    reservationKey: string,
    reservedUntil: Date,
    now: Date,
  ): Promise<SealedAirtableSelection | null>
  /** Renew a live owner lease while a long 20-table batch is still active. */
  renewAirtableSelection(
    selectionHash: string,
    userId: string,
    reservationKey: string,
    reservedUntil: Date,
    now: Date,
  ): Promise<boolean>
  /** Fenced release or terminal consume; stale workers cannot affect newer leases. */
  finishAirtableSelection(
    selectionHash: string,
    userId: string,
    reservationKey: string,
    consume: boolean,
    progressExpiresAt?: Date,
  ): Promise<boolean>

  createWorkspace(workspace: Workspace): Promise<void>
  /** Creates a workspace and its owner membership as one write. */
  createOwnedWorkspace(workspace: Workspace, ownerUserId: string): Promise<void>
  addMembership(membership: WorkspaceMembershipInput): Promise<void>
  listMemberships(userId: string): Promise<WorkspaceMembership[]>
  listWorkspaceIds(): Promise<string[]>
  /** Membership is resolved server-side; callers never pass a trusted workspace id alone. */
  forWorkspace(workspaceId: string): Promise<WorkspaceRepository>
  /** Resolves a customer portal token without accepting a caller-supplied workspace id. */
  findLifecyclePortal(
    tokenHash: string,
  ): Promise<{ workspaceId: string; customerId: string; expiresAt: string } | undefined>
  findPublishedContent(slug: string): Promise<PublicContent | null>
}

type WorkspaceData = {
  workspace: Workspace
  connections: Map<string, Connection>
  credentials: Map<string, StoredConnectorCredential>
  mappings: Map<string, MappingProfile[]>
  authority: SourceAuthorityPolicy | undefined
  linkRules: Map<string, CrossConnectionLinkRule>
  paymentDecisions: Map<string, PaymentDecision>
  raw: Map<string, RawIngestionEnvelope>
  records: Map<string, CanonicalRecord>
  issues: Map<string, DataQualityIssue>
  audit: AuditEntry[]
  jobs: SyncJob[]
  cursors: Map<string, string | null>
  dashboardLayouts: Map<string, DashboardLayout>
  sales: Map<string, SalesDocument>
  oauthStateConsumptions: Map<string, OAuthStateConsumption>
  analyticsViews: Map<string, AnalyticsView>
  analyticsAnnotations: Map<string, AnalyticsAnnotation>
  savedCharts: Map<string, SavedChart>
  workspaceDocuments: Map<string, WorkspaceDocument>
  staleDealPolicy?: StoredStaleDealPolicy
  mailSlaPolicy?: StoredMailSlaPolicy
  dealCyclePolicy?: StoredDealCyclePolicy
  connectAttempts: Map<string, ConnectAttempt>
  connectionPauses: Map<string, ConnectionPause>
  lifecycle: LifecycleMemory
  platform: PlatformState
  work: WorkState
}

const clone = <T>(value: T): T => structuredClone(value)
const workContext = () => ({ now: new Date().toISOString(), id: () => `wrk_${randomUUID()}` })

const memoryCredentialLocks = new Map<string, Promise<unknown>>()

/** One-process stand-in for the database advisory lock: callers for a key run one at a time. */
async function memoryCredentialLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = memoryCredentialLocks.get(key) ?? Promise.resolve()
  const run = previous.then(fn, fn)
  const tail = run.catch(() => undefined)
  memoryCredentialLocks.set(key, tail)
  try {
    return await run
  } finally {
    if (memoryCredentialLocks.get(key) === tail) memoryCredentialLocks.delete(key)
  }
}

function clearAnalyticsViewDefaults(data: WorkspaceData, view: AnalyticsView): void {
  if (!view.isDefault) return
  for (const [id, existing] of data.analyticsViews) {
    if (id === view.id || !existing.isDefault) continue
    const sameScope =
      view.visibility === 'personal'
        ? existing.visibility === 'personal' && existing.ownerUserId === view.ownerUserId
        : existing.visibility === 'shared'
    if (sameScope) data.analyticsViews.set(id, { ...existing, isDefault: false })
  }
}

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
  private readonly airtableSelections = new Map<string, SealedAirtableSelection>()
  private readonly data = new Map<string, WorkspaceData>()
  private readonly memberships: WorkspaceMembership[] = []
  private readonly slotQueues = new Map<string, SerialQueue>()
  private issueSeq = 0

  async createAirtableSelection(row: SealedAirtableSelection, now: Date): Promise<boolean> {
    for (const [key, value] of this.airtableSelections)
      if (
        Date.parse(value.expiresAt) <= now.getTime() &&
        (!value.reservationKey || !value.reservedUntil ||
          Date.parse(value.reservedUntil) <= now.getTime())
      ) this.airtableSelections.delete(key)
    if (this.airtableSelections.size >= 128 || this.airtableSelections.has(row.selectionHash))
      return false
    this.airtableSelections.set(row.selectionHash, clone(row))
    return true
  }

  async getAirtableSelection(selectionHash: string, userId: string, now: Date) {
    const row = this.airtableSelections.get(selectionHash)
    return row && row.userId === userId && Date.parse(row.expiresAt) > now.getTime()
      ? clone(row)
      : null
  }

  async updateAirtableSelection(
    selectionHash: string,
    userId: string,
    expectedVersion: number,
    sealed: StoredConnectorCredential,
    now: Date,
  ) {
    // No await between the current version read and mutation. Otherwise two
    // concurrent Memory callers could both pass CAS and lose metadata.
    const row = this.airtableSelections.get(selectionHash)
    if (!row || row.userId !== userId ||
        Date.parse(row.expiresAt) <= now.getTime() ||
        row.version !== expectedVersion ||
        (row.reservationKey && Date.parse(row.reservedUntil!) > now.getTime())) return false
    row.sealed = clone(sealed)
    row.version += 1
    this.airtableSelections.set(selectionHash, row)
    return true
  }

  async claimAirtableSelection(
    selectionHash: string,
    userId: string,
    reservationKey: string,
    reservedUntil: Date,
    now: Date,
  ) {
    // Claim and assignment are one synchronous critical section, matching a
    // PostgreSQL compare-and-set UPDATE; never await between checking and owning.
    const row = this.airtableSelections.get(selectionHash)
    if (!row || row.userId !== userId ||
        Date.parse(row.expiresAt) <= now.getTime() ||
        (row.reservationKey && Date.parse(row.reservedUntil!) > now.getTime()))
      return null
    row.reservationKey = reservationKey
    row.reservedUntil = reservedUntil.toISOString()
    this.airtableSelections.set(selectionHash, row)
    return clone(row)
  }

  async renewAirtableSelection(
    selectionHash: string,
    userId: string,
    reservationKey: string,
    reservedUntil: Date,
    now: Date,
  ) {
    const row = this.airtableSelections.get(selectionHash)
    if (!row || row.userId !== userId ||
        row.reservationKey !== reservationKey ||
        !row.reservedUntil || Date.parse(row.reservedUntil) <= now.getTime())
      return false
    row.reservedUntil = new Date(Math.max(
      Date.parse(row.reservedUntil), reservedUntil.getTime(),
    )).toISOString()
    this.airtableSelections.set(selectionHash, row)
    return true
  }

  async finishAirtableSelection(
    selectionHash: string,
    userId: string,
    reservationKey: string,
    consume: boolean,
    progressExpiresAt?: Date,
  ) {
    const row = this.airtableSelections.get(selectionHash)
    if (!row || row.userId !== userId || row.reservationKey !== reservationKey)
      return false
    if (consume) this.airtableSelections.delete(selectionHash)
    else {
      if (progressExpiresAt && Number.isFinite(progressExpiresAt.getTime()))
        row.expiresAt = new Date(Math.max(
          Date.parse(row.expiresAt), progressExpiresAt.getTime(),
        )).toISOString()
      row.reservationKey = null
      row.reservedUntil = null
      this.airtableSelections.set(selectionHash, row)
    }
    return true
  }

  async createWorkspace(workspace: Workspace): Promise<void> {
    if (this.data.has(workspace.id)) throw new Error(`Workspace ${workspace.id} exists`)
    this.data.set(workspace.id, {
      workspace: clone({ ...workspace, status: workspace.status ?? 'active' }),
      connections: new Map(),
      credentials: new Map(),
      mappings: new Map(),
      authority: undefined,
      linkRules: new Map(),
      paymentDecisions: new Map(),
      raw: new Map(),
      records: new Map(),
      issues: new Map(),
      audit: [],
      jobs: [],
      cursors: new Map(),
      dashboardLayouts: new Map(),
      sales: new Map(),
      oauthStateConsumptions: new Map(),
      analyticsViews: new Map(),
      analyticsAnnotations: new Map(),
      savedCharts: new Map(),
      workspaceDocuments: new Map(),
      connectAttempts: new Map(),
      connectionPauses: new Map(),
      lifecycle: emptyLifecycleMemory(),
      platform: emptyPlatformState(),
      work: emptyWorkState(),
    })
  }

  async findPublishedContent(slug: string): Promise<PublicContent | null> {
    for (const data of this.data.values()) {
      const entry = [...data.platform.content.values()].find((item) => item.slug === slug)
      const published = entry ? publicContentOf(entry) : null
      if (published) return published
    }
    return null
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

  async listWorkspaceIds(): Promise<string[]> {
    return [...this.data.keys()].sort()
  }

  async findLifecyclePortal(tokenHash: string) {
    for (const [workspaceId, data] of this.data) {
      const grant = data.lifecycle.portals.find((item) => item.tokenHash === tokenHash)
      if (grant) return { workspaceId, customerId: grant.customerId, expiresAt: grant.expiresAt }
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
          ...(patch.industry ? { industry: patch.industry } : {}),
          ...(patch.reportingPeriod ? { reportingPeriod: patch.reportingPeriod } : {}),
          ...(typeof patch.reconciliationThresholdPercent === 'number'
            ? { reconciliationThresholdPercent: patch.reconciliationThresholdPercent }
            : {}),
          ...(typeof patch.mainRevenueSource === 'string'
            ? { mainRevenueSource: patch.mainRevenueSource }
            : {}),
          ...(patch.cacChannelPlans !== undefined
            ? { cacChannelPlans: clone(patch.cacChannelPlans) }
            : {}),
          ...(patch.clientRiskRules !== undefined && patch.clientRiskRules !== null
            ? { clientRiskRules: clone(patch.clientRiskRules) }
            : {}),
        }
        if (patch.industry === null) delete d.workspace.industry
        if (patch.reportingPeriod === null) delete d.workspace.reportingPeriod
        if (patch.reconciliationThresholdPercent === null)
          delete d.workspace.reconciliationThresholdPercent
        if (patch.mainRevenueSource === null) delete d.workspace.mainRevenueSource
        if (patch.clientRiskRules === null) delete d.workspace.clientRiskRules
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
      customerLifecycle: memoryLifecycle(d.lifecycle),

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
            ...(existing.sourceIdentity !== undefined
              ? { sourceIdentity: existing.sourceIdentity }
              : {}),
            createdAt: existing.createdAt,
          }),
        )
      },
      saveConnectionWithCredential: (connection, seal) =>
        memoryCredentialLock(`${workspaceId}:${connection.id}`, () =>
          slotQueue.enqueue(async () => {
            if (connection.workspaceId !== workspaceId)
              throw new Error('Cross-workspace write rejected')
            const existing = d.connections.get(connection.id)
            const previous = d.credentials.get(connection.id)
            if (!existing || !previous)
              throw new Error('Existing connection and credential required')
            assertConnectionUpdateAllowed(existing, connection)
            const credential = seal(clone(previous))
            if (
              credential.workspaceId !== workspaceId ||
              credential.connectionId !== existing.id ||
              credential.providerKey !== existing.providerKey
            )
              throw new Error('Credential does not belong to the connection')
            // No writes before all validation and in-memory encryption complete.
            d.connections.set(existing.id, clone(connection))
            d.credentials.set(credential.connectionId, clone(credential))
          }),
        ),
      createConnectionBundle: ({ connection, credential, audit, mapping, linkRules = [] }) => {
        const write = async () => {
          if (connection.workspaceId !== workspaceId)
            throw new Error('Cross-workspace write rejected')
          if (credential.workspaceId !== workspaceId)
            throw new Error('Cross-workspace write rejected')
          if (connection.providerKey !== credential.providerKey)
            throw new Error('Credential providerKey does not match the connection')
          if (d.connections.has(connection.id)) throw new Error('Connection already exists')
          if (
            connection.sourceIdentity &&
            [...d.connections.values()].some(
              (candidate) =>
                candidate.sourceIdentity === connection.sourceIdentity &&
                candidate.health.status !== 'disconnected',
            )
          )
            throw new Error('Connection already exists')
          // The global source-identity UNIQUE does not cap distinct explicit webhook
          // flows. Serialize and enforce this resource limit in the same write.
          const flowPreset = connection.config?.['template']
          if (
            connection.providerKey === 'generic-webhook' &&
            typeof flowPreset === 'string' &&
            [...d.connections.values()].filter(
              (candidate) =>
                candidate.providerKey === 'generic-webhook' &&
                candidate.health.status !== 'disconnected' &&
                candidate.config?.['template'] === flowPreset,
            ).length >= 10
          )
            throw new Error('Webhook flow limit reached')
          if (connection.id !== credential.connectionId)
            throw new Error('Credential does not belong to the connection')
          assertBundleExtras(workspaceId, connection, mapping, linkRules)
          for (const rule of linkRules)
            if (!d.connections.has(rule.toConnectionId))
              throw new Error('Link rule target connection does not exist')
          let committed = connection
          if (connection.kind === 'business') {
            const business = [...d.connections.values()].filter((c) => c.kind === 'business')
            // A payment-only source keeps a business position but never needs a free slot.
            if (occupiesSourceSlot(connection))
              assertBusinessSourceSlotAvailable(
                business.filter(
                  (candidate) =>
                    occupiesSourceSlot(candidate) && candidate.health.status !== 'disconnected',
                ).length,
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
        // Serialize all identity claims, including auxiliary sources, for PG parity.
        return slotQueue.enqueue(write)
      },
      removeConnection: async (id) => {
        d.connections.delete(id)
        d.credentials.delete(id)
        d.connectionPauses.delete(id)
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
      withCredentialLock: (connectionId, fn) =>
        memoryCredentialLock(`${workspaceId}:${connectionId}`, fn),
      withAirtableRequestGate: (baseId, send) => {
        if (!/^app[A-Za-z0-9]{14}$/.test(baseId))
          throw new Error('Invalid Airtable base for rate gate')
        return memoryCredentialLock('airtable-rate:' + baseId, async () => {
          try {
            const response = await send()
            if (response.status === 429) await new Promise((resolve) => setTimeout(resolve, 30_000))
            return response
          } finally {
            await new Promise((resolve) => setTimeout(resolve, 230))
          }
        })
      },
      withScopedProviderRequestGate: (scopeHash, intervalMs, send) => {
        if (!/^[a-f0-9]{64}$/.test(scopeHash) ||
          !Number.isSafeInteger(intervalMs) || intervalMs < 100 || intervalMs > 60_000)
          throw new Error('Invalid provider request budget')
        return memoryCredentialLock('provider-rate:' + scopeHash, async () => {
          try {
            const response = await send()
            if (response.status === 429)
              await new Promise((resolve) => setTimeout(resolve, 60_000))
            return response
          } finally {
            await new Promise((resolve) => setTimeout(resolve, intervalMs))
          }
        })
      },
      consumeOAuthState: async (input) => {
        if (!validOAuthStateConsumption(input)) return false
        for (const [key, value] of d.oauthStateConsumptions)
          if (Date.parse(value.expiresAt) <= Date.parse(input.consumedAt))
            d.oauthStateConsumptions.delete(key)
        if (d.oauthStateConsumptions.has(input.nonceHash)) return false
        d.oauthStateConsumptions.set(input.nonceHash, clone(input))
        return true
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

      listLinkRules: async (fromConnectionId) =>
        [...d.linkRules.values()]
          .filter((rule) => fromConnectionId === undefined || rule.fromConnectionId === fromConnectionId)
          .map(clone),
      saveLinkRule: async (rule) => {
        if (rule.workspaceId !== workspaceId) throw new Error('Cross-workspace write rejected')
        d.linkRules.set(rule.id, clone(rule))
      },

      listPaymentDecisions: async () => [...d.paymentDecisions.values()].map(clone),
      savePaymentDecision: async (decision) => {
        if (decision.workspaceId !== workspaceId) throw new Error('Cross-workspace write rejected')
        d.paymentDecisions.set(decision.paymentId, clone(decision))
      },
      deletePaymentDecision: async (paymentId) => d.paymentDecisions.delete(paymentId),

      hasRawEnvelope: async (key) => d.raw.has(key),
      claimFailedRawEnvelope: async (key, at, maxAttempts, expectedPayloadHash) => {
        const previous = d.raw.get(key)
        if (
          !previous ||
          previous.processingAttempts >= maxAttempts ||
          previous.payloadHash !== expectedPayloadHash
        )
          return undefined
        const staleAt = Date.parse(at) - 30 * 60_000
        if (
          previous.processingStatus !== 'failed' &&
          !(
            previous.processingStatus === 'pending' &&
            (previous.processedAt === null || Date.parse(previous.processedAt) <= staleAt)
          )
        )
          return undefined
        // Do not change the provider identity, original mapping version or attempt history.
        // This sync claim is atomic within the in-memory repository's event loop.
        const claimed: RawIngestionEnvelope = {
          ...previous,
          processingStatus: 'pending',
          processedAt: at,
        }
        d.raw.set(key, clone(claimed))
        return clone(claimed)
      },
      hasUnprocessedRawEnvelopes: async (connectionId, mappingVersion) =>
        [...d.raw.values()].some(
          (row) =>
            row.connectionId === connectionId &&
            row.mappingVersion === mappingVersion &&
            ['failed', 'pending', 'dead_lettered'].includes(row.processingStatus),
        ),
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
      aggregateStoredCanonicalRows: async (connectionIds) => {
        if (
          !Array.isArray(connectionIds) ||
          connectionIds.length < 1 ||
          connectionIds.length > MAX_CANONICAL_AGGREGATE_SOURCES ||
          new Set(connectionIds).size !== connectionIds.length ||
          connectionIds.some(
            (id) =>
              typeof id !== 'string' ||
              id.length < 1 ||
              id.length > 128 ||
              Array.from(id).some(
                (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
              ),
          )
        )
          throw new Error('Invalid stored source count scope')
        const selected = new Set(connectionIds)
        const groups = new Map<string, StoredCanonicalCountGroup>()
        for (const record of d.records.values()) {
          if (
            record.workspaceId !== workspaceId ||
            record.deleted ||
            !selected.has(record.connectionId) ||
            !(CANONICAL_TYPES as readonly string[]).includes(record.canonicalType)
          )
            continue
          const key = record.connectionId + '\0' + record.canonicalType
          const existing = groups.get(key)
          if (existing) existing.observedRecords += 1
          else
            groups.set(key, {
              connectionId: record.connectionId,
              canonicalType: record.canonicalType,
              observedRecords: 1,
            })
        }
        return [...groups.values()].sort(
          (a, b) =>
            a.connectionId.localeCompare(b.connectionId) ||
            a.canonicalType.localeCompare(b.canonicalType),
        )
      },
      countActiveCanonicalRecords: async (connectionId) => {
        if (
          typeof connectionId !== 'string' ||
          connectionId.length < 1 ||
          connectionId.length > 128 ||
          Array.from(connectionId).some(
            (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
          )
        )
          throw new Error('Invalid canonical source scope')
        let total = 0
        for (const record of d.records.values()) {
          if (
            record.workspaceId === workspaceId &&
            record.connectionId === connectionId &&
            !record.deleted
          )
            total += 1
        }
        return total
      },
      countMappingImpactRecords: async (connectionId, filter) => {
        if (
          typeof connectionId !== 'string' ||
          connectionId.length < 1 ||
          connectionId.length > 128 ||
          Array.from(connectionId).some(
            (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
          )
        )
          throw new Error('Invalid mapping source scope')
        const resources = new Set(filter.fieldResources)
        const statuses = new Map(
          Object.entries(filter.statuses).map(([resource, names]) => [resource, new Set(names)]),
        )
        let total = 0
        for (const record of d.records.values()) {
          if (record.workspaceId !== workspaceId || record.connectionId !== connectionId) continue
          if (
            resources.has(record.source.providerEntityType) ||
            (record.nativeStatus !== undefined &&
              record.nativeStatus !== null &&
              statuses.get(record.source.providerEntityType)?.has(record.nativeStatus))
          )
            total += 1
        }
        return total
      },
      countStoredProductCards: async (connectionId) => {
        if (
          typeof connectionId !== 'string' ||
          connectionId.length < 1 ||
          connectionId.length > 128 ||
          Array.from(connectionId).some(
            (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
          )
        )
          throw new Error('Invalid product source scope')
        let count = 0
        for (const record of d.records.values()) {
          if (
            record.workspaceId === workspaceId &&
            record.connectionId === connectionId &&
            record.canonicalType === 'product_or_service' &&
            !record.deleted
          )
            count += 1
        }
        return count
      },
      aggregateCanonicalRecords: async (query) => {
        validateCanonicalCountQuery(query)
        const scope = new Set(query.connectionIds)
        const from = Date.parse(query.from)
        const to = Date.parse(query.to)
        const groups = new Map<string, CanonicalCountGroup>()
        for (const record of d.records.values()) {
          if (
            record.workspaceId !== workspaceId ||
            record.deleted ||
            !scope.has(record.connectionId) ||
            !(CANONICAL_TYPES as readonly string[]).includes(record.canonicalType) ||
            (query.canonicalType && record.canonicalType !== query.canonicalType)
          )
            continue
          const occurred = Date.parse(record.occurredAt)
          if (!Number.isFinite(occurred) || occurred < from || occurred >= to) continue
          const state = record.state ?? null
          const key = JSON.stringify([record.connectionId, record.canonicalType, state])
          const current = groups.get(key)
          if (current) current.observedRecords += 1
          else
            groups.set(key, {
              connectionId: record.connectionId,
              canonicalType: record.canonicalType,
              state,
              observedRecords: 1,
            })
        }
        return [...groups.values()]
      },

      listCanonicalTimeline: async (query) => {
        validateCanonicalTimelineQuery(query)
        const scope = new Set(query.connectionIds)
        const from = Date.parse(query.from)
        const to = Date.parse(query.to)
        const candidates: CanonicalTimelineRow[] = []
        for (const record of d.records.values()) {
          if (
            record.workspaceId !== workspaceId ||
            record.deleted ||
            !scope.has(record.connectionId) ||
            (query.canonicalType && record.canonicalType !== query.canonicalType)
          )
            continue
          const occurred = Date.parse(record.occurredAt)
          if (
            !Number.isFinite(occurred) ||
            occurred < from ||
            occurred >= to ||
            (query.beforeOccurredAt &&
              (record.occurredAt > query.beforeOccurredAt ||
                (record.occurredAt === query.beforeOccurredAt && record.id >= query.beforeId!)))
          )
            continue
          // Construct a fixed projection instead of cloning identifiers/relations.
          candidates.push({
            id: record.id,
            connectionId: record.connectionId,
            canonicalType: record.canonicalType,
            state: record.state ?? null,
            occurredAt: record.occurredAt,
            updatedAt: record.updatedAt,
          })
        }
        // Match the keyset comparison (>, <) instead of localeCompare,
        // whose collation can reorder punctuation and duplicate/miss pages.
        candidates.sort((a, b) =>
          a.occurredAt === b.occurredAt
            ? a.id === b.id
              ? 0
              : a.id > b.id
                ? -1
                : 1
            : a.occurredAt > b.occurredAt
              ? -1
              : 1,
        )
        return {
          rows: candidates.slice(0, query.limit),
          hasMore: candidates.length > query.limit,
        }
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
      listDataQualityIssues: async (connectionId) =>
        [...d.issues.values()]
          .filter((issue) => connectionId === undefined || issue.connectionId === connectionId)
          .map(clone),
      clearDataQualityIssues: async (predicate) => {
        for (const [key, issue] of d.issues) if (predicate(issue)) d.issues.delete(key)
      },

      listAnalyticsViews: async () => [...d.analyticsViews.values()].map(clone),
      getAnalyticsView: async (id) => {
        const view = d.analyticsViews.get(id)
        return view ? clone(view) : undefined
      },
      insertAnalyticsView: async (view) => {
        if (view.workspaceId !== workspaceId) throw new Error('Cross-workspace write rejected')
        if (d.analyticsViews.has(view.id)) throw new Error('Analytics view already exists')
        clearAnalyticsViewDefaults(d, view)
        d.analyticsViews.set(view.id, clone(view))
        return clone(view)
      },
      replaceAnalyticsView: async (view, expectedVersion) => {
        if (view.workspaceId !== workspaceId) throw new Error('Cross-workspace write rejected')
        const existing = d.analyticsViews.get(view.id)
        if (!existing) return 'missing'
        if (existing.version !== expectedVersion) return 'conflict'
        const saved = clone({ ...view, version: existing.version + 1 })
        clearAnalyticsViewDefaults(d, saved)
        d.analyticsViews.set(view.id, saved)
        return clone(saved)
      },
      deleteAnalyticsView: async (id) => d.analyticsViews.delete(id),
      listAnalyticsAnnotations: async () =>
        [...d.analyticsAnnotations.values()]
          .sort((a, b) => a.periodFrom.localeCompare(b.periodFrom) || a.id.localeCompare(b.id))
          .map(clone),
      insertAnalyticsAnnotation: async (annotation) => {
        if (annotation.workspaceId !== workspaceId)
          throw new Error('Cross-workspace write rejected')
        d.analyticsAnnotations.set(annotation.id, clone(annotation))
      },
      deleteAnalyticsAnnotation: async (id) => d.analyticsAnnotations.delete(id),
      listSavedCharts: async () =>
        [...d.savedCharts.values()]
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
          .map(clone),
      getSavedChart: async (id) => {
        const chart = d.savedCharts.get(id)
        return chart ? clone(chart) : undefined
      },
      insertSavedChart: async (chart) => {
        if (chart.workspaceId !== workspaceId) throw new Error('Cross-workspace write rejected')
        if (d.savedCharts.has(chart.id)) throw new Error('Saved chart already exists')
        d.savedCharts.set(chart.id, clone(chart))
      },
      deleteSavedChart: async (id) => d.savedCharts.delete(id),
      listWorkspaceDocuments: async (collection) =>
        [...d.workspaceDocuments.values()]
          .filter((doc) => doc.collection === collection)
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
          .map(clone),
      getWorkspaceDocument: async (collection, id) => {
        const doc = d.workspaceDocuments.get(`${collection}\u0000${id}`)
        return doc ? clone(doc) : undefined
      },
      putWorkspaceDocument: async (doc) => {
        if (doc.workspaceId !== workspaceId) throw new Error('Cross-workspace write rejected')
        const key = `${doc.collection}\u0000${doc.id}`
        const existing = d.workspaceDocuments.get(key)
        d.workspaceDocuments.set(key, clone({ ...doc, createdAt: existing?.createdAt ?? doc.createdAt }))
      },
      deleteWorkspaceDocument: async (collection, id) =>
        d.workspaceDocuments.delete(`${collection}\u0000${id}`),
      createConnectAttempt: async (attempt) => {
        if (attempt.workspaceId !== workspaceId) throw new Error('Cross-workspace write rejected')
        const existing = [...d.connectAttempts.values()].find(
          (a) => a.actorId === attempt.actorId && a.idempotencyKey === attempt.idempotencyKey,
        )
        if (existing) return { attempt: clone(existing), created: false }
        d.connectAttempts.set(attempt.id, clone(attempt))
        return { attempt: clone(attempt), created: true }
      },
      getConnectAttempt: async (id) =>
        d.connectAttempts.has(id) ? clone(d.connectAttempts.get(id)!) : undefined,
      listConnectAttempts: async (actorId) =>
        [...d.connectAttempts.values()]
          .filter((attempt) => attempt.workspaceId === workspaceId && attempt.actorId === actorId)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .slice(0, 10)
          .map(clone),
      transitionConnectAttempt: async (id, change) => {
        const current = d.connectAttempts.get(id)
        if (
          !current ||
          (!canTransitionAttempt(current.state, change.state) &&
            !canAnnotateRetryableAttempt(current.state, change))
        )
          return undefined
        const next: ConnectAttempt = {
          ...current,
          state: change.state,
          updatedAt: change.at,
          ...(change.state === 'COMPLETED_AUTHORIZED'
            ? { failureCode: null }
            : change.failureCode !== undefined
              ? { failureCode: change.failureCode }
              : {}),
          ...(change.connectionId !== undefined ? { connectionId: change.connectionId } : {}),
        }
        d.connectAttempts.set(id, next)
        return clone(next)
      },
      getConnectionPause: async (connectionId) =>
        d.connectionPauses.has(connectionId)
          ? clone(d.connectionPauses.get(connectionId)!)
          : undefined,
      setConnectionPause: async (pause) => {
        d.connectionPauses.set(pause.connectionId, clone(pause))
      },
      clearConnectionPause: async (connectionId) => d.connectionPauses.delete(connectionId),
      listConnectionPauses: async () => [...d.connectionPauses.values()].map(clone),
      getStaleDealPolicy: async () => (d.staleDealPolicy ? clone(d.staleDealPolicy) : undefined),
      setStaleDealPolicy: async (policy) => {
        d.staleDealPolicy = clone(policy)
      },
      getDealCyclePolicy: async () => (d.dealCyclePolicy ? clone(d.dealCyclePolicy) : undefined),
      setDealCyclePolicy: async (policy) => {
        d.dealCyclePolicy = clone(policy)
      },
      getMailSlaPolicy: async () => (d.mailSlaPolicy ? clone(d.mailSlaPolicy) : undefined),
      setMailSlaPolicy: async (policy) => {
        d.mailSlaPolicy = clone(policy)
      },

      appendAudit: async (entry) => {
        d.audit.push(Object.freeze({ ...clone(entry), workspaceId }))
      },
      listAudit: async (target) => d.audit
        .filter((entry) => target === undefined ||
          (entry.targetType === target.targetType && entry.targetId === target.targetId))
        .map(clone),
      getConnectionAuditSummary: async (connectionId) => {
        const events = d.audit.filter((entry) =>
          entry.targetType === 'connection' && entry.targetId === connectionId)
        const created = events.filter((entry) => entry.action === 'connection_created')
          .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))[0]
        const latestGrant = events
          .filter((entry) =>
            (entry.action === 'connection_created' || entry.action === 'credential_changed') &&
            typeof entry.details['grantedScopes'] === 'string')
          .sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id))[0]
        const scopes = latestGrant?.details['grantedScopes']
        return {
          createdBy: created?.actorId ?? null,
          grantedScopes: typeof scopes === 'string' ? scopes : null,
        }
      },
      listAuditPage: async (actions, limit, offset) => {
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
            !Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid audit page')
        const rows = d.audit
          .filter((entry) => actions.includes(entry.action))
          .sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id))
        return {
          entries: rows.slice(offset, offset + limit).map(({ id, actorId, action, targetType, targetId, at }) =>
            ({ id, actorId, action, targetType, targetId, at })),
          total: rows.length,
        }
      },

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
      listSyncJobsPage: async (connectionId, limit, offset) => {
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
            !Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid sync-job page')
        const jobs = d.jobs.filter((j) => j.connectionId === connectionId)
          .sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id))
        return { jobs: jobs.slice(offset, offset + limit).map(clone), total: jobs.length }
      },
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
      runSales: (fn) =>
        slotQueue.enqueue(() =>
          fn(createMemorySales(d.sales), async (entry) => {
            d.audit.push(Object.freeze({ ...structuredClone(entry), workspaceId }))
          }),
        ),
      ...platformMemoryMethods(d.platform, workspaceId, this.data, (entry) => {
        d.audit.push(Object.freeze({ ...clone(entry), workspaceId }))
      }),
      work: () => ({
        read: async (fn) => fn(new WorkEngine(d.work, workContext())),
        commit: (idempotency, fn) =>
          commitWork(
            async () => d.work,
            async (next, audits) => {
              d.work = next
              for (const entry of audits)
                d.audit.push(Object.freeze({ ...clone(entry), workspaceId }))
            },
            workContext(),
            idempotency,
            fn,
          ),
      }),
    }
  }
}
