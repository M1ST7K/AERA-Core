import { randomUUID } from 'node:crypto'
import type { RawIngestionEnvelope } from '@aera/connector-sdk'
import {
  dataQualityIssueKey,
  defaultRetentionPolicy,
  assertBusinessSourceSlotAvailable,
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
  type RetentionPolicy,
  type RetentionRunResult,
  type SourceAuthorityPolicy,
  type SyncJob,
  type Workspace,
  type WorkspaceMembership,
} from '@aera/domain'
import {
  ActiveSyncJobExistsError,
  assertBundleExtras,
  assertConnectionUpdateAllowed,
  claimedSyncJob,
  ConnectionUpdateError,
  PENDING_SYNC_STATES,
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
type InvestigationRow = typeof s.investigations.$inferSelect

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

function toInvestigation(row: InvestigationRow): Investigation {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    trigger: {
      kind: row.triggerKind as Investigation['trigger']['kind'],
      id: row.triggerId,
      type: row.triggerType,
    },
    titleKey: row.titleKey,
    status: row.status as Investigation['status'],
    period: { from: iso(row.periodFrom), to: iso(row.periodTo) },
    comparisonPeriod: { from: iso(row.comparisonFrom), to: iso(row.comparisonTo) },
    primaryMetricKey: row.primaryMetricKey,
    evidence: row.evidence as Investigation['evidence'],
    hypotheses: row.hypotheses as Investigation['hypotheses'],
    confidence: row.confidence as Investigation['confidence'],
    estimatedImpact: row.estimatedImpact as Investigation['estimatedImpact'],
    recommendations: row.recommendations as Investigation['recommendations'],
    createdBy: row.createdBy,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }
}

function toAlertRule(row: typeof s.alertRules.$inferSelect): AlertRule {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    enabled: row.enabled,
    kinds: row.kinds as AlertRule['kinds'],
    minimumSeverity: row.minimumSeverity as AlertRule['minimumSeverity'],
    destinations: row.destinations as AlertRule['destinations'],
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }
}

