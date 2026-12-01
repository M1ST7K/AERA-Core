import { randomUUID } from 'node:crypto'
import type { RawIngestionEnvelope } from '@aera/connector-sdk'
import {
  CANONICAL_TYPES,
  dataQualityIssueKey,
  assertBusinessSourceSlotAvailable,
  nextBusinessConnectionPosition,
  occupiesSourceSlot,
  SOURCE_SLOT_CAPABILITIES,
  type AuditEntry,
  type AnalyticsAnnotation,
  type SavedChart,
  type AnalyticsView,
  type CanonicalRecord,
  type CanonicalType,
  type OutcomeState,
  type Connection,
  type CrossConnectionLinkRule,
  type PaymentDecision,
  type DashboardLayout,
  type DataQualityIssue,
  type MappingProfile,
  type SourceAuthorityPolicy,
  type SyncJob,
  type Workspace,
  type WorkspaceMembership,
  type WorkspaceMembershipInput,
  isWorkspaceIndustry,
  isWorkspaceReportingPeriod,
  parseAnalyticsViewState,
  parseSavedChartSpec,
  parseDealCyclePolicy,
  parseMailSlaPolicy,
  parseStaleDealPolicy,
  canTransitionAttempt,
  canAnnotateRetryableAttempt,
  type ConnectAttempt,
  type ConnectAttemptState,
} from '@aera/domain'
import {
  ActiveSyncJobExistsError,
  assertBundleExtras,
  assertConnectionUpdateAllowed,
  claimedSyncJob,
  ConnectionUpdateError,
  validOAuthStateConsumption,
  PENDING_SYNC_STATES,
  MAX_CANONICAL_AGGREGATE_SOURCES,
  validateCanonicalCountQuery,
  validateCanonicalTimelineQuery,
  type CanonicalCountGroup,
  type CanonicalTimelineRow,
  type DataQualityInput,
  type StoredConnectorCredential,
  type TenantStore,
  type WorkspaceRepository,
  type SealedAirtableSelection,
} from '@aera/ingestion'
import { and, asc, count, desc, eq, gt, gte, inArray, isNull, lt, lte, max, or, sql, type SQL } from 'drizzle-orm'
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core'
import { inheritRegistrationTrial } from './grant-registration-trial'
import { drizzleLifecycle, findLifecyclePortal } from './customer-lifecycle-store'
import { findPublishedContentSql, platformSqlMethods } from './platform-sql'
import * as s from './schema'
import { salesWriter } from './sales-store'
import { drizzleWork } from './work-store'

export type AeraDatabase = PgDatabase<PgQueryResultHKT, typeof s>

/**
 * SQL twin of the domain `occupiesSourceSlot` for a row already filtered to kind 'business':
 * false only for a payment-only source (payments and no other slot capability) in the stored
 * capabilities. Containment is never null on the NOT NULL column; missing keys count as false.
 */
function occupiesSourceSlotSql(capabilities: typeof s.connections.capabilities): SQL {
  const declares = (key: string) => sql`${capabilities} @> ${JSON.stringify({ [key]: true })}::jsonb`
  return sql`not (${declares('payments')} and not (${sql.join(
    SOURCE_SLOT_CAPABILITIES.map(declares),
    sql` or `,
  )}))`
}

/** Postgres returns `YYYY-MM-DD HH:MM:SS+00`; the domain compares ISO-8601 strings. */
const iso = (value: string): string => new Date(value).toISOString()
const isoOrNull = (value: string | null): string | null => (value === null ? null : iso(value))
function connectAttemptFromRow(row: typeof s.connectAttempts.$inferSelect): ConnectAttempt {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    actorId: row.actorId,
    providerId: row.providerId,
    method: row.method,
    targetConnectionId: row.targetConnectionId,
    idempotencyKey: row.idempotencyKey,
    state: row.state as ConnectAttemptState,
    failureCode: row.failureCode,
    connectionId: row.connectionId,
    manifestVersion: row.manifestVersion,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    expiresAt: iso(row.expiresAt),
  }
}

const optional = <K extends string, V>(
  key: K,
  value: V | null | undefined,
): Partial<Record<K, V>> =>
  value === null || value === undefined ? {} : ({ [key]: value } as Record<K, V>)

function rejectCrossWorkspace(expected: string, actual: string) {
  if (expected !== actual) throw new Error('Cross-workspace write rejected')
}

function toAnalyticsView(row: typeof s.analyticsViews.$inferSelect): AnalyticsView {
  const state = parseAnalyticsViewState(row.state)
  if (!state) throw new Error('Stored analytics view state is invalid')
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    ownerUserId: row.ownerUserId,
    name: row.name,
    visibility: row.visibility,
    isDefault: row.isDefault,
    version: row.version,
    state,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }
}

function toWorkspaceDocument(row: typeof s.workspaceDocuments.$inferSelect) {
  return {
    workspaceId: row.workspaceId,
    collection: row.collection,
    id: row.id,
    doc: row.doc as Record<string, unknown>,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }
}

function toSavedChart(row: typeof s.savedCharts.$inferSelect): SavedChart {
  const parsed = parseSavedChartSpec(row.spec, () => true)
  if ('error' in parsed) throw new Error(`Saved chart ${row.id} has an invalid spec`)
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    ownerUserId: row.ownerUserId,
    title: row.title,
    visibility: row.visibility,
    origin: row.origin as SavedChart['origin'],
    spec: parsed.spec,
    specHash: row.specHash,
    createdAt: iso(row.createdAt),
  }
}

function toAnalyticsAnnotation(
  row: typeof s.analyticsAnnotations.$inferSelect,
): AnalyticsAnnotation {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    authorUserId: row.authorUserId,
    metricKey: row.metricKey,
    periodFrom: iso(row.periodFrom),
    periodTo: iso(row.periodTo),
    body: row.body,
    createdAt: iso(row.createdAt),
  }
}

async function clearAnalyticsViewDefaults(db: AeraDatabase, view: AnalyticsView): Promise<void> {
  if (!view.isDefault) return
  const scope =
    view.visibility === 'personal'
      ? and(
          eq(s.analyticsViews.visibility, 'personal'),
          eq(s.analyticsViews.ownerUserId, view.ownerUserId),
        )
      : eq(s.analyticsViews.visibility, 'shared')
  await db
    .update(s.analyticsViews)
    .set({ isDefault: false })
    .where(
      and(
        eq(s.analyticsViews.workspaceId, view.workspaceId),
        eq(s.analyticsViews.isDefault, true),
        sql`${s.analyticsViews.id} <> ${view.id}`,
        scope,
      ),
    )
}

