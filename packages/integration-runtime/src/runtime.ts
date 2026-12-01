import { randomUUID } from 'node:crypto'
import {
  aeraTrackingConnector,
  trackingEventToRaw,
  type TrackingEvent,
} from '@aera/connector-aera-tracking'
import type {
  ConnectorDefinition,
  ConnectorLogger,
  CredentialStore,
  WebhookRequest,
} from '@aera/connector-sdk'
import {
  assertCanAddBusinessConnection,
  occupiesSourceSlot,
  type Connection,
  type ConnectionCategory,
  type ConnectionKind,
  type CrossConnectionLinkRule,
  type MappingProfile,
  type SyncJob,
} from '@aera/domain'
import {
  ingestEvents,
  processWebhook,
  runSync,
  type SuccessfulSyncExtension,
  type SuccessfulSyncExtensionInput,
  type SyncPolicy,
  type TenantStore,
  type WorkspaceRepository,
} from '@aera/ingestion'
import { CredentialVault } from './vault'

export type ConnectorResolver = (connection: Connection) => ConnectorDefinition | undefined
export type SuccessfulSyncHookInput = SuccessfulSyncExtensionInput
export type SuccessfulSyncHook = SuccessfulSyncExtension

export const noopLogger: ConnectorLogger = { info() {}, warn() {}, error() {} }

/**
 * Composition root for integrations. This is the only layer (with apps/worker) allowed to
 * import concrete connector packages (blueprint §111).
 */
export class IntegrationRuntime {
  readonly store: TenantStore
  readonly vault: CredentialVault
  private readonly connectors = new Map<string, ConnectorDefinition>()
  private readonly resolver: ConnectorResolver | undefined
  private readonly now: () => Date
  private readonly logger: ConnectorLogger
  private readonly afterSuccessfulSync: SuccessfulSyncHook | undefined
  readonly syncPolicy: Partial<SyncPolicy>

  constructor(options: {
    store: TenantStore
    vault?: CredentialVault
    resolver?: ConnectorResolver
    now?: () => Date
    logger?: ConnectorLogger
    syncPolicy?: Partial<SyncPolicy>
    /** Optional non-critical enrichment executed before a successful sync releases its lease. */
    afterSuccessfulSync?: SuccessfulSyncHook
  }) {
    this.store = options.store
    this.vault = options.vault ?? new CredentialVault()
    this.resolver = options.resolver
    this.now = options.now ?? (() => new Date())
    this.logger = options.logger ?? noopLogger
    this.syncPolicy = options.syncPolicy ?? {}
    this.afterSuccessfulSync = options.afterSuccessfulSync
  }

  /** Connectors are bound per connection (the same provider may be connected several times). */
  bindConnector(connectionId: string, connector: ConnectorDefinition): void {
    this.connectors.set(connectionId, connector)
  }

  connectorFor(connection: Connection): ConnectorDefinition {
    const connector = this.connectors.get(connection.id) ?? this.resolver?.(connection)
    if (!connector)
      throw new Error(
        `No connector registered for provider ${connection.providerKey} (connection ${connection.id})`,
      )
    return connector
  }