function toAlert(row: typeof s.alerts.$inferSelect): AlertInstance {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    ruleId: row.ruleId,
    fingerprint: row.fingerprint,
    kind: row.kind as AlertInstance['kind'],
    sourceType: row.sourceType as AlertInstance['sourceType'],
    sourceId: row.sourceId,
    severity: row.severity as AlertInstance['severity'],
    titleKey: row.titleKey,
    params: row.params as AlertInstance['params'],
    status: row.status as AlertInstance['status'],
    firstTriggeredAt: iso(row.firstTriggeredAt),
    lastTriggeredAt: iso(row.lastTriggeredAt),
    occurrences: row.occurrences,
    acknowledgedBy: row.acknowledgedBy,
    acknowledgedAt: isoOrNull(row.acknowledgedAt),
    resolvedAt: isoOrNull(row.resolvedAt),
    deliveries: row.deliveries as AlertInstance['deliveries'],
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
    await this.db.insert(s.workspaces).values(workspaceRow(workspace))
  }

  async createOwnedWorkspace(workspace: Workspace, ownerUserId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.insert(s.workspaces).values(workspaceRow(workspace))
      await tx
        .insert(s.workspaceMemberships)
        .values({ workspaceId: workspace.id, userId: ownerUserId, role: 'owner' })
    })
  }

  async addMembership(membership: WorkspaceMembership): Promise<void> {
    await this.db
      .insert(s.workspaceMemberships)
      .values(membership)
      .onConflictDoUpdate({
        target: [s.workspaceMemberships.workspaceId, s.workspaceMemberships.userId],
        set: { role: membership.role },
      })
  }

  async listMemberships(userId: string): Promise<WorkspaceMembership[]> {
    const rows = await this.db
      .select()
      .from(s.workspaceMemberships)
      .where(eq(s.workspaceMemberships.userId, userId))
    return rows.map((r) => ({ workspaceId: r.workspaceId, userId: r.userId, role: r.role }))
  }

  async listWorkspaceIds(): Promise<string[]> {
    const rows = await this.db.select({ id: s.workspaces.id }).from(s.workspaces)
    return rows.map((r) => r.id).sort()
  }

  async consumeOAuthTransaction(input: {
    providerKey: string
    stateHash: string
    at: string
  }): Promise<OAuthTransaction | undefined> {
    const [row] = await this.db
      .update(s.oauthTransactions)
      .set({ consumedAt: input.at })
      .where(
        and(
          eq(s.oauthTransactions.providerKey, input.providerKey),
          eq(s.oauthTransactions.stateHash, input.stateHash),
          isNull(s.oauthTransactions.consumedAt),
          gt(s.oauthTransactions.expiresAt, input.at),
        ),
      )
      .returning()
    if (!row) return undefined
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      providerKey: row.providerKey,
      actorId: row.actorId,
      connectionKind: row.connectionKind,
      stateHash: row.stateHash,
      requestedScopes: row.requestedScopes as string[],
      createdAt: iso(row.createdAt),
      expiresAt: iso(row.expiresAt),
      consumedAt: isoOrNull(row.consumedAt),
    }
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
      async saveOAuthTransaction(transaction) {
        rejectCrossWorkspace(workspaceId, transaction.workspaceId)
        await db.insert(s.oauthTransactions).values({
          id: transaction.id,
          workspaceId,
          providerKey: transaction.providerKey,
          actorId: transaction.actorId,
          connectionKind: transaction.connectionKind,
          stateHash: transaction.stateHash,
          requestedScopes: transaction.requestedScopes,
          createdAt: transaction.createdAt,
          expiresAt: transaction.expiresAt,
          consumedAt: transaction.consumedAt,
        })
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
      async createConnectionBundle({ connection, credential, audit, mapping, linkRules = [] }) {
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
              if (!workspace) throw new Error('Workspace not found')
              const [slot] = await tx
                .select({
                  used: count(),
                  maxPosition: max(s.connections.position),
                })
                .from(s.connections)
                .where(and(W(s.connections), eq(s.connections.kind, 'business')))
              const used = Number(slot?.used ?? 0)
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

      async getRetentionPolicy() {
        const [row] = await db
          .select()
          .from(s.retentionPolicies)
          .where(W(s.retentionPolicies))
          .limit(1)
        return row
          ? {
              workspaceId,
              rawEnvelopeDays: row.rawEnvelopeDays as RetentionPolicy['rawEnvelopeDays'],
              canonicalRecordDays:
                row.canonicalRecordDays as RetentionPolicy['canonicalRecordDays'],
              operationalSignalDays:
                row.operationalSignalDays as RetentionPolicy['operationalSignalDays'],
              updatedBy: row.updatedBy,
              updatedAt: iso(row.updatedAt),
            }
          : undefined
      },
      async saveRetentionPolicy(policy) {
        rejectCrossWorkspace(workspaceId, policy.workspaceId)
        await db
          .insert(s.retentionPolicies)
          .values(policy)
          .onConflictDoUpdate({
            target: s.retentionPolicies.workspaceId,
            set: {
              rawEnvelopeDays: policy.rawEnvelopeDays,
              canonicalRecordDays: policy.canonicalRecordDays,
              operationalSignalDays: policy.operationalSignalDays,
              updatedBy: policy.updatedBy,
              updatedAt: policy.updatedAt,
            },
          })
      },
      async applyRetention(at): Promise<RetentionRunResult> {
        const policy =
          (await repo.getRetentionPolicy()) ?? defaultRetentionPolicy(workspaceId, 'system', at)
        const nowMs = Date.parse(at)
        const cutoff = (days: number) => new Date(nowMs - days * 86_400_000).toISOString()
        return db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL aera.tenant_purge = 'on'`)
          const rawDeleted = await tx
            .delete(s.rawIngestionEnvelopes)
            .where(
              and(
                W(s.rawIngestionEnvelopes),
                lt(s.rawIngestionEnvelopes.receivedAt, cutoff(policy.rawEnvelopeDays)),
              ),
            )
            .returning({ id: s.rawIngestionEnvelopes.id })
          const operationalDeleted = await tx
            .delete(s.canonicalRecords)
            .where(
              and(
                W(s.canonicalRecords),
                eq(s.canonicalRecords.canonicalType, 'operational_signal'),
                lt(s.canonicalRecords.occurredAt, cutoff(policy.operationalSignalDays)),
              ),
            )
            .returning({ id: s.canonicalRecords.id })
          const canonicalDeleted = await tx
            .delete(s.canonicalRecords)
            .where(
              and(
                W(s.canonicalRecords),
                ne(s.canonicalRecords.canonicalType, 'operational_signal'),
                lt(s.canonicalRecords.occurredAt, cutoff(policy.canonicalRecordDays)),
              ),
            )
            .returning({ id: s.canonicalRecords.id })
          return {
            workspaceId,
            rawEnvelopesDeleted: rawDeleted.length,
            canonicalRecordsDeleted: canonicalDeleted.length,
            operationalSignalsDeleted: operationalDeleted.length,
            ranAt: at,
          }
        })
      },
      async deleteProviderDerivedData(at): Promise<PrivacyDeleteResult> {
        return db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL aera.tenant_purge = 'on'`)
          const [connections, raw, records, investigations, alerts, issues] = await Promise.all([
            tx.select({ id: s.connections.id }).from(s.connections).where(W(s.connections)),
            tx
              .select({ id: s.rawIngestionEnvelopes.id })
              .from(s.rawIngestionEnvelopes)
              .where(W(s.rawIngestionEnvelopes)),
            tx
              .select({ id: s.canonicalRecords.id })
              .from(s.canonicalRecords)
              .where(W(s.canonicalRecords)),
            tx
              .select({ id: s.investigations.id })
              .from(s.investigations)
              .where(W(s.investigations)),
            tx.select({ id: s.alerts.id }).from(s.alerts).where(W(s.alerts)),
            tx
              .select({ id: s.dataQualityIssues.id })
              .from(s.dataQualityIssues)
              .where(W(s.dataQualityIssues)),
          ])
          await tx.delete(s.oauthTransactions).where(W(s.oauthTransactions))
          await tx.delete(s.investigations).where(W(s.investigations))
          await tx.delete(s.alerts).where(W(s.alerts))
          await tx.delete(s.dataQualityIssues).where(W(s.dataQualityIssues))
          await tx.delete(s.metricFacts).where(W(s.metricFacts))
          await tx.delete(s.authorityPolicies).where(W(s.authorityPolicies))
          await tx.delete(s.connections).where(W(s.connections))
          return {
            workspaceId,
            connectionsDeleted: connections.length,
            rawEnvelopesDeleted: raw.length,
            canonicalRecordsDeleted: records.length,
            investigationsDeleted: investigations.length,
            alertsDeleted: alerts.length,
            dataQualityIssuesDeleted: issues.length,
            completedAt: at,
          }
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
      async replaceBusinessGraphEdges(edges: readonly BusinessGraphEdge[]) {
        if (edges.some((edge) => edge.workspaceId !== workspaceId))
          throw new Error('Cross-workspace write rejected')
        const recordIds = [
          ...new Set(edges.flatMap((edge) => [edge.fromRecordId, edge.toRecordId])),
        ]
        const connectionIds = [
          ...new Set(
            edges.map((edge) => edge.sourceConnectionId).filter((id): id is string => id !== null),
          ),
        ]
        const [records, connections] = await Promise.all([
          recordIds.length
            ? db
                .select({ id: s.canonicalRecords.id })
                .from(s.canonicalRecords)
                .where(and(W(s.canonicalRecords), inArray(s.canonicalRecords.id, recordIds)))
            : Promise.resolve([]),
          connectionIds.length
            ? db
                .select({ id: s.connections.id })
                .from(s.connections)
                .where(and(W(s.connections), inArray(s.connections.id, connectionIds)))
            : Promise.resolve([]),
        ])
        if (records.length !== recordIds.length || connections.length !== connectionIds.length)
          throw new Error('Cross-workspace graph edge rejected')
        await db.transaction(async (tx) => {
          await tx.delete(s.businessGraphEdges).where(W(s.businessGraphEdges))
          if (edges.length > 0)
            await tx.insert(s.businessGraphEdges).values(
              edges.map((edge) => ({
                workspaceId,
                fromRecordId: edge.fromRecordId,
                toRecordId: edge.toRecordId,
                relationType: edge.relationType,
                sourceConnectionId: edge.sourceConnectionId,
                attributionMethod: edge.attributionMethod,
                confidence: edge.confidence,
                validFrom: edge.validFrom,
                validTo: edge.validTo,
                calculatedAt: edge.calculatedAt,
              })),
            )
        })
      },
      async listBusinessGraphEdges() {
        const rows = await db
          .select()
          .from(s.businessGraphEdges)
          .where(W(s.businessGraphEdges))
          .orderBy(asc(s.businessGraphEdges.fromRecordId), asc(s.businessGraphEdges.toRecordId))
        return rows.map((row): BusinessGraphEdge => ({
          workspaceId: row.workspaceId,
          fromRecordId: row.fromRecordId,
          toRecordId: row.toRecordId,
          relationType: row.relationType as BusinessGraphEdge['relationType'],
          sourceConnectionId: row.sourceConnectionId,
          attributionMethod: row.attributionMethod as BusinessGraphEdge['attributionMethod'],
          confidence: 1,
          validFrom: iso(row.validFrom),
          validTo: isoOrNull(row.validTo),
          calculatedAt: iso(row.calculatedAt),
        }))
      },
      async saveInvestigation(investigation) {
        rejectCrossWorkspace(workspaceId, investigation.workspaceId)
        await db.insert(s.investigations).values({
          id: investigation.id,
          workspaceId,
          triggerKind: investigation.trigger.kind,
          triggerId: investigation.trigger.id,
          triggerType: investigation.trigger.type,
          titleKey: investigation.titleKey,
          status: investigation.status,
          periodFrom: investigation.period.from,
          periodTo: investigation.period.to,
          comparisonFrom: investigation.comparisonPeriod.from,
          comparisonTo: investigation.comparisonPeriod.to,
          primaryMetricKey: investigation.primaryMetricKey,
          evidence: investigation.evidence,
          hypotheses: investigation.hypotheses,
          confidence: investigation.confidence,
          estimatedImpact: investigation.estimatedImpact,
          recommendations: investigation.recommendations,
          createdBy: investigation.createdBy,
          createdAt: investigation.createdAt,
          updatedAt: investigation.updatedAt,
        })
      },
      async getInvestigation(id) {
        const [row] = await db
          .select()
          .from(s.investigations)
          .where(and(W(s.investigations), eq(s.investigations.id, id)))
          .limit(1)
        return row ? toInvestigation(row) : undefined
      },
      async listInvestigations() {
        const rows = await db
          .select()
          .from(s.investigations)
          .where(W(s.investigations))
          .orderBy(desc(s.investigations.createdAt))
        return rows.map(toInvestigation)
      },

      async saveAlertRule(rule) {
        rejectCrossWorkspace(workspaceId, rule.workspaceId)
        const { workspaceId: _workspaceId, ...values } = rule
        await db
          .insert(s.alertRules)
          .values({ workspaceId, ...values })
          .onConflictDoUpdate({
            target: s.alertRules.id,
            set: {
              name: rule.name,
              enabled: rule.enabled,
              kinds: rule.kinds,
              minimumSeverity: rule.minimumSeverity,
              destinations: rule.destinations,
              updatedAt: rule.updatedAt,
            },
            setWhere: W(s.alertRules),
          })
      },
      async getAlertRule(id) {
        const [row] = await db
          .select()
          .from(s.alertRules)
          .where(and(W(s.alertRules), eq(s.alertRules.id, id)))
          .limit(1)
        return row ? toAlertRule(row) : undefined
      },
      async listAlertRules() {
        const rows = await db
          .select()
          .from(s.alertRules)
          .where(W(s.alertRules))
          .orderBy(asc(s.alertRules.createdAt))
        return rows.map(toAlertRule)
      },
      async saveAlert(alert) {
        rejectCrossWorkspace(workspaceId, alert.workspaceId)
        const { workspaceId: _workspaceId, ...values } = alert
        const [row] = await db
          .insert(s.alerts)
          .values({ workspaceId, ...values })
          .onConflictDoNothing({ target: s.alerts.id })
          .returning()
        if (row) return toAlert(row)
        const existing = await repo.getAlert(alert.id)
        if (!existing) throw new Error('Alert save failed')
        return existing
      },
      async getAlert(id) {
        const [row] = await db
          .select()
          .from(s.alerts)
          .where(and(W(s.alerts), eq(s.alerts.id, id)))
          .limit(1)
        return row ? toAlert(row) : undefined
      },
      async listAlerts() {
        const rows = await db
          .select()
          .from(s.alerts)
          .where(W(s.alerts))
          .orderBy(desc(s.alerts.lastTriggeredAt))
        return rows.map(toAlert)
      },
      async acknowledgeAlert(id, actorId, at) {
        const [row] = await db
          .update(s.alerts)
          .set({ status: 'acknowledged', acknowledgedBy: actorId, acknowledgedAt: at })
          .where(and(W(s.alerts), eq(s.alerts.id, id)))
          .returning()
        return row ? toAlert(row) : undefined
      },
      async resolveAlert(id, _actorId, at) {
        const [row] = await db
          .update(s.alerts)
          .set({ status: 'resolved', resolvedAt: at })
          .where(and(W(s.alerts), eq(s.alerts.id, id)))
          .returning()
        return row ? toAlert(row) : undefined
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

function workspaceRow(workspace: Workspace): typeof s.workspaces.$inferInsert {
  return {
    id: workspace.id,
    name: workspace.name,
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
