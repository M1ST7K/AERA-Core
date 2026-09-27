import { randomUUID } from 'node:crypto'
import {
  aeraTrackingConnector,
  trackingEventToRaw,
  type TrackingEvent,
} from '@aera/connector-aera-tracking'
import {
  ConnectorError,
  type ConnectorCredentials,
  type ConnectorDefinition,
  type ConnectorLogger,
  type WebhookRequest,
} from '@aera/connector-sdk'
import {
  assertCanAddBusinessConnection,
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
  type SyncPolicy,
  type TenantStore,
  type WorkspaceRepository,
} from '@aera/ingestion'
import { CredentialVault } from './vault'

export type ConnectorResolver = (connection: Connection) => ConnectorDefinition | undefined

export const noopLogger: ConnectorLogger = { info() {}, warn() {}, error() {} }

const CREDENTIAL_REFRESH_SKEW_MS = 2 * 60_000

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
  readonly syncPolicy: Partial<SyncPolicy>

  constructor(options: {
    store: TenantStore
    vault?: CredentialVault
    resolver?: ConnectorResolver
    now?: () => Date
    logger?: ConnectorLogger
    syncPolicy?: Partial<SyncPolicy>
  }) {
    this.store = options.store
    this.vault = options.vault ?? new CredentialVault()
    this.resolver = options.resolver
    this.now = options.now ?? (() => new Date())
    this.logger = options.logger ?? noopLogger
    this.syncPolicy = options.syncPolicy ?? {}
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
      category?: ConnectionCategory
      credentials: Record<string, string>
      credentialExpiresAt?: string
      actorId: string
      id?: string
      config?: Record<string, unknown>
      /** Mapping version 1, committed atomically with the connection. */
      mapping?: Pick<MappingProfile, 'statusMaps' | 'requiredFields'> &
        Partial<Pick<MappingProfile, 'fieldMaps'>>
      linkRules?: Array<Omit<CrossConnectionLinkRule, 'id' | 'workspaceId' | 'fromConnectionId'>>
    },
  ): Promise<Connection> {
    const workspace = await repo.getWorkspace()
    const existing = await repo.listConnections()
    const kind = input.kind ?? 'business'
    if (kind === 'business') assertCanAddBusinessConnection(workspace, existing)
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
      category: input.category ?? input.connector.categories[0] ?? 'other',
      capabilities: input.connector.capabilities,
      health: {
        status: 'syncing',
        errorCount: 0,
        ...(input.credentialExpiresAt ? { tokenExpiresAt: input.credentialExpiresAt } : {}),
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
      undefined,
      { expiresAt: input.credentialExpiresAt ?? null },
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
    await this.vault.delete(repo, { workspaceId: repo.workspaceId, connectionId })
    this.connectors.delete(connectionId)
    await repo.saveConnection({
      ...connection,
      health: { ...connection.health, status: 'disconnected' },
    })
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

  private async credentialsFor(
    repo: WorkspaceRepository,
    connection: Connection,
    connector: ConnectorDefinition,
  ): Promise<ConnectorCredentials> {
    const ref = { workspaceId: repo.workspaceId, connectionId: connection.id }
    let stored
    let credentials: ConnectorCredentials
    try {
      ;[stored, credentials] = await Promise.all([
        this.vault.raw(repo, ref),
        this.vault.get(repo, ref),
      ])
    } catch {
      throw new ConnectorError(
        'CREDENTIAL_DECRYPT_FAILED',
        'Stored connector credentials could not be decrypted',
      )
    }
    if (!stored?.expiresAt || !connector.refreshCredentials) return credentials
    const expiresAt = Date.parse(stored.expiresAt)
    if (Number.isFinite(expiresAt) && expiresAt - this.now().getTime() > CREDENTIAL_REFRESH_SKEW_MS)
      return credentials

    const refreshed = await connector.refreshCredentials({
      workspaceId: repo.workspaceId,
      connectionId: connection.id,
      credentials,
      config: connection.config ?? {},
      historyFrom: this.now().toISOString(),
      now: this.now,
      logger: this.logger,
    })
    if (!Number.isFinite(Date.parse(refreshed.expiresAt)))
      throw new Error('Connector returned an invalid credential expiry')
    const at = this.now().toISOString()
    await this.vault.put(
      repo,
      { ...ref, providerKey: connection.providerKey },
      refreshed.credentials,
      at,
      { expiresAt: refreshed.expiresAt },
    )
    await repo.saveConnection({
      ...connection,
      health: { ...connection.health, tokenExpiresAt: refreshed.expiresAt },
    })
    await repo.appendAudit({
      id: randomUUID(),
      actorId: 'system',
      action: 'token_refreshed',
      targetType: 'connection',
      targetId: connection.id,
      at,
      details: {
        providerKey: connection.providerKey,
        expiresAt: refreshed.expiresAt,
        grantedScopes: refreshed.grantedScopes?.join(' ') ?? '',
      },
    })
    return refreshed.credentials
  }

  private async depsFor(repo: WorkspaceRepository, connectionId: string) {
    const connection = await repo.getConnection(connectionId)
    if (!connection) throw new Error('Connection not found in workspace')
    const connector = this.connectorFor(connection)
    return {
      repo,
      connector,
      // Resolve/refresh after the sync job owns a lease so provider auth/rate-limit failures
      // flow through the normal durable job classification and health path.
      credentials: () => this.credentialsFor(repo, connection, connector),
      now: this.now,
      newId: randomUUID,
      logger: this.logger,
      policy: this.syncPolicy,
    }
  }

  private async contextFor(repo: WorkspaceRepository, connection: Connection) {
    return {
      workspaceId: repo.workspaceId,
      connectionId: connection.id,
      credentials: await this.vault.get(repo, {
        workspaceId: repo.workspaceId,
        connectionId: connection.id,
      }),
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