  async addConnection(
    repo: WorkspaceRepository,
    input: {
      connector: ConnectorDefinition
      kind?: ConnectionKind
      displayName: string
      accountDescriptor?: string
      /** Only use a stable account/dataset ID verified by the provider adapter. */
      sourceIdentity?: string
      category?: ConnectionCategory
      credentials: Record<string, string>
      actorId: string
      id?: string
      config?: Record<string, unknown>
      /** Safe non-secret metadata persisted with the immutable creation audit event. */
      auditDetails?: Record<string, string | number | boolean | null>
      /** Mapping version 1, committed atomically with the connection. */
      mapping?: Pick<MappingProfile, 'statusMaps' | 'requiredFields'> &
        Partial<Pick<MappingProfile, 'fieldMaps'>>
      linkRules?: Array<Omit<CrossConnectionLinkRule, 'id' | 'workspaceId' | 'fromConnectionId'>>
    },
  ): Promise<Connection> {
    const workspace = await repo.getWorkspace()
    const existing = await repo.listConnections()
    const kind = input.kind ?? 'business'
    const verifiedIdentity = input.sourceIdentity?.trim()
    const hasControlCharacter = verifiedIdentity
      ? Array.from(verifiedIdentity).some((character) => character.charCodeAt(0) < 0x20)
      : false
    if (
      input.sourceIdentity !== undefined &&
      (!verifiedIdentity || verifiedIdentity.length > 200 || hasControlCharacter)
    )
      throw new Error('Invalid verified source identity')
    // Report duplicates before the business-slot entitlement. This is a UX precheck:
    // the partial UNIQUE index in persistence remains the atomic race authority.
    if (
      verifiedIdentity &&
      existing.some(
        (connection) =>
          connection.health.status !== 'disconnected' &&
          connection.sourceIdentity === `${input.connector.key}:${verifiedIdentity}`,
      )
    )
      throw new Error('Connection already exists')
    // A payment-only source (bank statement, acquiring) is business data without a plan slot.
    if (occupiesSourceSlot({ kind, capabilities: input.connector.capabilities }))
      assertCanAddBusinessConnection(workspace, existing)
    const at = this.now().toISOString()
    const connection: Connection = {
      id: input.id ?? `conn_${randomUUID()}`,
      workspaceId: repo.workspaceId,
      kind,
      position:
        kind === 'business'
          ? existing.filter((c) => c.kind === 'business').length + 1
          : 100 + existing.length,
      providerKey: input.connector.key,
      providerVersion: input.connector.version,
      displayName: input.displayName,
      accountDescriptor: input.accountDescriptor ?? input.displayName,
      ...(verifiedIdentity ? { sourceIdentity: `${input.connector.key}:${verifiedIdentity}` } : {}),
      category: input.category ?? input.connector.categories[0] ?? 'other',
      capabilities: input.connector.capabilities,
      // A provisioned webhook needs a real, normalized delivery before it can be healthy.
      health: {
        status: input.connector.key === 'generic-webhook' ? 'action_required' : 'syncing',
        errorCount: 0,
      },
      createdAt: at,
      ...(input.config ? { config: input.config } : {}),
    }
    const credential = this.vault.seal(
      {
        workspaceId: repo.workspaceId,
        connectionId: connection.id,
        providerKey: connection.providerKey,
      },
      input.credentials,
      at,
    )
    const created = await repo.createConnectionBundle({
      connection,
      credential,
      audit: {
        id: randomUUID(),
        actorId: input.actorId,
        action: 'connection_created',
        targetType: 'connection',
        targetId: connection.id,
        at,
        details: {
          ...(input.auditDetails ?? {}),
          providerKey: connection.providerKey,
          kind,
          mappingVersion: input.mapping ? 1 : null,
          linkRules: input.linkRules?.length ?? 0,
        },
      },
      ...(input.mapping
        ? {
            mapping: {
              ...input.mapping,
              id: randomUUID(),
              workspaceId: repo.workspaceId,
              connectionId: connection.id,
              version: 1,
              createdAt: at,
              createdBy: input.actorId,
            },
          }
        : {}),
      linkRules: (input.linkRules ?? []).map((rule) => ({
        ...rule,
        id: `link_${randomUUID()}`,
        workspaceId: repo.workspaceId,
        fromConnectionId: connection.id,
      })),
    })
    await repo.appendAudit({
      id: `value_event:CONNECTION_CREATED:${created.id}`,
      actorId: input.actorId,
      action: 'value_event_recorded',
      targetType: 'connection',
      targetId: created.id,
      at,
      details: { kind: 'CONNECTION_CREATED' },
    })
    this.bindConnector(created.id, input.connector)
    return created
  }

