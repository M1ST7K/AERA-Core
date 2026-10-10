import { aeraTrackingConnector } from '@aera/connector-aera-tracking'
import {
  AMOCRM_CONNECTOR_KEY,
  createAmoConnectorFromConfig,
  type AmoTransport,
} from '@aera/connector-amocrm'
import {
  GENERIC_ENTITY_TYPES,
  GENERIC_WEBHOOK_KEY,
  createGenericWebhookConnector,
} from '@aera/connector-generic-webhook'
import {
  createRestConnector,
  DEFAULT_EGRESS_POLICY,
  parseRestConfig,
  REST_CONNECTOR_KEY,
  type EgressPolicy,
  type RestTransport,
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

export type BuiltinRegistryOptions = {
  /** Outbound policy for user-configured REST endpoints; defaults to public HTTPS only. */
  restEgress?: EgressPolicy
  /** Test seam for the amoCRM API; production uses HTTPS to the account's fixed host. */
  amoTransport?: AmoTransport
  /** Test seam for REST providers; production uses the hardened HTTP client. */
  restTransport?: RestTransport
}

export function createBuiltinConnectorRegistry(
  options: BuiltinRegistryOptions = {},
): ConnectorRegistry {
  const registry = new ConnectorRegistry().registerDefinition(aeraTrackingConnector)
  registry.register(REST_CONNECTOR_KEY, (connection) => {
    const parsed = parseRestConfig(connection.config ?? {})
    if (!parsed.ok)
      throw new ConnectorError('VALIDATION_FAILED', 'Stored REST configuration is invalid')
    return createRestConnector({
      config: parsed.value,
      capabilities: connection.capabilities,
      policy: options.restEgress ?? DEFAULT_EGRESS_POLICY,
      ...(options.restTransport ? { transport: options.restTransport } : {}),
    })
  })
  registry.register(AMOCRM_CONNECTOR_KEY, (connection) =>
    createAmoConnectorFromConfig(connection.config ?? {}, options.amoTransport),
  )
  registry.register(GENERIC_WEBHOOK_KEY, (connection) =>
    createGenericWebhookConnector({
      entityTypes: GENERIC_ENTITY_TYPES.filter(
        (type) => connection.capabilities[CAPABILITY_FOR_TYPE[type]],
      ),
      verification: connection.config?.['verification'] === 'token' ? 'token' : 'hmac',
    }),
  )
  return registry
}
