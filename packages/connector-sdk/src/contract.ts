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

/**
 * The vault entry of one connection, for connectors whose credentials rotate (OAuth refresh).
 * `load` returns the latest stored credentials; `save` replaces them, encrypted.
 */
export type CredentialStore = {
  load(): Promise<ConnectorCredentials>
  save(credentials: ConnectorCredentials): Promise<void>
  /**
   * Runs `fn` while no other process (API or worker) holds this connection's credentials.
   * Rotating refresh tokens are single-use: two processes refreshing at once leave one of them
   * with a revoked grant. Absent in stores that live in one process only.
   */
  exclusive?<T>(fn: () => Promise<T>): Promise<T>
}

export type ConnectorContext = {
  workspaceId: string
  connectionId: string
  credentials: ConnectorCredentials
  /** Present where rotated credentials can be persisted (sync runs); absent in probes. */
  credentialStore?: CredentialStore
  /** Trusted worker-side rate gate. Only provider REST reads may invoke it. */
  providerRequestGate?: <T>(baseId: string, send: () => Promise<T & { status: number }>) => Promise<T & { status: number }>
  /** Provider-neutral, DB-backed request cadence for strict read-only APIs. */
  scopedRequestGate?: <T>(
    scopeHash: string,
    intervalMs: number,
    send: () => Promise<T & { status: number }>,
  ) => Promise<T & { status: number }>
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
  /**
   * Resources the sync could not read: switched off in the account (confirmed by the provider,
   * not inferred from an error) or, for resources declared skippable, refused for missing read
   * rights (`access_denied`). Their data is unknown, not empty.
   */
  unavailable?: Array<{
    providerEntityType: string
    canonicalType: CanonicalType
    reason?: 'switched_off' | 'access_denied'
  }>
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
