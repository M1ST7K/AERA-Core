import { randomUUID } from 'node:crypto'
import {
  aeraTrackingConnector,
  trackingEventToRaw,
  type TrackingEvent,
} from '@aera/connector-aera-tracking'
import type { ConnectorDefinition, ConnectorLogger, WebhookRequest } from '@aera/connector-sdk'
import {
  assertCanAddBusinessConnection,
  type Connection,
  type ConnectionCategory,
  type ConnectionKind,
  type MappingProfile,
} from '@aera/domain'
import {
  ingestEvents,
  processWebhook,
  runSync,
  type TenantStore,
  type WorkspaceRepository,
} from '@aera/ingestion'
import { CredentialVault } from './vault'

export type ConnectorResolver = (connection: Connection) => ConnectorDefinition

export const noopLogger: ConnectorLogger = { info() {}, warn() {}, error() {} }

/**
 * Composition root for integrations. This is the only layer (with apps/worker) allowed to
 * import concrete connector packages (blueprint §111).
 */
export class IntegrationRuntime {
  readonly store: TenantStore
  readonly vault: CredentialVault
  private readonly connectors = new Map<string, ConnectorDefinition>()
  private readonly now: () => Date
  private readonly logger: ConnectorLogger

  constructor(options: {
    store: TenantStore
    vault?: CredentialVault
    now?: () => Date
    logger?: ConnectorLogger
  }) {
    this.store = options.store
    this.vault = options.vault ?? new CredentialVault()
    this.now = options.now ?? (() => new Date())
    this.logger = options.logger ?? noopLogger
  }

  /** Connectors are bound per connection (the same provider may be connected several times). */
  bindConnector(connectionId: string, connector: ConnectorDefinition): void {
    this.connectors.set(connectionId, connector)
  }

  connectorFor(connectionId: string): ConnectorDefinition {
    const connector = this.connectors.get(connectionId)
    if (!connector) throw new Error(`No connector bound for connection ${connectionId}`)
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
      actorId: string
      id?: string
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
      health: { status: 'syncing', errorCount: 0 },
      createdAt: at,
    }
    this.vault.put(
      {
        workspaceId: repo.workspaceId,
        connectionId: connection.id,
        providerKey: connection.providerKey,
      },
      input.credentials,
      at,
    )
    await repo.saveConnection(connection)
    this.bindConnector(connection.id, input.connector)
    await repo.appendAudit({
      id: randomUUID(),
      actorId: input.actorId,
      action: 'connection_created',
      targetType: 'connection',
      targetId: connection.id,
      at,
      details: { providerKey: connection.providerKey, kind },
    })
    return connection
  }

  async removeConnection(
    repo: WorkspaceRepository,
    connectionId: string,
    actorId: string,
  ): Promise<void> {
    const connector = this.connectors.get(connectionId)
    const connection = await repo.getConnection(connectionId)
    if (!connection) return
    if (connector?.unregisterWebhooks) {
      await connector
        .unregisterWebhooks(await this.contextFor(repo, connection))
        .catch(() => undefined)
    }
    this.vault.delete({ workspaceId: repo.workspaceId, connectionId })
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

  private depsFor(repo: WorkspaceRepository, connectionId: string) {
    return {
      repo,
      connector: this.connectorFor(connectionId),
      credentials: this.vault.get({ workspaceId: repo.workspaceId, connectionId }),
      now: this.now,
      newId: randomUUID,
      logger: this.logger,
    }
  }

  private async contextFor(repo: WorkspaceRepository, connection: Connection) {
    return {
      workspaceId: repo.workspaceId,
      connectionId: connection.id,
      credentials: this.vault.get({ workspaceId: repo.workspaceId, connectionId: connection.id }),
      config: {},
      historyFrom: this.now().toISOString(),
      now: this.now,
      logger: this.logger,
    }
  }

  async sync(
    repo: WorkspaceRepository,
    connectionId: string,
    kind: 'initial' | 'incremental' | 'reconciliation' = 'incremental',
  ) {
    return runSync(this.depsFor(repo, connectionId), connectionId, kind)
  }

  async webhook(repo: WorkspaceRepository, connectionId: string, request: WebhookRequest) {
    return processWebhook(this.depsFor(repo, connectionId), connectionId, request)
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
