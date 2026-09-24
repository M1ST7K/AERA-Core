import { aeraTrackingConnector } from '@aera/connector-aera-tracking'
import {
  GENERIC_ENTITY_TYPES,
  GENERIC_WEBHOOK_KEY,
  createGenericWebhookConnector,
} from '@aera/connector-generic-webhook'
import type { ConnectorDefinition } from '@aera/connector-sdk'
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

  register(providerKey: string, factory: ConnectorFactory): this {
    if (this.factories.has(providerKey))
      throw new Error(`Connector provider already registered: ${providerKey}`)
    this.factories.set(providerKey, factory)
    return this
  }

  registerDefinition(definition: ConnectorDefinition): this {
    return this.register(definition.key, () => definition)
  }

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


export function createBuiltinConnectorRegistry(): ConnectorRegistry {
  const registry = new ConnectorRegistry().registerDefinition(aeraTrackingConnector)
  registry.register(GENERIC_WEBHOOK_KEY, (connection) =>
    createGenericWebhookConnector({
      entityTypes: GENERIC_ENTITY_TYPES.filter(
        (type) => connection.capabilities[CAPABILITY_FOR_TYPE[type]],
      ),
    }),
  )
  return registry
}