  async removeConnection(
    repo: WorkspaceRepository,
    connectionId: string,
    actorId: string,
  ): Promise<void> {
    const connection = await repo.getConnection(connectionId)
    const connector = connection
      ? (this.connectors.get(connectionId) ?? this.resolver?.(connection))
      : undefined
    if (!connection) return
    if (connector?.unregisterWebhooks) {
      await connector
        .unregisterWebhooks(await this.contextFor(repo, connection))
        .catch(() => undefined)
    }
    const disconnect = async () => {
      const group = this.airtableGrantId(connection)
      if (group) {
        const members = await this.airtableGrantMembers(repo, connection, group)
        // Transfer the ONE current token row to a successor before deleting
        // its custodian, under the same grant-wide advisory lock.
        if (members[0]?.id === connectionId && members[1]) {
          const next = members[1]
          const tokens = await this.vault.get(repo, {
            workspaceId: repo.workspaceId,
            connectionId,
          })
          await this.vault.put(
            repo,
            {
              workspaceId: repo.workspaceId,
              connectionId: next.id,
              providerKey: next.providerKey,
            },
            tokens,
            this.now().toISOString(),
          )
        }
      }
      await this.vault.delete(repo, { workspaceId: repo.workspaceId, connectionId })
      this.connectors.delete(connectionId)
      await repo.saveConnection({
        ...connection,
        health: { ...connection.health, status: 'disconnected' },
      })
    }
    const grantId = this.airtableGrantId(connection)
    if (grantId) await repo.withCredentialLock('airtable-grant:' + grantId, disconnect)
    else await disconnect()
    await repo.appendAudit({
      id: randomUUID(),
      actorId,
      action: 'connection_removed',
      targetType: 'connection',
      targetId: connectionId,
      at: this.now().toISOString(),
      details: {},
    })
  }

  async saveMapping(
    repo: WorkspaceRepository,
    profile: Omit<MappingProfile, 'id' | 'workspaceId' | 'createdAt'>,
    actorId: string,
  ) {
    const at = this.now().toISOString()
    await repo.saveMapping({
      ...profile,
      id: randomUUID(),
      workspaceId: repo.workspaceId,
      createdAt: at,
    })
    await repo.appendAudit({
      id: randomUUID(),
      actorId,
      action: 'mapping_changed',
      targetType: 'connection',
      targetId: profile.connectionId,
      at,
      details: { version: profile.version },
    })
  }

  /** Airtable OAuth grants rotate refresh tokens; one grant must have one rotation lock. */
  private airtableGrantId(connection: Connection): string | null {
    const config = connection.config
    const auth = config?.['auth']
    const raw = config?.['oauthGrantId']
    if (
      connection.providerKey !== 'rest-api' ||
      config?.['template'] !== 'airtable' ||
      !auth ||
      typeof auth !== 'object' ||
      Array.isArray(auth) ||
      (auth as Record<string, unknown>)['kind'] !== 'oauth2' ||
      (auth as Record<string, unknown>)['client'] !== 'airtable' ||
      typeof raw !== 'string' ||
      !/^ag_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(raw)
    )
      return null
    return raw
  }

  private async airtableGrantMembers(
    repo: WorkspaceRepository,
    connection: Connection,
    grantId: string,
  ): Promise<Connection[]> {
    const members = (await repo.listConnections())
      .filter(
        (member) =>
          member.workspaceId === repo.workspaceId &&
          member.health.status !== 'disconnected' &&
          this.airtableGrantId(member) === grantId,
      )
      // Keep the earliest active source as the grant token custodian.
      .sort(
        (left, right) =>
          left.createdAt.localeCompare(right.createdAt) ||
          left.position - right.position ||
          left.id.localeCompare(right.id),
      )
    if (!members.some((member) => member.id === connection.id))
      throw new Error('Active Airtable OAuth grant membership is unavailable')
    return members
  }

