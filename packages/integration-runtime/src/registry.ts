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
import {
  ConnectorError,
  type ConnectorDefinition,
  type OAuthClientConfig,
  type OAuthClients,
} from '@aera/connector-sdk'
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
  /** OAuth applications from server configuration ({@link oauthClientsFromEnv}). */
  oauthClients?: OAuthClients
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
      ...(options.oauthClients ? { oauthClients: options.oauthClients } : {}),
    })
  })
  registry.register(AMOCRM_CONNECTOR_KEY, (connection) =>
    createAmoConnectorFromConfig(
      connection.config ?? {},
      options.amoTransport,
      options.oauthClients?.[AMOCRM_CONNECTOR_KEY],
    ),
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

/**
 * OAuth applications AERA is registered as. A provider is configured only when all three of
 * its variables are set; none set means "not configured" (the consent flow reports
 * `configured: false`); a partial set is a configuration error.
 */
const OAUTH_PROVIDERS: Record<
  'amocrm' | 'bitrix24',
  { prefix: string; tokenUrl?: string; tokenRequest?: 'query' | 'json' }
> = {
  // Token endpoint is per account host; the connector derives it from the account address.
  amocrm: { prefix: 'AMOCRM' },
  // Bitrix24 issues and refreshes every portal's tokens on one authorization server
  // (apidocs.bitrix24.ru/settings/oauth: GET with the parameters in the query string).
  bitrix24: {
    prefix: 'BITRIX24',
    tokenUrl: 'https://oauth.bitrix24.tech/oauth/token/',
    tokenRequest: 'query',
  },
}

export type OAuthProviderId = keyof typeof OAUTH_PROVIDERS
export const OAUTH_PROVIDER_IDS = Object.keys(OAUTH_PROVIDERS) as OAuthProviderId[]

const CLIENT_VALUE = /^[\x21-\x7e]{1,512}$/

function redirectUriError(value: string, production: boolean): string | null {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return 'must be an absolute URL'
  }
  if (url.username || url.password || url.hash || url.toString() !== value)
    return 'must be an exact URL without credentials or fragment'
  if (url.protocol === 'https:') return null
  if (!production && url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))
    return null
  return 'must be an HTTPS URL'
}

export function oauthClientsFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  options: { production: boolean },
): Partial<Record<OAuthProviderId, OAuthClientConfig>> {
  const clients: Partial<Record<OAuthProviderId, OAuthClientConfig>> = {}
  for (const id of OAUTH_PROVIDER_IDS) {
    const provider = OAUTH_PROVIDERS[id]
    const names = ['CLIENT_ID', 'CLIENT_SECRET', 'REDIRECT_URI'].map(
      (n) => `${provider.prefix}_${n}`,
    )
    const [clientId, clientSecret, redirectUri] = names.map((n) => env[n]?.trim() || undefined)
    const present = [clientId, clientSecret, redirectUri].filter(Boolean).length
    if (present === 0) continue
    if (present < 3) throw new Error(`${names.join(', ')} must be set together`)
    if (!CLIENT_VALUE.test(clientId!) || !CLIENT_VALUE.test(clientSecret!))
      throw new Error(`${names[0]} and ${names[1]} must be printable ASCII without spaces`)
    const uriError = redirectUriError(redirectUri!, options.production)
    if (uriError) throw new Error(`${names[2]} ${uriError}`)
    clients[id] = {
      clientId: clientId!,
      clientSecret: clientSecret!,
      redirectUri: redirectUri!,
      ...(provider.tokenUrl ? { tokenUrl: provider.tokenUrl } : {}),
      ...(provider.tokenRequest ? { tokenRequest: provider.tokenRequest } : {}),
    }
  }
  return clients
}