type RecordRow = typeof s.canonicalRecords.$inferSelect
type ConnectionRow = typeof s.connections.$inferSelect
type IssueRow = typeof s.dataQualityIssues.$inferSelect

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
    ...optional('sourceIdentity', row.sourceIdentity),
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
    sourceIdentity: c.sourceIdentity ?? null,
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

  private static selectionRow(row: typeof s.airtablePendingSelections.$inferSelect): SealedAirtableSelection {
    return {
      selectionHash: row.selectionHash,
      workspaceId: row.workspaceId,
      userId: row.userId,
      sealed: row.sealed,
      version: row.version,
      expiresAt: iso(row.expiresAt),
      createdAt: iso(row.createdAt),
      reservationKey: row.reservationKey,
      reservedUntil: isoOrNull(row.reservedUntil),
    }
  }

  async createAirtableSelection(row: SealedAirtableSelection, now: Date): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      // Serialize capacity enforcement across API replicas; do not lock for network calls.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('airtable-selection-capacity'))`)
      // An expiring consent may still have a legitimate in-flight batch. Never
      // delete its ciphertext while the fenced reservation remains live.
      await tx.delete(s.airtablePendingSelections)
        .where(and(
          lte(s.airtablePendingSelections.expiresAt, now.toISOString()),
          or(
            isNull(s.airtablePendingSelections.reservationKey),
            lte(s.airtablePendingSelections.reservedUntil, now.toISOString()),
          ),
        ))
      const [total] = await tx.select({ total: count() }).from(s.airtablePendingSelections)
      if ((total?.total ?? 0) >= 128) return false
      const inserted = await tx.insert(s.airtablePendingSelections).values(row)
        .onConflictDoNothing().returning({ selectionHash: s.airtablePendingSelections.selectionHash })
      return inserted.length === 1
    })
  }

  async getAirtableSelection(selectionHash: string, userId: string, now: Date) {
    const [row] = await this.db.select().from(s.airtablePendingSelections)
      .where(and(
        eq(s.airtablePendingSelections.selectionHash, selectionHash),
        eq(s.airtablePendingSelections.userId, userId),
        gt(s.airtablePendingSelections.expiresAt, now.toISOString()),
      )).limit(1)
    return row ? DrizzleTenantStore.selectionRow(row) : null
  }

  async updateAirtableSelection(
    selectionHash: string,
    userId: string,
    expectedVersion: number,
    sealed: SealedAirtableSelection['sealed'],
    now: Date,
  ) {
    const b = s.airtablePendingSelections
    const rows = await this.db.update(b).set({
      sealed,
      version: sql`${b.version} + 1`,
      reservationKey: null,
      reservedUntil: null,
    }).where(and(
      eq(b.selectionHash, selectionHash),
      eq(b.userId, userId),
      eq(b.version, expectedVersion),
      gt(b.expiresAt, now.toISOString()),
      or(isNull(b.reservationKey), lte(b.reservedUntil, now.toISOString())),
    )).returning({ selectionHash: b.selectionHash })
    return rows.length === 1
  }

  async claimAirtableSelection(
    selectionHash: string,
    userId: string,
    reservationKey: string,
    reservedUntil: Date,
    now: Date,
  ) {
    const b = s.airtablePendingSelections
    const [row] = await this.db.update(b).set({
      reservationKey,
      reservedUntil: reservedUntil.toISOString(),
    }).where(and(
      eq(b.selectionHash, selectionHash),
      eq(b.userId, userId),
      gt(b.expiresAt, now.toISOString()),
      or(isNull(b.reservationKey), lte(b.reservedUntil, now.toISOString())),
    )).returning()
    return row ? DrizzleTenantStore.selectionRow(row) : null
  }

  async renewAirtableSelection(
    selectionHash: string,
    userId: string,
    reservationKey: string,
    reservedUntil: Date,
    now: Date,
  ) {
    const b = s.airtablePendingSelections
    const rows = await this.db.update(b).set({
      reservedUntil: sql`greatest(${b.reservedUntil}, ${reservedUntil.toISOString()}::timestamptz)`,
    }).where(and(
      eq(b.selectionHash, selectionHash),
      eq(b.userId, userId),
      eq(b.reservationKey, reservationKey),
      gt(b.reservedUntil, now.toISOString()),
    )).returning({ selectionHash: b.selectionHash })
    return rows.length === 1
  }

  async finishAirtableSelection(
    selectionHash: string,
    userId: string,
    reservationKey: string,
    consume: boolean,
    progressExpiresAt?: Date,
  ) {
    const b = s.airtablePendingSelections
    const scope = and(
      eq(b.selectionHash, selectionHash),
      eq(b.userId, userId),
      eq(b.reservationKey, reservationKey),
    )
    if (consume) {
      const rows = await this.db.delete(b).where(scope).returning({ selectionHash: b.selectionHash })
      return rows.length === 1
    }
    const rows = await this.db.update(b).set({
      reservationKey: null,
      reservedUntil: null,
      ...(progressExpiresAt && Number.isFinite(progressExpiresAt.getTime())
        ? { expiresAt: sql`greatest(${b.expiresAt}, ${progressExpiresAt.toISOString()}::timestamptz)` }
        : {}),
    }).where(scope).returning({ selectionHash: b.selectionHash })
    return rows.length === 1
  }

  async createWorkspace(workspace: Workspace): Promise<void> {
    await this.db.insert(s.workspaces).values(workspaceRow(workspace))
  }

  async createOwnedWorkspace(workspace: Workspace, ownerUserId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const joinedAt = new Date().toISOString()
      await tx.insert(s.workspaces).values(workspaceRow(workspace))
      await tx.insert(s.workspaceMemberships).values({
        id: `mem_${randomUUID()}`,
        workspaceId: workspace.id,
        userId: ownerUserId,
        role: 'owner',
        status: 'active',
        invitedAt: null,
        joinedAt,
      })
      await inheritRegistrationTrial(tx as unknown as AeraDatabase, {
        workspaceId: workspace.id,
        ownerUserId,
        at: joinedAt,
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
      invitedAt: isoOrNull(r.invitedAt),
      joinedAt: isoOrNull(r.joinedAt),
      createdAt: iso(r.createdAt),
    }))
  }

  async listWorkspaceIds(): Promise<string[]> {
    const rows = await this.db.select({ id: s.workspaces.id }).from(s.workspaces)
    return rows.map((r) => r.id).sort()
  }

  async findLifecyclePortal(tokenHash: string) {
    return findLifecyclePortal(this.db, tokenHash)
  }

  async findPublishedContent(slug: string) {
    return findPublishedContentSql(this.db, slug)
  }

  async forWorkspace(workspaceId: string): Promise<WorkspaceRepository> {
    const db = this.db
    const [ws] = await db
      .select({ id: s.workspaces.id })
      .from(s.workspaces)
      .where(eq(s.workspaces.id, workspaceId))
    if (!ws) throw new Error('Workspace not found')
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
        if (!row) throw new Error('Workspace not found')
        return toWorkspace(row)
      },
      async updateWorkspace(patch) {
        const set: Partial<typeof s.workspaces.$inferInsert> = {}
        if (patch.name !== undefined) set.name = patch.name
        if (patch.expectedBusinessSources !== undefined)
          set.expectedBusinessSources = patch.expectedBusinessSources
        if (patch.industry !== undefined) set.industry = patch.industry
        if (patch.reportingPeriod !== undefined) set.reportingPeriod = patch.reportingPeriod
        if (patch.reconciliationThresholdPercent !== undefined)
          set.reconciliationThresholdPercent = patch.reconciliationThresholdPercent
        if (patch.mainRevenueSource !== undefined) set.mainRevenueSource = patch.mainRevenueSource
        if (patch.cacChannelPlans !== undefined) set.cacChannelPlans = patch.cacChannelPlans
        if (Object.keys(set).length === 0) return repo.getWorkspace()
        const [row] = await db
          .update(s.workspaces)
          .set(set)
          .where(eq(s.workspaces.id, workspaceId))
          .returning()
        if (!row) throw new Error('Workspace not found')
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
      customerLifecycle: drizzleLifecycle(db, workspaceId),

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
            sourceIdentity: _sourceIdentity,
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
      async saveConnectionWithCredential(connection, seal) {
        rejectCrossWorkspace(workspaceId, connection.workspaceId)
        await db.transaction(async (tx) => {
          // Share the worker's OAuth refresh lock, within THIS transaction. Do not
          // nest two pool transactions: a single-connection pool could deadlock.
          const lockKey = `connector_credentials:${workspaceId}:${connection.id}`
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`)
          const [row] = await tx
            .select()
            .from(s.connections)
            .where(and(W(s.connections), eq(s.connections.id, connection.id)))
            .limit(1)
            .for('update')
          if (!row) throw new ConnectionUpdateError('CONNECTION_NOT_FOUND', 'Connection not found')
          assertConnectionUpdateAllowed(toConnection(row), connection)
          const [previous] = await tx
            .select()
            .from(s.connectorCredentials)
            .where(
              and(
                W(s.connectorCredentials),
                eq(s.connectorCredentials.connectionId, connection.id),
              ),
            )
            .limit(1)
            .for('update')
          if (!previous) throw new Error('Existing credential required')
          const credential = seal({
            connectionId: previous.connectionId,
            workspaceId: previous.workspaceId,
            providerKey: previous.providerKey,
            iv: previous.iv,
            tag: previous.authTag,
            ciphertext: previous.ciphertext,
            keyVersion: previous.keyVersion,
            createdAt: iso(previous.createdAt),
            rotatedAt: isoOrNull(previous.rotatedAt),
            expiresAt: isoOrNull(previous.expiresAt),
          })
          rejectCrossWorkspace(workspaceId, credential.workspaceId)
          if (
            credential.connectionId !== connection.id ||
            credential.providerKey !== connection.providerKey
          )
            throw new Error('Credential does not belong to the connection')
          const values = connectionRow(connection)
          const {
            id: _id,
            workspaceId: _workspaceId,
            kind: _kind,
            providerKey: _providerKey,
            sourceIdentity: _sourceIdentity,
            createdAt: _createdAt,
            ...update
          } = values
          await tx
            .update(s.connections)
            .set(update)
            .where(and(W(s.connections), eq(s.connections.id, connection.id)))
          const changed = await tx
            .update(s.connectorCredentials)
            .set({
              keyVersion: credential.keyVersion,
              iv: credential.iv,
              authTag: credential.tag,
              ciphertext: credential.ciphertext,
              rotatedAt: credential.rotatedAt,
              expiresAt: credential.expiresAt,
            })
            .where(
              and(
                W(s.connectorCredentials),
                eq(s.connectorCredentials.connectionId, connection.id),
              ),
            )
            .returning({ id: s.connectorCredentials.connectionId })
          if (changed.length !== 1) throw new Error('Credential rotation did not persist')
        })
      },
      async createConnectionBundle({ connection, credential, audit, mapping, linkRules = [] }) {
        rejectCrossWorkspace(workspaceId, connection.workspaceId)
        rejectCrossWorkspace(workspaceId, credential.workspaceId)
        if (connection.providerKey !== credential.providerKey)
          throw new Error('Credential providerKey does not match the connection')
        assertBundleExtras(workspaceId, connection, mapping, linkRules)
        try {
          return await db.transaction(async (tx) => {
            let committed = connection
            // Distinct named webhook streams have distinct identity keys, so an
            // index alone cannot enforce the per-preset resource cap. Lock the
            // preset namespace and count under the same committing transaction.
            const flowPreset = connection.config?.['template']
            if (connection.providerKey === 'generic-webhook' && typeof flowPreset === 'string') {
              const lockKey = `aera:webhook-flow:${workspaceId}:${flowPreset}`
              await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`)
              const [active] = await tx
                .select({ total: sql<number>`count(*)` })
                .from(s.connections)
                .where(
                  and(
                    W(s.connections),
                    eq(s.connections.providerKey, 'generic-webhook'),
                    sql`${s.connections.status} <> 'disconnected'`,
                    sql`${s.connections.config} ->> 'template' = ${flowPreset}`,
                  ),
                )
              if (Number(active?.total ?? 0) >= 10) throw new Error('Webhook flow limit reached')
            }
            if (connection.kind === 'business') {
              const lockKey = `aera:business-source-slots:${workspaceId}`
              await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`)
              const [workspace] = await tx
                .select({ maxBusinessConnections: s.workspaces.maxBusinessConnections })
                .from(s.workspaces)
                .where(eq(s.workspaces.id, workspaceId))
              if (!workspace) throw new Error('Workspace not found')
              // Counted under the lock from the stored capabilities, so the slot rule stays
              // atomic. A payment-only source gets a position but needs no free slot.
              const [slot] = await tx
                .select({
                  used: sql<number>`count(*) filter (where ${s.connections.status} <> 'disconnected' and ${occupiesSourceSlotSql(s.connections.capabilities)})`,
                  maxPosition: max(s.connections.position),
                })
                .from(s.connections)
                .where(and(W(s.connections), eq(s.connections.kind, 'business')))
              const used = Number(slot?.used ?? 0)
              if (occupiesSourceSlot(connection))
                assertBusinessSourceSlotAvailable(used, workspace.maxBusinessConnections)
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

      async withCredentialLock(connectionId, fn) {
        // The transaction only holds the advisory lock; `fn` reads and writes the vault through
        // the pool, and the lock is released on commit or rollback, also when `fn` throws.
        const lockKey = `connector_credentials:${workspaceId}:${connectionId}`
        return db.transaction(async (tx) => {
          await tx.execute(sql`set local lock_timeout = '30s'`)
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`)
          return fn()
        })
      },

      async withAirtableRequestGate(baseId, send) {
        if (!/^app[A-Za-z0-9]{14}$/.test(baseId))
          throw new Error('Invalid Airtable base for rate gate')
        // Global per-provider BASE budget: no workspace ID. Reserve in a short
        // row-locked transaction, never while sleeping or making a network call.
        const budget = s.airtableRequestBudgets
        const reserve = () =>
          db.transaction(async (tx) => {
            const now = Date.now()
            await tx
              .insert(budget)
              .values({
                baseId,
                nextAt: new Date(now).toISOString(),
                blockedUntil: new Date(0).toISOString(),
                lastStartedAt: new Date(0).toISOString(),
              })
              .onConflictDoNothing()
            const [row] = await tx
              .select()
              .from(budget)
              .where(eq(budget.baseId, baseId))
              .for('update')
            if (!row) throw new Error('Airtable request budget unavailable')
            const at = Math.max(now, Date.parse(row.nextAt), Date.parse(row.blockedUntil))
            await tx
              .update(budget)
              .set({ nextAt: new Date(at + 230).toISOString() })
              .where(eq(budget.baseId, baseId))
            return at
          })
        const sleepUntil = async (at: number) => {
          const remaining = at - Date.now()
          if (remaining > 0) await new Promise<void>((resolve) => setTimeout(resolve, remaining))
        }
        for (;;) {
          // Any number of independent workers may reserve; only the short DB
          // transaction uses a pool connection. Network calls never hold it.
          await sleepUntil(await reserve())
          // Reservations prevent ordinary contention, but a paused worker can
          // wake with an EXPIRED reservation. Claim actual HTTP dispatch in a
          // second tiny transaction so delayed requests cannot start in a burst.
          for (;;) {
            const delayedUntil = await db.transaction(async (tx) => {
              const [row] = await tx
                .select()
                .from(budget)
                .where(eq(budget.baseId, baseId))
                .for('update')
              if (!row) throw new Error('Airtable request budget unavailable')
              const actualNext = Math.max(
                Date.parse(row.blockedUntil),
                Date.parse(row.lastStartedAt) + 230,
              )
              const now = Date.now()
              if (actualNext > now) return actualNext
              await tx
                .update(budget)
                .set({ lastStartedAt: new Date(now).toISOString() })
                .where(eq(budget.baseId, baseId))
              return null
            })
            if (delayedUntil === null) break
            await sleepUntil(delayedUntil)
          }
          const response = await send()
          if (response.status === 429) {
            await db.transaction(async (tx) => {
              const [row] = await tx
                .select()
                .from(budget)
                .where(eq(budget.baseId, baseId))
                .for('update')
              if (!row) throw new Error('Airtable request budget unavailable')
              const blockedUntil = Math.max(Date.parse(row.blockedUntil), Date.now() + 30_000)
              await tx
                .update(budget)
                .set({
                  blockedUntil: new Date(blockedUntil).toISOString(),
                  nextAt: new Date(Math.max(blockedUntil, Date.parse(row.nextAt))).toISOString(),
                })
                .where(eq(budget.baseId, baseId))
            })
          }
          return response
        }
      },

      async withScopedProviderRequestGate(scopeHash, intervalMs, send) {
        if (!/^[a-f0-9]{64}$/.test(scopeHash) ||
          !Number.isSafeInteger(intervalMs) || intervalMs < 100 || intervalMs > 60_000)
          throw new Error('Invalid provider request budget')
        const budget = s.providerRequestBudgets
        // Never hold a transaction or a pool connection while sleeping or
        // requesting the bank. A row lock serializes the actual HTTP start
        // across workers and API replicas, not merely future reservations.
        for (;;) {
          const delayedUntil = await db.transaction(async (tx) => {
            await tx.insert(budget).values({
              scopeHash,
              lastStartedAt: new Date(0).toISOString(),
              blockedUntil: new Date(0).toISOString(),
            }).onConflictDoNothing()
            const [row] = await tx.select().from(budget)
              .where(eq(budget.scopeHash, scopeHash)).for('update')
            if (!row) throw new Error('Provider request budget unavailable')
            const now = Date.now()
            const earliest = Math.max(
              Date.parse(row.lastStartedAt) + intervalMs,
              Date.parse(row.blockedUntil),
            )
            if (earliest > now) return earliest
            await tx.update(budget)
              .set({ lastStartedAt: new Date(now).toISOString() })
              .where(eq(budget.scopeHash, scopeHash))
            return null
          })
          if (delayedUntil === null) break
          const delay = delayedUntil - Date.now()
          if (delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, delay))
        }
        const response = await send()
        if (response.status === 429) {
          // Conservative fixed cooldown, visible as RATE_LIMITED upstream.
          // Another pending process observes it through the same row lock.
          await db.transaction(async (tx) => {
            const [row] = await tx.select().from(budget)
              .where(eq(budget.scopeHash, scopeHash)).for('update')
            if (!row) throw new Error('Provider request budget unavailable')
            await tx.update(budget).set({
              blockedUntil: new Date(
                Math.max(Date.now() + 60_000, Date.parse(row.blockedUntil)),
              ).toISOString(),
            }).where(eq(budget.scopeHash, scopeHash))
          })
        }
        return response
      },

      async consumeOAuthState(input) {
        if (!validOAuthStateConsumption(input)) return false
        return db.transaction(async (tx) => {
          await tx
            .delete(s.oauthStateConsumptions)
            .where(
              and(
                eq(s.oauthStateConsumptions.workspaceId, workspaceId),
                lte(s.oauthStateConsumptions.expiresAt, input.consumedAt),
              ),
            )
          const accepted = await tx
            .insert(s.oauthStateConsumptions)
            .values({
              workspaceId,
              nonceHash: input.nonceHash,
              userId: input.userId,
              provider: input.provider,
              expiresAt: input.expiresAt,
              consumedAt: input.consumedAt,
            })
            .onConflictDoNothing()
            .returning({ nonceHash: s.oauthStateConsumptions.nonceHash })
          return accepted.length === 1
        })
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

      async listLinkRules(fromConnectionId) {
        const where = fromConnectionId === undefined
          ? W(s.crossConnectionLinkRules)
          : and(W(s.crossConnectionLinkRules), eq(s.crossConnectionLinkRules.fromConnectionId, fromConnectionId))
        const rows = await db
          .select()
          .from(s.crossConnectionLinkRules)
          .where(where)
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

      async listPaymentDecisions() {
        const rows = await db.select().from(s.paymentDecisions).where(W(s.paymentDecisions))
        return rows.map((r) => ({
          ...r,
          kind: r.kind as PaymentDecision['kind'],
          decidedAt: iso(r.decidedAt),
        }))
      },
      async savePaymentDecision(decision) {
        rejectCrossWorkspace(workspaceId, decision.workspaceId)
        const { workspaceId: _w, paymentId: _p, ...update } = decision
        await db
          .insert(s.paymentDecisions)
          .values(decision)
          .onConflictDoUpdate({
            target: [s.paymentDecisions.workspaceId, s.paymentDecisions.paymentId],
            set: update,
          })
      },
      async deletePaymentDecision(paymentId) {
        const rows = await db
          .delete(s.paymentDecisions)
          .where(and(W(s.paymentDecisions), eq(s.paymentDecisions.paymentId, paymentId)))
          .returning({ paymentId: s.paymentDecisions.paymentId })
        return rows.length > 0
      },

      async hasRawEnvelope(key) {
        const [row] = await db
          .select({ id: s.rawIngestionEnvelopes.id })
          .from(s.rawIngestionEnvelopes)
          .where(and(W(s.rawIngestionEnvelopes), eq(s.rawIngestionEnvelopes.deduplicationKey, key)))
          .limit(1)
        return row !== undefined
      },
      async claimFailedRawEnvelope(key, at, maxAttempts, expectedPayloadHash) {
        if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10)
          throw new Error('Invalid retry limit')
        const staleBefore = new Date(Date.parse(at) - 30 * 60_000).toISOString()
        // One UPDATE ... RETURNING is the claim; two workers cannot claim the same
        // failed envelope. After a crashed worker, an old pending claim is reclaimable.
        const [row] = await db
          .update(s.rawIngestionEnvelopes)
          .set({ processingStatus: 'pending', processedAt: at })
          .where(
            and(
              W(s.rawIngestionEnvelopes),
              eq(s.rawIngestionEnvelopes.deduplicationKey, key),
              eq(s.rawIngestionEnvelopes.payloadHash, expectedPayloadHash),
              lt(s.rawIngestionEnvelopes.processingAttempts, maxAttempts),
              or(
                eq(s.rawIngestionEnvelopes.processingStatus, 'failed'),
                and(
                  eq(s.rawIngestionEnvelopes.processingStatus, 'pending'),
                  or(
                    isNull(s.rawIngestionEnvelopes.processedAt),
                    lte(s.rawIngestionEnvelopes.processedAt, staleBefore),
                  ),
                ),
              ),
            ),
          )
          .returning()
        return row ? toRaw(row) : undefined
      },
      async hasUnprocessedRawEnvelopes(connectionId, mappingVersion) {
        const [row] = await db
          .select({ id: s.rawIngestionEnvelopes.id })
          .from(s.rawIngestionEnvelopes)
          .where(
            and(
              W(s.rawIngestionEnvelopes),
              eq(s.rawIngestionEnvelopes.connectionId, connectionId),
              mappingVersion === null
                ? isNull(s.rawIngestionEnvelopes.mappingVersion)
                : eq(s.rawIngestionEnvelopes.mappingVersion, mappingVersion),
              inArray(s.rawIngestionEnvelopes.processingStatus, [
                'pending',
                'failed',
                'dead_lettered',
              ]),
            ),
          )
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
      async aggregateStoredCanonicalRows(connectionIds) {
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
        // Exactly the source-id/type/count triplets; no record attributes or
        // personally identifying fields leave PostgreSQL for source coverage.
        const groups = await db
          .select({
            connectionId: s.canonicalRecords.connectionId,
            canonicalType: s.canonicalRecords.canonicalType,
            observedRecords: count(),
          })
          .from(s.canonicalRecords)
          .where(
            and(
              W(s.canonicalRecords),
              eq(s.canonicalRecords.deleted, false),
              inArray(s.canonicalRecords.connectionId, [...connectionIds]),
              inArray(s.canonicalRecords.canonicalType, [...CANONICAL_TYPES]),
            ),
          )
          .groupBy(s.canonicalRecords.connectionId, s.canonicalRecords.canonicalType)
        return groups
          .map((group) => {
            const observedRecords = Number(group.observedRecords)
            if (!Number.isSafeInteger(observedRecords) || observedRecords < 0)
              throw new Error('Invalid stored canonical source count')
            return {
              connectionId: group.connectionId,
              canonicalType: group.canonicalType as CanonicalType,
              observedRecords,
            }
          })
          .sort(
            (a, b) =>
              a.connectionId.localeCompare(b.connectionId) ||
              a.canonicalType.localeCompare(b.canonicalType),
          )
      },
      async countActiveCanonicalRecords(connectionId) {
        if (
          typeof connectionId !== 'string' ||
          connectionId.length < 1 ||
          connectionId.length > 128 ||
          Array.from(connectionId).some(
            (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
          )
        )
          throw new Error('Invalid canonical source scope')
        // The reauthorization response needs the source count, not every
        // canonical record across the tenant (potentially sensitive or huge).
        const [row] = await db
          .select({ total: count() })
          .from(s.canonicalRecords)
          .where(
            and(
              W(s.canonicalRecords),
              eq(s.canonicalRecords.connectionId, connectionId),
              eq(s.canonicalRecords.deleted, false),
            ),
          )
        const total = Number(row?.total ?? 0)
        if (!Number.isSafeInteger(total) || total < 0)
          throw new Error('Invalid canonical source count')
        return total
      },
      async countMappingImpactRecords(connectionId, filter) {
        if (
          typeof connectionId !== 'string' ||
          connectionId.length < 1 ||
          connectionId.length > 128 ||
          Array.from(connectionId).some(
            (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
          )
        )
          throw new Error('Invalid mapping source scope')
        const rules = [
          ...(filter.fieldResources.length
            ? [inArray(s.canonicalRecords.providerEntityType, [...filter.fieldResources])]
            : []),
          ...Object.entries(filter.statuses)
            .filter(([, statuses]) => statuses.length > 0)
            .map(([resource, statuses]) =>
              and(
                eq(s.canonicalRecords.providerEntityType, resource),
                inArray(s.canonicalRecords.nativeStatus, [...statuses]),
              ),
            ),
        ]
        if (rules.length === 0) return 0
        const [row] = await db
          .select({ total: count() })
          .from(s.canonicalRecords)
          .where(
            and(
              W(s.canonicalRecords),
              eq(s.canonicalRecords.connectionId, connectionId),
              or(...rules),
            ),
          )
        const total = Number(row?.total ?? 0)
        if (!Number.isSafeInteger(total) || total < 0)
          throw new Error('Invalid mapping impact count')
        return total
      },
      async countStoredProductCards(connectionId) {
        if (
          typeof connectionId !== 'string' ||
          connectionId.length < 1 ||
          connectionId.length > 128 ||
          Array.from(connectionId).some(
            (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
          )
        )
          throw new Error('Invalid product source scope')
        // Database-scoped COUNT: no canonical attributes, identifiers or raw
        // source records ever leave PostgreSQL for an Ask catalog count.
        const [row] = await db
          .select({ total: count() })
          .from(s.canonicalRecords)
          .where(
            and(
              W(s.canonicalRecords),
              eq(s.canonicalRecords.connectionId, connectionId),
              eq(s.canonicalRecords.canonicalType, 'product_or_service'),
              eq(s.canonicalRecords.deleted, false),
            ),
          )
        const total = Number(row?.total ?? 0)
        if (!Number.isSafeInteger(total) || total < 0)
          throw new Error('Invalid canonical product count')
        return total
      },
      async aggregateCanonicalRecords(query) {
        validateCanonicalCountQuery(query)
        // This SELECT never loads canonical attributes, identifiers, relations,
        // provider texts, payment amounts or ciphertext. Filter in PostgreSQL
        // before grouping; do not materialize all records in the API process.
        const rows = await db
          .select({
            connectionId: s.canonicalRecords.connectionId,
            canonicalType: s.canonicalRecords.canonicalType,
            state: s.canonicalRecords.state,
            observedRecords: count(),
          })
          .from(s.canonicalRecords)
          .where(
            and(
              W(s.canonicalRecords),
              eq(s.canonicalRecords.deleted, false),
              inArray(s.canonicalRecords.connectionId, query.connectionIds),
              gte(s.canonicalRecords.occurredAt, query.from),
              lt(s.canonicalRecords.occurredAt, query.to),
              ...(query.canonicalType
                ? [eq(s.canonicalRecords.canonicalType, query.canonicalType)]
                : []),
            ),
          )
          .groupBy(
            s.canonicalRecords.connectionId,
            s.canonicalRecords.canonicalType,
            s.canonicalRecords.state,
          )
          .orderBy(
            asc(s.canonicalRecords.connectionId),
            asc(s.canonicalRecords.canonicalType),
            asc(s.canonicalRecords.state),
          )
        return rows.map((row): CanonicalCountGroup => ({
          connectionId: row.connectionId,
          canonicalType: row.canonicalType as CanonicalType,
          state: row.state as OutcomeState | null,
          observedRecords: Number(row.observedRecords),
        }))
      },

      async listCanonicalTimeline(query) {
        validateCanonicalTimelineQuery(query)
        // Select only the fixed six unidentifiable evidence columns: no
        // attributes, identifiers, provider refs, names, relations or amounts.
        const rows = await db
          .select({
            id: s.canonicalRecords.id,
            connectionId: s.canonicalRecords.connectionId,
            canonicalType: s.canonicalRecords.canonicalType,
            state: s.canonicalRecords.state,
            occurredAt: s.canonicalRecords.occurredAt,
            updatedAt: s.canonicalRecords.updatedAt,
          })
          .from(s.canonicalRecords)
          .where(
            and(
              W(s.canonicalRecords),
              eq(s.canonicalRecords.deleted, false),
              inArray(s.canonicalRecords.connectionId, query.connectionIds),
              inArray(s.canonicalRecords.canonicalType, [...CANONICAL_TYPES]),
              gte(s.canonicalRecords.occurredAt, query.from),
              lt(s.canonicalRecords.occurredAt, query.to),
              ...(query.canonicalType
                ? [eq(s.canonicalRecords.canonicalType, query.canonicalType)]
                : []),
              ...(query.beforeOccurredAt
                ? [
                    or(
                      lt(s.canonicalRecords.occurredAt, query.beforeOccurredAt),
                      and(
                        eq(s.canonicalRecords.occurredAt, query.beforeOccurredAt),
                        lt(s.canonicalRecords.id, query.beforeId!),
                      ),
                    ),
                  ]
                : []),
            ),
          )
          .orderBy(desc(s.canonicalRecords.occurredAt), desc(s.canonicalRecords.id))
          .limit(query.limit + 1)
        return {
          rows: rows.slice(0, query.limit).map((row): CanonicalTimelineRow => ({
            id: row.id,
            connectionId: row.connectionId,
            canonicalType: row.canonicalType as CanonicalType,
            state: row.state as OutcomeState | null,
            occurredAt: iso(row.occurredAt),
            updatedAt: iso(row.updatedAt),
          })),
          hasMore: rows.length > query.limit,
        }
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
      async listDataQualityIssues(connectionId) {
        const where = connectionId === undefined
          ? W(s.dataQualityIssues)
          : and(W(s.dataQualityIssues), eq(s.dataQualityIssues.connectionId, connectionId))
        const rows = await db.select().from(s.dataQualityIssues).where(where)
        return rows.map(toIssue)
      },
      async clearDataQualityIssues(predicate) {
        const ids = (await repo.listDataQualityIssues()).filter(predicate).map((i) => i.id)
        if (ids.length)
          await db
            .delete(s.dataQualityIssues)
            .where(and(W(s.dataQualityIssues), inArray(s.dataQualityIssues.id, ids)))
      },

      async listAnalyticsViews() {
        const rows = await db.select().from(s.analyticsViews).where(W(s.analyticsViews))
        return rows.map(toAnalyticsView)
      },
      async getAnalyticsView(id) {
        const [row] = await db
          .select()
          .from(s.analyticsViews)
          .where(and(W(s.analyticsViews), eq(s.analyticsViews.id, id)))
          .limit(1)
        return row ? toAnalyticsView(row) : undefined
      },
      async insertAnalyticsView(view) {
        rejectCrossWorkspace(workspaceId, view.workspaceId)
        return db.transaction(async (tx) => {
          await clearAnalyticsViewDefaults(tx, view)
          const [row] = await tx.insert(s.analyticsViews).values(view).returning()
          if (!row) throw new Error('Analytics view insert failed')
          return toAnalyticsView(row)
        })
      },
      async replaceAnalyticsView(view, expectedVersion) {
        rejectCrossWorkspace(workspaceId, view.workspaceId)
        return db.transaction(async (tx) => {
          const [existing] = await tx
            .select()
            .from(s.analyticsViews)
            .where(and(W(s.analyticsViews), eq(s.analyticsViews.id, view.id)))
            .limit(1)
          if (!existing) return 'missing' as const
          if (existing.version !== expectedVersion) return 'conflict' as const
          await clearAnalyticsViewDefaults(tx, view)
          const now = new Date().toISOString()
          const [row] = await tx
            .update(s.analyticsViews)
            .set({
              name: view.name,
              visibility: view.visibility,
              isDefault: view.isDefault,
              version: existing.version + 1,
              state: view.state,
              updatedAt: now,
            })
            .where(
              and(
                W(s.analyticsViews),
                eq(s.analyticsViews.id, view.id),
                eq(s.analyticsViews.version, expectedVersion),
              ),
            )
            .returning()
          if (!row) return 'conflict' as const
          return toAnalyticsView(row)
        })
      },
      async deleteAnalyticsView(id) {
        const deleted = await db
          .delete(s.analyticsViews)
          .where(and(W(s.analyticsViews), eq(s.analyticsViews.id, id)))
          .returning({ id: s.analyticsViews.id })
        return deleted.length > 0
      },
      async listAnalyticsAnnotations() {
        const rows = await db
          .select()
          .from(s.analyticsAnnotations)
          .where(W(s.analyticsAnnotations))
          .orderBy(asc(s.analyticsAnnotations.periodFrom), asc(s.analyticsAnnotations.id))
        return rows.map(toAnalyticsAnnotation)
      },
      async insertAnalyticsAnnotation(annotation) {
        rejectCrossWorkspace(workspaceId, annotation.workspaceId)
        await db.insert(s.analyticsAnnotations).values(annotation)
      },
      async deleteAnalyticsAnnotation(id) {
        const deleted = await db
          .delete(s.analyticsAnnotations)
          .where(and(W(s.analyticsAnnotations), eq(s.analyticsAnnotations.id, id)))
          .returning({ id: s.analyticsAnnotations.id })
        return deleted.length > 0
      },
      async listSavedCharts() {
        const rows = await db
          .select()
          .from(s.savedCharts)
          .where(W(s.savedCharts))
          .orderBy(asc(s.savedCharts.createdAt), asc(s.savedCharts.id))
        return rows.map(toSavedChart)
      },
      async getSavedChart(id) {
        const [row] = await db
          .select()
          .from(s.savedCharts)
          .where(and(W(s.savedCharts), eq(s.savedCharts.id, id)))
          .limit(1)
        return row ? toSavedChart(row) : undefined
      },
      async insertSavedChart(chart) {
        rejectCrossWorkspace(workspaceId, chart.workspaceId)
        await db.insert(s.savedCharts).values(chart)
      },
      async deleteSavedChart(id) {
        const deleted = await db
          .delete(s.savedCharts)
          .where(and(W(s.savedCharts), eq(s.savedCharts.id, id)))
          .returning({ id: s.savedCharts.id })
        return deleted.length > 0
      },
      async listWorkspaceDocuments(collection) {
        const rows = await db
          .select()
          .from(s.workspaceDocuments)
          .where(and(W(s.workspaceDocuments), eq(s.workspaceDocuments.collection, collection)))
          .orderBy(asc(s.workspaceDocuments.createdAt), asc(s.workspaceDocuments.id))
        return rows.map(toWorkspaceDocument)
      },
      async getWorkspaceDocument(collection, id) {
        const [row] = await db
          .select()
          .from(s.workspaceDocuments)
          .where(
            and(
              W(s.workspaceDocuments),
              eq(s.workspaceDocuments.collection, collection),
              eq(s.workspaceDocuments.id, id),
            ),
          )
          .limit(1)
        return row ? toWorkspaceDocument(row) : undefined
      },
      async putWorkspaceDocument(doc) {
        rejectCrossWorkspace(workspaceId, doc.workspaceId)
        await db
          .insert(s.workspaceDocuments)
          .values({ ...doc, workspaceId })
          .onConflictDoUpdate({
            target: [
              s.workspaceDocuments.workspaceId,
              s.workspaceDocuments.collection,
              s.workspaceDocuments.id,
            ],
            set: { doc: doc.doc, updatedAt: doc.updatedAt },
          })
      },
      async deleteWorkspaceDocument(collection, id) {
        const deleted = await db
          .delete(s.workspaceDocuments)
          .where(
            and(
              W(s.workspaceDocuments),
              eq(s.workspaceDocuments.collection, collection),
              eq(s.workspaceDocuments.id, id),
            ),
          )
          .returning({ id: s.workspaceDocuments.id })
        return deleted.length > 0
      },
      async createConnectAttempt(attempt) {
        rejectCrossWorkspace(workspaceId, attempt.workspaceId)
        const inserted = await db
          .insert(s.connectAttempts)
          .values({ ...attempt, workspaceId })
          .onConflictDoNothing()
          .returning()
        if (inserted[0]) return { attempt: connectAttemptFromRow(inserted[0]), created: true }
        const [existing] = await db
          .select()
          .from(s.connectAttempts)
          .where(
            and(
              W(s.connectAttempts),
              eq(s.connectAttempts.actorId, attempt.actorId),
              eq(s.connectAttempts.idempotencyKey, attempt.idempotencyKey),
            ),
          )
          .limit(1)
        if (!existing) throw new Error('Connect attempt id collision')
        return { attempt: connectAttemptFromRow(existing), created: false }
      },
      async getConnectAttempt(id) {
        const [row] = await db
          .select()
          .from(s.connectAttempts)
          .where(and(W(s.connectAttempts), eq(s.connectAttempts.id, id)))
          .limit(1)
        return row ? connectAttemptFromRow(row) : undefined
      },
      async listConnectAttempts(actorId) {
        const rows = await db
          .select()
          .from(s.connectAttempts)
          .where(and(W(s.connectAttempts), eq(s.connectAttempts.actorId, actorId)))
          .orderBy(desc(s.connectAttempts.createdAt))
          .limit(10)
        return rows.map(connectAttemptFromRow)
      },
      async transitionConnectAttempt(id, change) {
        // Compare-and-set on the stored state, so two callbacks cannot both complete it.
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const [row] = await db
            .select()
            .from(s.connectAttempts)
            .where(and(W(s.connectAttempts), eq(s.connectAttempts.id, id)))
            .limit(1)
          if (!row) return undefined
          const current = connectAttemptFromRow(row)
          if (
            !canTransitionAttempt(current.state, change.state) &&
            !canAnnotateRetryableAttempt(current.state, change)
          )
            return undefined
          const updated = await db
            .update(s.connectAttempts)
            .set({
              state: change.state,
              updatedAt: change.at,
              ...(change.state === 'COMPLETED_AUTHORIZED'
                ? { failureCode: null }
                : change.failureCode !== undefined
                  ? { failureCode: change.failureCode }
                  : {}),
              ...(change.connectionId !== undefined ? { connectionId: change.connectionId } : {}),
            })
            .where(
              and(
                W(s.connectAttempts),
                eq(s.connectAttempts.id, id),
                eq(s.connectAttempts.state, current.state),
              ),
            )
            .returning()
          if (updated[0]) return connectAttemptFromRow(updated[0])
        }
        return undefined
      },
      async getConnectionPause(connectionId) {
        const [row] = await db
          .select()
          .from(s.connectionPauses)
          .where(and(W(s.connectionPauses), eq(s.connectionPauses.connectionId, connectionId)))
          .limit(1)
        return row
          ? { connectionId: row.connectionId, pausedBy: row.pausedBy, pausedAt: iso(row.pausedAt) }
          : undefined
      },
      async setConnectionPause(pause) {
        await db
          .insert(s.connectionPauses)
          .values({ ...pause, workspaceId })
          .onConflictDoUpdate({
            target: s.connectionPauses.connectionId,
            set: { pausedBy: pause.pausedBy, pausedAt: pause.pausedAt },
            setWhere: W(s.connectionPauses),
          })
      },
      async clearConnectionPause(connectionId) {
        const deleted = await db
          .delete(s.connectionPauses)
          .where(and(W(s.connectionPauses), eq(s.connectionPauses.connectionId, connectionId)))
          .returning({ id: s.connectionPauses.connectionId })
        return deleted.length > 0
      },
      async listConnectionPauses() {
        const rows = await db.select().from(s.connectionPauses).where(W(s.connectionPauses))
        return rows.map((row) => ({
          connectionId: row.connectionId,
          pausedBy: row.pausedBy,
          pausedAt: iso(row.pausedAt),
        }))
      },
      async getStaleDealPolicy() {
        const [row] = await db
          .select()
          .from(s.staleDealPolicies)
          .where(W(s.staleDealPolicies))
          .limit(1)
        if (!row) return undefined
        const parsed = parseStaleDealPolicy(row.policy)
        // A stored policy that no longer parses is ignored, so the default applies.
        if ('error' in parsed) return undefined
        return { policy: parsed.policy, updatedBy: row.updatedBy, updatedAt: iso(row.updatedAt) }
      },
      async getDealCyclePolicy() {
        const [row] = await db
          .select()
          .from(s.dealCyclePolicies)
          .where(W(s.dealCyclePolicies))
          .limit(1)
        if (!row) return undefined
        const policy = parseDealCyclePolicy(row.policy)
        if (!policy) return undefined
        return { policy, updatedBy: row.updatedBy, updatedAt: iso(row.updatedAt) }
      },
      async setDealCyclePolicy(stored) {
        const values = {
          workspaceId,
          policy: stored.policy,
          updatedBy: stored.updatedBy,
          updatedAt: stored.updatedAt,
        }
        await db
          .insert(s.dealCyclePolicies)
          .values(values)
          .onConflictDoUpdate({
            target: s.dealCyclePolicies.workspaceId,
            set: {
              policy: values.policy,
              updatedBy: values.updatedBy,
              updatedAt: values.updatedAt,
            },
          })
      },
      async getMailSlaPolicy() {
        const [row] = await db.select().from(s.mailSlaPolicies).where(W(s.mailSlaPolicies)).limit(1)
        if (!row) return undefined
        const policy = parseMailSlaPolicy(row.policy)
        if (!policy) return undefined
        return { policy, updatedBy: row.updatedBy, updatedAt: iso(row.updatedAt) }
      },
      async setMailSlaPolicy(stored) {
        const values = {
          workspaceId,
          policy: stored.policy,
          updatedBy: stored.updatedBy,
          updatedAt: stored.updatedAt,
        }
        await db
          .insert(s.mailSlaPolicies)
          .values(values)
          .onConflictDoUpdate({
            target: s.mailSlaPolicies.workspaceId,
            set: {
              policy: values.policy,
              updatedBy: values.updatedBy,
              updatedAt: values.updatedAt,
            },
          })
      },
      async setStaleDealPolicy(stored) {
        const values = {
          workspaceId,
          policy: stored.policy,
          updatedBy: stored.updatedBy,
          updatedAt: stored.updatedAt,
        }
        await db
          .insert(s.staleDealPolicies)
          .values(values)
          .onConflictDoUpdate({
            target: s.staleDealPolicies.workspaceId,
            set: {
              policy: values.policy,
              updatedBy: values.updatedBy,
              updatedAt: values.updatedAt,
            },
          })
      },

      async appendAudit(entry: Omit<AuditEntry, 'workspaceId'>) {
        await db.insert(s.auditLog).values({ ...entry, workspaceId })
      },
      async listAudit(target) {
        const where = target === undefined
          ? W(s.auditLog)
          : and(
              W(s.auditLog),
              eq(s.auditLog.targetType, target.targetType),
              eq(s.auditLog.targetId, target.targetId),
            )
        const rows = await db
          .select()
          .from(s.auditLog)
          .where(where)
          .orderBy(asc(s.auditLog.at))
        return rows.map((r) => ({
          ...r,
          action: r.action as AuditEntry['action'],
          at: iso(r.at),
          details: r.details as AuditEntry['details'],
        }))
      },
      async getConnectionAuditSummary(connectionId) {
        const scoped = and(
          W(s.auditLog),
          eq(s.auditLog.targetType, 'connection'),
          eq(s.auditLog.targetId, connectionId),
        )
        // Two index-backed single-row reads. Never pull the full source audit history.
        const [created, grants] = await Promise.all([
          db.select({ actorId: s.auditLog.actorId }).from(s.auditLog)
            .where(and(scoped, eq(s.auditLog.action, 'connection_created')))
            .orderBy(asc(s.auditLog.at), asc(s.auditLog.id))
            .limit(1),
          db.select({ grantedScopes: sql<string>`${s.auditLog.details}->>'grantedScopes'` })
            .from(s.auditLog)
            .where(and(
              scoped,
              inArray(s.auditLog.action, ['connection_created', 'credential_changed']),
              sql`jsonb_typeof(${s.auditLog.details}->'grantedScopes') = 'string'`,
            ))
            .orderBy(desc(s.auditLog.at), desc(s.auditLog.id))
            .limit(1),
        ])
        return {
          createdBy: created[0]?.actorId ?? null,
          grantedScopes: grants[0]?.grantedScopes ?? null,
        }
      },
      async listAuditPage(actions, limit, offset) {
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
            !Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid audit page')
        if (!actions.length) return { entries: [], total: 0 }
        const where = and(W(s.auditLog), inArray(s.auditLog.action, [...actions]))
        // Explicit column projection: sensitive JSON details never leave PostgreSQL for this feed.
        const [rows, totals] = await Promise.all([
          db.select({
            id: s.auditLog.id,
            actorId: s.auditLog.actorId,
            action: s.auditLog.action,
            targetType: s.auditLog.targetType,
            targetId: s.auditLog.targetId,
            at: s.auditLog.at,
          }).from(s.auditLog).where(where)
            .orderBy(desc(s.auditLog.at), desc(s.auditLog.id))
            .limit(limit).offset(offset),
          db.select({ total: count() }).from(s.auditLog).where(where),
        ])
        const total = Number(totals[0]?.total ?? 0)
        if (!Number.isSafeInteger(total) || total < 0) throw new Error('Invalid audit total')
        return {
          entries: rows.map((row) => ({
            ...row,
            action: row.action as AuditEntry['action'],
            targetType: row.targetType as AuditEntry['targetType'],
            at: iso(row.at),
          })),
          total,
        }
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
      async listSyncJobsPage(connectionId, limit, offset) {
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
            !Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid sync-job page')
        const where = and(W(s.syncJobs), eq(s.syncJobs.connectionId, connectionId))
        const [rows, totals] = await Promise.all([
          db.select().from(s.syncJobs).where(where)
            .orderBy(desc(s.syncJobs.startedAt), desc(s.syncJobs.id))
            .limit(limit).offset(offset),
          db.select({ total: count() }).from(s.syncJobs).where(where),
        ])
        const total = Number(totals[0]?.total ?? 0)
        if (!Number.isSafeInteger(total) || total < 0) throw new Error('Invalid sync-job total')
        return { jobs: rows.map(toSyncJob), total }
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
      async runSales(fn) {
        return db.transaction(async (tx) => {
          const writer = salesWriter(tx as unknown as AeraDatabase, workspaceId)
          return fn(writer, async (entry) => {
            await tx.insert(s.auditLog).values({ ...entry, workspaceId })
          })
        })
      },
      ...platformSqlMethods(db, workspaceId),
      work: () => drizzleWork(db, workspaceId),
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
    // parseFieldMaps deliberately returns a null-prototype dictionary to reject prototype
    // pollution. Drizzle's entity inspection requires a normal object for JSONB values.
    // Copy only at the persistence boundary; keep the untrusted parser's safeguards intact.
    fieldMaps: { ...(profile.fieldMaps ?? {}) },
    createdBy: profile.createdBy,
    createdAt: profile.createdAt,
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
    industry: workspace.industry ?? null,
    reportingPeriod: workspace.reportingPeriod ?? null,
    reconciliationThresholdPercent: workspace.reconciliationThresholdPercent ?? null,
    mainRevenueSource: workspace.mainRevenueSource ?? null,
    cacChannelPlans: workspace.cacChannelPlans ?? {},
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
    ...(isWorkspaceIndustry(row.industry) ? { industry: row.industry } : {}),
    ...(isWorkspaceReportingPeriod(row.reportingPeriod)
      ? { reportingPeriod: row.reportingPeriod }
      : {}),
    ...optional('reconciliationThresholdPercent', row.reconciliationThresholdPercent),
    ...optional('mainRevenueSource', row.mainRevenueSource),
    cacChannelPlans: row.cacChannelPlans,
  }
}