  /** Legacy/non-Airtable vault entries remain independent. A batch grant uses the
   * same tenant-scoped lock across API/worker and all table connections. */
  credentialStore(repo: WorkspaceRepository, connection: Connection): CredentialStore {
    const ref = { workspaceId: repo.workspaceId, connectionId: connection.id }
    const grantId = this.airtableGrantId(connection)
    if (!grantId)
      return {
        load: () => this.vault.get(repo, ref),
        save: (credentials) =>
          this.vault.put(
            repo,
            { ...ref, providerKey: connection.providerKey },
            credentials,
            this.now().toISOString(),
          ),
        exclusive: (fn) => repo.withCredentialLock(connection.id, fn),
      }

    // One authoritative encrypted token row per consented OAuth grant.
    // Rotation is a single durable write, not a fanout proportional to table count.
    const custodian = async () => {
      const members = await this.airtableGrantMembers(repo, connection, grantId)
      const first = members[0]
      if (!first) throw new Error('Active Airtable token custodian unavailable')
      return first
    }
    return {
      load: async () =>
        this.vault.get(repo, {
          workspaceId: repo.workspaceId,
          connectionId: (await custodian()).id,
        }),
      save: async (credentials) => {
        // OAuth refresh calls this under the shared exclusive grant lock.
        const keeper = await custodian()
        await this.vault.put(
          repo,
          {
            workspaceId: repo.workspaceId,
            connectionId: keeper.id,
            providerKey: keeper.providerKey,
          },
          credentials,
          this.now().toISOString(),
        )
      },
      exclusive: (fn) => repo.withCredentialLock('airtable-grant:' + grantId, fn),
    }
  }

  private async depsFor(repo: WorkspaceRepository, connectionId: string) {
    const connection = await repo.getConnection(connectionId)
    if (!connection) throw new Error('Connection not found in workspace')
    const credentialStore = this.credentialStore(repo, connection)
    return {
      repo,
      connector: this.connectorFor(connection),
      credentials: await credentialStore.load(),
      credentialStore,
      // Rates are scoped to the physical Airtable BASE across all workspaces and
      // API/worker processes, not per source or per OAuth grant.
      providerRequestGate: <T>(baseId: string, send: () => Promise<T & { status: number }>) =>
        repo.withAirtableRequestGate(baseId, send),
      scopedRequestGate: <T>(
        scopeHash: string,
        intervalMs: number,
        send: () => Promise<T & { status: number }>,
      ) => repo.withScopedProviderRequestGate(scopeHash, intervalMs, send),
      reloadCredentials: () => credentialStore.load(),
      ...(this.afterSuccessfulSync ? { afterSuccessfulSync: this.afterSuccessfulSync } : {}),
      now: this.now,
      newId: randomUUID,
      logger: this.logger,
      policy: this.syncPolicy,
    }
  }

  private async contextFor(repo: WorkspaceRepository, connection: Connection) {
    const credentialStore = this.credentialStore(repo, connection)
    return {
      workspaceId: repo.workspaceId,
      connectionId: connection.id,
      credentials: await credentialStore.load(),
      credentialStore,
      scopedRequestGate: <T>(
        scopeHash: string,
        intervalMs: number,
        send: () => Promise<T & { status: number }>,
      ) => repo.withScopedProviderRequestGate(scopeHash, intervalMs, send),
      config: connection.config ?? {},
      historyFrom: this.now().toISOString(),
      now: this.now,
      logger: this.logger,
    }
  }

  async sync(
    repo: WorkspaceRepository,
    connectionId: string,
    kind: 'initial' | 'incremental' | 'reconciliation' = 'incremental',
    queuedJob?: SyncJob,
  ) {
    return runSync(await this.depsFor(repo, connectionId), connectionId, kind, queuedJob)
  }

  async webhook(repo: WorkspaceRepository, connectionId: string, request: WebhookRequest) {
    return processWebhook(await this.depsFor(repo, connectionId), connectionId, request)
  }

  /** Tracking intake: events come from the public snippet, already validated by the API. */
  async ingestTracking(
    repo: WorkspaceRepository,
    connectionId: string,
    events: readonly TrackingEvent[],
  ) {
    const connection = await repo.getConnection(connectionId)
    if (!connection || connection.providerKey !== aeraTrackingConnector.key)
      throw new Error('Not a tracking connection')
    const stats = await ingestEvents(
      { repo, connection, connector: aeraTrackingConnector, now: this.now, newId: randomUUID },
      events.map(trackingEventToRaw),
    )
    const at = this.now().toISOString()
    await repo.saveConnection({
      ...connection,
      health: {
        ...connection.health,
        status: 'healthy',
        lastWebhookAt: at,
        lastIncrementalSyncAt: at,
      },
    })
    return stats
  }
}
