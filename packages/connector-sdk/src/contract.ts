import type {
  CanonicalType,
  ConnectionCategory,
  ConnectorCapabilities,
  ErrorCode,
  MappingProfile,
} from '@aera/domain'
import type {
  NormalizedEnvelope,
  NormalizedOperation,
  RawConnectorEvent,
  RawIngestionEnvelope,
} from './envelopes'
import type { WebhookRequest } from './webhook'

export type AuthStrategy =
  | { kind: 'oauth2'; scopes: string[] }
  | { kind: 'static_token'; fields: string[] }
  | { kind: 'hmac_webhook' }
  | { kind: 'file_upload' }
  | { kind: 'none' }

/**
 * Server-side only. Decrypted just-in-time by the worker; never serialized to API responses,
 * logs, or the desktop client (blueprint §6, §58).
 */
export type ConnectorCredentials = Readonly<Record<string, string>>

export type ConnectorLogger = {
  info(message: string, fields?: Record<string, unknown>): void
  warn(message: string, fields?: Record<string, unknown>): void
  error(message: string, fields?: Record<string, unknown>): void
}

export type ConnectorContext = {
  workspaceId: string
  connectionId: string
  credentials: ConnectorCredentials
  config: Readonly<Record<string, unknown>>
  /** Current mapping version, for connectors whose field mapping is user-defined. */
  mapping?: MappingProfile
  /** Earliest history the workspace entitlement allows (blueprint §107). */
  historyFrom: string
  now(): Date
  logger: ConnectorLogger
}

export type ConnectionTestResult =
  | { ok: true; accountDescriptor: string; capabilities: ConnectorCapabilities }
  | { ok: false; code: ErrorCode; message: string }

export type CredentialRefreshResult = {
  credentials: ConnectorCredentials
  expiresAt: string
  grantedScopes?: string[]
}

export type OAuthAuthorizationGrant = Omit<CredentialRefreshResult, 'grantedScopes'> & {
  accountDescriptor: string
  grantedScopes: string[]
  config?: Record<string, unknown>
}

export type SyncPlan = {
  cursor: string | null
  historyFrom: string
  resources: string[]
}

export type SyncBatch = {
  events: RawConnectorEvent[]
  nextCursor: string | null
  hasMore: boolean
  rateLimit?: { remaining: number; resetAt: string }
  /** Machine-readable warning codes (e.g. records skipped for a missing id); recorded on the job. */
  warnings?: string[]
}

export type WebhookRegistration = { id: string; url: string; events: string[] }

export type ProviderSchemaMetadata = {
  entities: Array<{
    providerEntityType: string
    fields: Array<{ name: string; type: string }>
    statuses?: string[]
  }>
}

export type NormalizeInput = {
  envelope: RawIngestionEnvelope
  payload: Record<string, unknown>
}

export type ConnectorManifest = {
  key: string
  displayName: string
  version: string
  categories: ConnectionCategory[]
  /** Canonical types this connector can emit; validated against capabilities by the testkit. */
  emits: CanonicalType[]
}

/** Blueprint §13. Provider packages must never bypass these contracts. */
export type ConnectorDefinition = ConnectorManifest & {
  authStrategy: AuthStrategy
  capabilities: ConnectorCapabilities

  testConnection(ctx: ConnectorContext): Promise<ConnectionTestResult>
  /** Optional OAuth install flow. Client secret remains captured server-side by the connector. */
  getAuthorizationUrl?(input: { redirectUri: string; state: string }): string
  exchangeAuthorizationCode?(input: {
    code: string
    redirectUri: string
    now: () => Date
  }): Promise<OAuthAuthorizationGrant>
  /** Optional provider-specific token renewal; runtime persists returned secrets atomically. */
  refreshCredentials?(ctx: ConnectorContext): Promise<CredentialRefreshResult>

  startInitialSync(ctx: ConnectorContext): Promise<SyncPlan>
  runIncrementalSync(ctx: ConnectorContext, cursor: string | null): Promise<SyncBatch>

  registerWebhooks?(ctx: ConnectorContext): Promise<WebhookRegistration[]>
  unregisterWebhooks?(ctx: ConnectorContext): Promise<void>
  handleWebhook?(ctx: ConnectorContext, request: WebhookRequest): Promise<RawConnectorEvent[]>

  reconcile?(ctx: ConnectorContext, cursor: string | null): Promise<SyncBatch>

  getSchemaMetadata?(ctx: ConnectorContext): Promise<ProviderSchemaMetadata>

  normalize(input: NormalizeInput): Promise<NormalizedEnvelope[]>
}

export function defineConnector<T extends ConnectorDefinition>(definition: T): T {
  return definition
}

export function operationFor(
  raw: Pick<RawIngestionEnvelope, 'eventType'>,
  stateChanged = false,
): NormalizedOperation {
  if (raw.eventType === 'deleted') return 'deleted'
  if (raw.eventType === 'created') return 'created'
  return stateChanged ? 'state_changed' : 'updated'
}
