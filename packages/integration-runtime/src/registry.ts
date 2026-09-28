import { aeraTrackingConnector } from '@aera/connector-aera-tracking'
import {
  GENERIC_ENTITY_TYPES,
  GENERIC_WEBHOOK_KEY,
  createGenericWebhookConnector,
} from '@aera/connector-generic-webhook'
import { createHubSpotConnector } from '@aera/connector-hubspot'
import { createYandexDirectConnector } from '@aera/connector-yandex-direct'
import {
  createRestConnector,
  DEFAULT_EGRESS_POLICY,
  parseRestConfig,
  REST_CONNECTOR_KEY,
  type EgressPolicy,
} from '@aera/connector-rest'
import { ConnectorError, type ConnectorDefinition } from '@aera/connector-sdk'
import { CAPABILITY_FOR_TYPE, type Connection } from '@aera/domain'

export type ConnectorFactory = (connection: Connection) => ConnectorDefinition

/**
 * Restart-safe provider registry.
 *
 * Connections persist providerKey/providerVersion in the database. After a process restart the
 * runtime asks this registry to rebuild the connector implementation for the stored connection,
 * so integrations do not depend on an in-memory bindConnector() call.
 */
export class ConnectorRegistry {
  private readonly factories = new Map<string, ConnectorFactory>()
  private readonly definitions = new Map<string, ConnectorDefinition>()

  register(providerKey: string, factory: ConnectorFactory): this {
    if (this.factories.has(providerKey))
      throw new Error(`Connector provider already registered: ${providerKey}`)
    this.factories.set(providerKey, factory)
    return this
  }

  registerDefinition(definition: ConnectorDefinition): this {
    this.register(definition.key, () => definition)
    this.definitions.set(definition.key, definition)
    return this
  }

  definition = (providerKey: string): ConnectorDefinition | undefined =>
    this.definitions.get(providerKey)

  resolve = (connection: Connection): ConnectorDefinition | undefined => {
    const factory = this.factories.get(connection.providerKey)
    if (!factory) return undefined
    const connector = factory(connection)
    if (connector.key !== connection.providerKey)
      throw new Error(
        `Connector registry mismatch: expected ${connection.providerKey}, got ${connector.key}`,
      )
    return connector
  }

  has(providerKey: string): boolean {
    return this.factories.has(providerKey)
  }

  keys(): string[] {
    return [...this.factories.keys()].sort()
  }
}

export type BuiltinRegistryOptions = {
  /** Outbound policy for user-configured REST endpoints; defaults to public HTTPS only. */
  restEgress?: EgressPolicy
  /** Server-side HubSpot app credentials; never persisted in a connection or sent to desktop. */
  hubSpotOAuth?: { clientId: string; clientSecret: string }
  /** Server-side Yandex Direct app credentials; never persisted in a connection or sent to desktop. */
  yandexDirectOAuth?: { clientId: string; clientSecret: string }
}

export function createBuiltinConnectorRegistry(
  options: BuiltinRegistryOptions = {},
): ConnectorRegistry {
  const registry = new ConnectorRegistry()
    .registerDefinition(aeraTrackingConnector)
    .registerDefinition(
      createHubSpotConnector(options.hubSpotOAuth ? { oauth: options.hubSpotOAuth } : {}),
    )
    .registerDefinition(
      createYandexDirectConnector(
        options.yandexDirectOAuth ? { oauth: options.yandexDirectOAuth } : {},
      ),
    )
  registry.register(REST_CONNECTOR_KEY, (connection) => {
    const parsed = parseRestConfig(connection.config ?? {})
    if (!parsed.ok)
      throw new ConnectorError('VALIDATION_FAILED', 'Stored REST configuration is invalid')
    return createRestConnector({
      config: parsed.value,
      capabilities: connection.capabilities,
      policy: options.restEgress ?? DEFAULT_EGRESS_POLICY,
    })
  })
  registry.register(GENERIC_WEBHOOK_KEY, (connection) =>
    createGenericWebhookConnector({
      entityTypes: GENERIC_ENTITY_TYPES.filter(
        (type) => connection.capabilities[CAPABILITY_FOR_TYPE[type]],
      ),
    }),
  )
  return registry
}
