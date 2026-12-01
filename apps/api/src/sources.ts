import { randomUUID } from 'node:crypto'
import {
  createRestClient,
  createRestConnector,
  diffMappings,
  DraftError,
  fetchRestSample,
  parseFieldMaps,
  parseRestConfig,
  parseRestSecrets,
  parseStatusMaps,
  REST_CONNECTOR_KEY,
  requiredFieldsFor,
  restCapabilities,
  secretsForVault,
  testRestConnection,
  validateMapping,
  validateRestDraft,
  type EgressPolicy,
  type MappingChange,
  type DraftValidation,
  type RestConfig,
  type RestSecrets,
  type RestTransport,
} from '@aera/connector-rest'
import {
  compilePreset,
  discoverPresetValues,
  isOAuthOnly,
  PresetError,
  presetById,
} from '@aera/connector-presets'
import { isConnectorError, type OAuthClients } from '@aera/connector-sdk'
import type {
  ActivatedSourceDto,
  ConnectionDetailDto,
  ConnectionMutationDto,
  LinkRuleDto,
  MappingImpactDto,
  MappingUpdatedDto,
  RestSampleResultDto,
  RestTestResultDto,
  RestValidationDto,
} from '@aera/contracts'
import {
  connectionKindFor,
  EntitlementError,
  isOutcomeBearing,
  occupiesSourceSlot,
  type AuditAction,
  type Connection,
  type ConnectionCategory,
  type MappingProfile,
  type WorkspacePermission,
  type WorkspaceRole,
} from '@aera/domain'
import { enqueueSyncJob, type WorkspaceRepository } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import { STALE_AFTER_SECONDS } from '@aera/metrics'
import type { Context, Hono } from 'hono'
import { HttpError, jsonObject, type Env } from './http'
import { connectionDto, issueDto, sourceDescription, syncJobDto } from './present'
import { RateLimiter } from './rate-limit'
import {
  MOYSKLAD_READ_COLLECTIONS,
  moyskladCollection,
  moyskladPositionsPath,
} from './moysklad-read'
import { projectMoyskladReadPermissions } from './moysklad-permissions'
import {
  AccountIdentityVerificationError,
  catalogDatasetIdentity,
  sameCatalogDatasetScopes,
  hasActiveLegacySourceDuplicate,
  verifiedRemoteAccountIdentity,
  reconnectMatchesAccount,
} from './source-account-identity'

export type SourceRouteDeps = {
  runtime: IntegrationRuntime
  restEgress: EgressPolicy
  now: () => Date
  access: (
    c: Context<Env>,
    permission?: WorkspacePermission,
  ) => Promise<{ repo: WorkspaceRepository; role: WorkspaceRole }>
  onSyncEnqueued?: (workspaceId: string) => void
  /** Test seam for provider calls made by catalog presets; production never sets it. */
  restTransport?: RestTransport
  /** Server-configured OAuth applications that `oauth2` sources refresh through. */
  oauthClients?: OAuthClients
}

type PageWindow = { limit: number; offset: number }

type ConnectionOperationsDetailDto = ConnectionDetailDto & {
  owner: { id: string } | null
  grantedScopes: string[]
  freshnessTargetSeconds: number
  jobsTotal: number
}

const SECURITY_ADMIN_AUDIT_ACTIONS: ReadonlySet<AuditAction> = new Set([
  'login',
  'logout',
  'connection_created',
  'connection_config_changed',
  'connection_removed',
  'credential_changed',
  'authority_changed',
  'role_changed',
  'workspace_changed',
  'platform_permission_set_changed',
  'platform_sso_changed',
  'platform_assertion_verified',
  'access_team_changed',
  'permission_set_changed',
  'access_assignment_changed',
  'api_key.created',
  'api_key.revoked',
  'api_key.mcp_call',
  'mcp_oauth.approved',
  'mcp_oauth.revoked',
  'mcp_oauth.mcp_call',
])

export function parsePageWindow(limitRaw?: string, offsetRaw?: string): PageWindow {
  const limit = limitRaw === undefined ? 50 : Number(limitRaw)
  const offset = offsetRaw === undefined ? 0 : Number(offsetRaw)
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
      limit: 'OUT_OF_RANGE',
    })
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
      offset: 'OUT_OF_RANGE',
    })
  return { limit, offset }
}

export function isSecurityAdminAuditAction(action: AuditAction): boolean {
  return SECURITY_ADMIN_AUDIT_ACTIONS.has(action)
}

function grantedScopeAuditDetails(scopes: readonly string[] | undefined) {
  return scopes === undefined ? {} : { grantedScopes: scopes.join(' ') }
}

function grantedScopesFromAudit(value: unknown): string[] {
  if (typeof value !== 'string' || value.length > 2_048) return []
  return [...new Set(value.trim().split(/\s+/).filter(Boolean))].slice(0, 100)
}

function draftError(error: unknown): never {
  if (error instanceof PresetError)
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', error.errors)
  if (error instanceof DraftError)
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', error.errors)
  if (isConnectorError(error))
    throw new HttpError(502, `SOURCE_${error.code}`, `errors.source.${error.code}`)
  throw error
}

function validationDto(
  v: ReturnType<typeof validateMapping> & { capabilities: RestValidationDto['capabilities'] },
): RestValidationDto {
  return {
    valid: v.valid,
    issues: v.issues,
    preview: v.preview,
    statuses: v.statuses as Record<string, string[]>,
    capabilities: v.capabilities,
  }
}

async function restConnection(repo: WorkspaceRepository, connectionId: string) {
  const connection = await repo.getConnection(connectionId)
  if (!connection || connection.health.status === 'disconnected')
    throw new HttpError(404, 'CONNECTION_NOT_FOUND', 'errors.connectionNotFound')
  return connection
}

function storedConfig(connection: Connection): RestConfig {
  const parsed = parseRestConfig(connection.config ?? {})
  if (connection.providerKey !== REST_CONNECTOR_KEY || !parsed.ok)
    throw new HttpError(400, 'NOT_A_REST_SOURCE', 'errors.notRestSource')
  return parsed.value
}

function sameResourceIdentity(before: RestConfig, after: RestConfig): boolean {
  if (before.resources.length !== after.resources.length) return false
  const next = new Map(after.resources.map((r) => [r.key, r.entityType]))
  return before.resources.every((r) => next.get(r.key) === r.entityType)
}

/** Which account and datasets a source reads: everything a reconnect must leave unchanged. */
function sourceIdentity(config: RestConfig): string {
  return JSON.stringify({
    baseUrl: config.baseUrl,
    template: config.template ?? null,
    staticHeaders: config.staticHeaders,
    resources: config.resources.map((r) => [
      r.key,
      r.entityType,
      r.path,
      r.query,
      r.method,
      r.body,
    ]),
  })
}

export function isSameSource(current: RestConfig, next: RestConfig): boolean {
  return sourceIdentity(current) === sourceIdentity(next)
}

/**
 * A reconnect may replace only the key or token: the new grant must reach the same account and
 * the same datasets, or it would silently mix another account's records into this source.
 */
export function assertSameSource(current: RestConfig, next: RestConfig): void {
  if (!isSameSource(current, next))
    throw new HttpError(409, 'SOURCE_ACCOUNT_MISMATCH', 'errors.sourceAccountMismatch')
}

/** The live REST source a reconnect writes to, with its stored configuration. */
export async function reconnectTarget(repo: WorkspaceRepository, connectionId: string) {
  const connection = await restConnection(repo, connectionId)
  return { connection, config: storedConfig(connection) }
}

/**
 * A single-table reconnect must not replace credentials of just one member of an
 * Airtable rotating refresh-token family. That would orphan the other table sources.
 * A full-grant consent/validation must be added before batch reauthorization is enabled.
 */
export function airtableGroupRequiresBatchReconnect(
  target: Connection,
  connections: readonly Connection[],
): boolean {
  const group = target.config?.['oauthGrantId']
  const auth = target.config?.['auth']
  if (
    target.providerKey !== 'rest-api' ||
    target.config?.['template'] !== 'airtable' ||
    !auth ||
    typeof auth !== 'object' ||
    Array.isArray(auth) ||
    (auth as Record<string, unknown>)['kind'] !== 'oauth2' ||
    (auth as Record<string, unknown>)['client'] !== 'airtable' ||
    typeof group !== 'string' ||
    !/^ag_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(group)
  )
    return false
  return connections.some(
    (connection) =>
      connection.workspaceId === target.workspaceId &&
      connection.id !== target.id &&
      connection.health.status !== 'disconnected' &&
      connection.providerKey === target.providerKey &&
      connection.config?.['template'] === 'airtable' &&
      connection.config?.['oauthGrantId'] === group,
  )
}

/**
 * Replace an entire rotating Airtable grant under one tenant-scoped lock.
 * The OAuth route first verifies the NEW grant can actually read EVERY exact table.
 * A single-table token replacement must never leave sibling sources on revoked tokens.
 */
export async function replaceAirtableGrantCredentials(
  repo: WorkspaceRepository,
  deps: Pick<
    SourceRouteDeps,
    'runtime' | 'restEgress' | 'now' | 'onSyncEnqueued' | 'restTransport' | 'oauthClients'
  >,
  target: Connection,
  expectedMemberIds: readonly string[],
  credentials: Record<string, string>,
  actorId: string,
  grantedScopes?: readonly string[],
): Promise<ActivatedSourceDto> {
  const grantId = target.config?.['oauthGrantId']
  if (
    typeof grantId !== 'string' ||
    !/^ag_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(grantId) ||
    target.workspaceId !== repo.workspaceId ||
    expectedMemberIds.length < 2
  )
    throw new HttpError(409, 'SOURCE_GROUP_RECONNECT_REQUIRED', 'errors.conflict')

  const required = [...expectedMemberIds].sort()
  const updated = await repo.withCredentialLock('airtable-grant:' + grantId, async () => {
    const members = (await repo.listConnections())
      .filter(
        (connection) =>
          connection.workspaceId === repo.workspaceId &&
          connection.providerKey === REST_CONNECTOR_KEY &&
          connection.health.status !== 'disconnected' &&
          connection.config?.['template'] === 'airtable' &&
          connection.config?.['oauthGrantId'] === grantId &&
          (connection.config?.['auth'] as { kind?: unknown; client?: unknown } | undefined)
            ?.kind === 'oauth2' &&
          (connection.config?.['auth'] as { kind?: unknown; client?: unknown } | undefined)
            ?.client === 'airtable',
      )
      .sort((left, right) => left.id.localeCompare(right.id))
    if (
      members.length !== required.length ||
      members.some((connection, index) => connection.id !== required[index]) ||
      !members.some((connection) => connection.id === target.id)
    )
      throw new HttpError(409, 'SOURCE_GROUP_RECONNECT_REQUIRED', 'errors.conflict')

    // Validate and build EVERY member before changing the shared token custodian.
    // One corrupt or unsupported sibling must leave the old, still-valid grant
    // untouched; otherwise a failed reconnect poisons all other table sources.
    const prepared = []
    for (const connection of members) {
      if ((await repo.listSyncJobs(connection.id)).some((job) => job.state === 'running'))
        throw new HttpError(409, 'SYNC_IN_PROGRESS', 'errors.syncInProgress')
      const parsed = parseRestConfig(connection.config ?? {})
      if (!parsed.ok) throw new HttpError(409, 'SOURCE_GROUP_RECONNECT_REQUIRED', 'errors.conflict')
      const connector = createRestConnector({
        config: parsed.value,
        capabilities: connection.capabilities,
        policy: deps.restEgress,
        ...(deps.restTransport ? { transport: deps.restTransport } : {}),
        ...(deps.oauthClients ? { oauthClients: deps.oauthClients } : {}),
      })
      prepared.push({ connection, connector })
    }
    const at = deps.now().toISOString()
    // One authoritative encrypted token row: update only after all preflight
    // validations pass and while the shared grant lock remains held.
    await deps.runtime.credentialStore(repo, target).save(credentials)

    const outcomes = new Map<string, ActivatedSourceDto>()
    for (const { connection, connector } of prepared) {
      deps.runtime.bindConnector(connection.id, connector)
      await repo.appendAudit({
        id: randomUUID(),
        actorId,
        action: 'credential_changed',
        targetType: 'connection',
        targetId: connection.id,
        at,
        details: grantedScopeAuditDetails(grantedScopes),
      })
      const recovery = await enqueueRecovery(repo, connection, deps)
      outcomes.set(connection.id, {
        connection: connectionDto(recovery.connection, [], deps.now(), recovery.job),
        jobId: recovery.job.id,
        jobState: recovery.job.state,
      })
    }
    return outcomes
  })
  const selected = updated.get(target.id)
  if (!selected) throw new HttpError(409, 'SOURCE_GROUP_RECONNECT_REQUIRED', 'errors.conflict')
  // Source DTO normally includes existing canonical records, not an empty preview.
  return {
    ...selected,
    connection: connectionDto(
      (await repo.getConnection(target.id)) ?? target,
      await repo.countActiveCanonicalRecords(target.id),
      deps.now(),
      (await repo.listSyncJobs(target.id)).find((job) => job.id === selected.jobId),
    ),
  }
}

/**
 * Stores a new vault payload on an existing source, audits it and queues the verification sync.
 * The connector is rebuilt, so no token cached from the old grant outlives the reconnect.
 */
/** Without a provider-attested SQNS clinic ID, a different Auth token can silently
 * switch clinics while retaining the old clinic's records. The SQNS singleton is
 * only an anti-duplicate reservation; never treat it as a verified tenant ID.
 * Re-issue as a separate source after disconnect until SQNS publishes account proof. */
function assertSqnsCredentialRotationSafe(config: RestConfig): void {
  if (config.template === 'sqns')
    throw new HttpError(409, 'SOURCE_IDENTITY_UNVERIFIED', 'errors.sourceAccountMismatch')
}

export async function replaceSourceCredentials(
  repo: WorkspaceRepository,
  deps: Pick<
    SourceRouteDeps,
    'runtime' | 'restEgress' | 'now' | 'onSyncEnqueued' | 'restTransport' | 'oauthClients'
  >,
  connection: Connection,
  config: RestConfig,
  credentials: Record<string, string>,
  actorId: string,
  grantedScopes?: readonly string[],
): Promise<ActivatedSourceDto> {
  assertSqnsCredentialRotationSafe(config)
  // Independent reauthorization of one table would revoke the other members'
  // rotating token family. Fail closed rather than mutate just this vault entry.
  if (airtableGroupRequiresBatchReconnect(connection, await repo.listConnections()))
    throw new HttpError(409, 'SOURCE_GROUP_RECONNECT_REQUIRED', 'errors.conflict')
  // A running job already holds the old grant: it would fail after this reports success, and an
  // OAuth refresh from it could write the old tokens back over the new ones.
  if ((await repo.listSyncJobs(connection.id)).some((job) => job.state === 'running'))
    throw new HttpError(409, 'SYNC_IN_PROGRESS', 'errors.syncInProgress')
  // A new OAuth/manual token may belong to another tenant on the same common
  // hostname. Check the provider account BEFORE replacing anything in the vault.
  // Legacy NULL identities are compared against the old encrypted credential.
  try {
    const oldPipedriveCatalog =
      config.template === 'pipedrive' &&
      (connection.sourceIdentity?.startsWith('rest-api:catalog:pipedrive:') ||
        connection.sourceIdentity?.startsWith('catalog:pipedrive:'))
    const oldCredentials =
      !connection.sourceIdentity || oldPipedriveCatalog
        ? await deps.runtime.vault.get(repo, {
            workspaceId: repo.workspaceId,
            connectionId: connection.id,
          })
        : undefined
    if (
      !(await reconnectMatchesAccount(
        config,
        connection.sourceIdentity,
        oldCredentials,
        credentials,
        deps.restEgress,
        deps.restTransport,
      ))
    )
      throw new HttpError(409, 'SOURCE_ACCOUNT_MISMATCH', 'errors.sourceAccountMismatch')
  } catch (error) {
    if (error instanceof AccountIdentityVerificationError)
      throw new HttpError(502, 'SOURCE_IDENTITY_UNVERIFIED', 'errors.sourceAccountMismatch')
    throw error
  }
  deps.runtime.bindConnector(
    connection.id,
    createRestConnector({
      config,
      capabilities: connection.capabilities,
      policy: deps.restEgress,
      ...(deps.restTransport ? { transport: deps.restTransport } : {}),
      ...(deps.oauthClients ? { oauthClients: deps.oauthClients } : {}),
    }),
  )
  const at = deps.now().toISOString()
  const grant = connection.config?.['oauthGrantId']
  const sharedGrant =
    config.template === 'airtable' &&
    config.auth.kind === 'oauth2' &&
    config.auth.client === 'airtable' &&
    typeof grant === 'string' &&
    /^ag_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(grant)
  const persist = async () => {
    if ((await repo.listSyncJobs(connection.id)).some((job) => job.state === 'running'))
      throw new HttpError(409, 'SYNC_IN_PROGRESS', 'errors.syncInProgress')
    if (airtableGroupRequiresBatchReconnect(connection, await repo.listConnections()))
      throw new HttpError(409, 'SOURCE_GROUP_RECONNECT_REQUIRED', 'errors.conflict')
    await deps.runtime.vault.put(
      repo,
      {
        workspaceId: repo.workspaceId,
        connectionId: connection.id,
        providerKey: connection.providerKey,
      },
      credentials,
      at,
    )
  }
  if (sharedGrant) await repo.withCredentialLock('airtable-grant:' + grant, persist)
  else await persist()
  await repo.appendAudit({
    id: randomUUID(),
    actorId,
    action: 'credential_changed',
    targetType: 'connection',
    targetId: connection.id,
    at,
    details: grantedScopeAuditDetails(grantedScopes),
  })
  const recovery = await enqueueRecovery(repo, connection, deps)
  return {
    connection: connectionDto(
      recovery.connection,
      await repo.countActiveCanonicalRecords(connection.id),
      deps.now(),
      recovery.job,
    ),
    jobId: recovery.job.id,
    jobState: recovery.job.state,
  }
}

/** Marks a repaired source runnable again and durably queues the verification sync. */
async function enqueueRecovery(
  repo: WorkspaceRepository,
  connection: Connection,
  deps: Pick<SourceRouteDeps, 'now' | 'onSyncEnqueued'>,
  kind: 'initial' | 'incremental' | 'reconciliation' = 'incremental',
) {
  const { lastErrorCode: _lastErrorCode, ...previousHealth } = connection.health
  const recovered: Connection = {
    ...connection,
    health: {
      ...previousHealth,
      status: 'syncing',
      errorCount: 0,
    },
  }
  await repo.saveConnection(recovered)
  const at = deps.now().toISOString()
  const { job } = await enqueueSyncJob(repo, {
    id: `recovery_${randomUUID()}`,
    connectionId: connection.id,
    kind,
    at,
  })
  deps.onSyncEnqueued?.(repo.workspaceId)
  return { connection: recovered, job }
}

/** Mapping preview reports semantic impact from source/tenant-scoped SQL,
 * never fetches unrelated canonical records or their attributes into the API. */
async function affectedRecords(
  repo: WorkspaceRepository,
  connection: Connection,
  config: RestConfig,
  changes: readonly MappingChange[],
): Promise<number> {
  const fieldResources = new Set<string>()
  const statuses = new Map<string, Set<string>>()
  for (const change of changes) {
    if (change.scope === 'field') {
      fieldResources.add(change.resourceOrType)
      continue
    }
    for (const resource of config.resources) {
      if (resource.entityType !== change.resourceOrType) continue
      const names = statuses.get(resource.key) ?? new Set<string>()
      names.add(change.field)
      statuses.set(resource.key, names)
    }
  }
  return repo.countMappingImpactRecords(connection.id, {
    fieldResources: [...fieldResources],
    statuses: Object.fromEntries([...statuses].map(([key, names]) => [key, [...names]])),
  })
}

async function validateLinks(
  repo: WorkspaceRepository,
  links: unknown,
  crossReferenceFields: ReadonlySet<string>,
): Promise<LinkRuleDto[]> {
  if (links === undefined || links === null) return []
  if (!Array.isArray(links) || links.length > 10)
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { links: 'INVALID' })
  const result: LinkRuleDto[] = []
  for (const [i, raw] of links.entries()) {
    const link = raw as Partial<LinkRuleDto>
    const field = `links.${i}`
    if (
      typeof link.field !== 'string' ||
      typeof link.toConnectionId !== 'string' ||
      typeof link.toProviderEntityType !== 'string'
    )
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { [field]: 'INVALID' })
    if (!crossReferenceFields.has(link.field))
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', {
        [field]: 'UNKNOWN_REFERENCE_FIELD',
      })
    const target = await repo.getConnection(link.toConnectionId)
    if (!target || target.health.status === 'disconnected')
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', {
        [field]: 'UNKNOWN_LINK_TARGET',
      })
    const targetResources = parseRestConfig(target.config ?? {})
    const resource = targetResources.ok
      ? targetResources.value.resources.find((r) => r.key === link.toProviderEntityType)
      : undefined
    if (targetResources.ok && (!resource || !isOutcomeBearing(resource.entityType)))
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', {
        [field]: 'LINK_TARGET_NOT_OUTCOME',
      })
    result.push({
      field: link.field,
      toConnectionId: link.toConnectionId,
      toProviderEntityType: link.toProviderEntityType,
    })
  }
  return result
}

/** A draft whose mapping has errors against the live sample cannot be activated. */
export function assertDraftValid(draft: DraftValidation): void {
  if (!draft.valid)
    throw new HttpError(
      422,
      'MAPPING_INVALID',
      'errors.mappingInvalid',
      Object.fromEntries(
        draft.issues
          .filter((i) => i.severity === 'error')
          .map((i) => [`${i.resource}.${i.field}`, i.code]),
      ),
    )
}

/**
 * Creates the REST connection (secrets to the vault, mapping version 1, link rules) and queues
 * the initial sync. Shared by the hand-built wizard and catalog presets.
 */
export async function activateRestSource(
  repo: WorkspaceRepository,
  deps: Pick<
    SourceRouteDeps,
    'runtime' | 'restEgress' | 'now' | 'onSyncEnqueued' | 'restTransport' | 'oauthClients'
  >,
  input: {
    draft: DraftValidation
    secrets: RestSecrets
    displayName: string
    links: LinkRuleDto[]
    actorId: string
    category?: ConnectionCategory
    /** Vault payload written by a server flow (OAuth consent) instead of `secrets`. */
    credentials?: Record<string, string>
    /** Effective OAuth consent scopes, already normalized server-side; never token material. */
    grantedScopes?: readonly string[]
    /** Stable server-only identity used by retryable activation flows to resume after persistence. */
    connectionId?: string
    sharedOauthGrantId?: string
    /** Trusted caller only: explicit SQNS catalog flow, never a user-supplied REST template. */
    allowSqnsSingleton?: true
  },
): Promise<ActivatedSourceDto> {
  const { draft, now } = { ...input, now: deps.now }
  // This non-secret token-family key originates exclusively in the OAuth batch route.
  if (
    input.sharedOauthGrantId &&
    (draft.config.template !== 'airtable' ||
      draft.config.auth.kind !== 'oauth2' ||
      draft.config.auth.client !== 'airtable' ||
      !/^ag_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        input.sharedOauthGrantId,
      ))
  )
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation')
  const connector = createRestConnector({
    config: draft.config,
    capabilities: draft.capabilities,
    policy: deps.restEgress,
    ...(deps.restTransport ? { transport: deps.restTransport } : {}),
    ...(deps.oauthClients ? { oauthClients: deps.oauthClients } : {}),
  })
  const kind = connectionKindFor(draft.capabilities)
  const accountDescriptor = new URL(draft.config.baseUrl).host
  const category = input.category ?? 'custom_api'
  let connection: Connection
  const existing = input.connectionId ? await repo.getConnection(input.connectionId) : undefined
  if (existing) {
    const config = parseRestConfig(existing.config ?? {})
    if (
      existing.providerKey !== REST_CONNECTOR_KEY ||
      existing.health.status === 'disconnected' ||
      existing.kind !== kind ||
      existing.displayName !== input.displayName ||
      existing.accountDescriptor !== accountDescriptor ||
      existing.category !== category ||
      !config.ok ||
      JSON.stringify(config.value) !== JSON.stringify(draft.config)
    )
      throw new Error('Retry activation connection does not match the persisted source')
    connection = existing
    deps.runtime.bindConnector(connection.id, connector)
  } else {
    // Prefer a provider-attested account ID or a proven catalog dataset identity.
    // SQNS currently supplies neither: its public API hosts are shared by clinics and
    // are NOT account identifiers. Instead reserve at most one SQNS source per workspace.
    // This is a local anti-duplicate reservation, never a claim of upstream identity.
    let verifiedIdentity: string | undefined
    try {
      const credentials = input.credentials ?? secretsForVault(input.secrets)
      verifiedIdentity =
        (await verifiedRemoteAccountIdentity(
          draft.config,
          credentials,
          deps.restEgress,
          deps.restTransport,
        )) ?? catalogDatasetIdentity(draft.config)
    } catch (error) {
      if (error instanceof AccountIdentityVerificationError)
        throw new HttpError(502, 'SOURCE_IDENTITY_UNVERIFIED', 'errors.sourceAccountMismatch')
      throw error
    }

    const sqnsUnverified =
      !verifiedIdentity &&
      input.allowSqnsSingleton === true &&
      draft.config.template === 'sqns' &&
      draft.config.auth.kind === 'bearer' &&
      /^https:\/\/(?:crm2|crm3)\.sqns\.ru\/api\/v2$/i.test(draft.config.baseUrl)
    // repo is already scoped to the authorized workspace. A different SQNS token
    // may represent the SAME clinic or ANOTHER clinic: never deduplicate by token,
    // server hostname, display name or a user-asserted account ID.
    if (sqnsUnverified) {
      const otherSqns = (await repo.listConnections()).some(
        (source) =>
          source.providerKey === REST_CONNECTOR_KEY &&
          source.health.status !== 'disconnected' &&
          source.config?.['template'] === 'sqns',
      )
      if (otherSqns) throw new HttpError(409, 'SOURCE_ALREADY_CONNECTED', 'errors.conflict')
    }

    const sourceIdentity = verifiedIdentity ?? (sqnsUnverified ? 'singleton:sqns' : undefined)
    if (!sourceIdentity)
      throw new HttpError(422, 'SOURCE_IDENTITY_UNVERIFIED', 'errors.sourceAccountMismatch')

    // Older NULL-identity rows require provider re-verification for attested sources.
    // The SQNS singleton already checks ALL active SQNS rows (including NULL identity),
    // because the provider has not supplied a stable who-am-I contract yet.
    if (verifiedIdentity) {
      let duplicate: boolean
      try {
        duplicate = await hasActiveLegacySourceDuplicate(
          await repo.listConnections(),
          draft.config,
          verifiedIdentity,
          (connectionId) =>
            deps.runtime.vault.get(repo, {
              workspaceId: repo.workspaceId,
              connectionId,
            }),
          deps.restEgress,
          deps.restTransport,
        )
      } catch {
        throw new HttpError(503, 'SOURCE_IDENTITY_UNVERIFIED', 'errors.sourceAccountMismatch')
      }
      if (duplicate) throw new HttpError(409, 'SOURCE_ALREADY_CONNECTED', 'errors.conflict')
    }
    try {
      connection = await deps.runtime.addConnection(repo, {
        connector,
        // A spend-only ad platform is auxiliary and never takes a business slot (ADR-018).
        kind,
        displayName: input.displayName,
        accountDescriptor,
        category,
        sourceIdentity,
        credentials: input.credentials ?? secretsForVault(input.secrets),
        actorId: input.actorId,
        auditDetails: grantedScopeAuditDetails(input.grantedScopes),
        ...(input.connectionId ? { id: input.connectionId } : {}),
        config: {
          ...draft.config,
          ...(input.sharedOauthGrantId ? { oauthGrantId: input.sharedOauthGrantId } : {}),
        } as unknown as Record<string, unknown>,
        mapping: {
          statusMaps: draft.statusMaps,
          fieldMaps: draft.fieldMaps,
          requiredFields: requiredFieldsFor(draft.config, draft.fieldMaps),
        },
        linkRules: input.links.map((l) => ({ ...l, method: 'exact_external_id' as const })),
      })
    } catch (error) {
      if (error instanceof EntitlementError)
        throw new HttpError(409, 'ENTITLEMENT_EXCEEDED', 'errors.entitlementExceeded')
      // A provider-scoped active source collision is always secret-free HTTP 409.
      // The DB constraint, not the UI preflight, decides the concurrent race.
      if (error instanceof Error && error.message === 'Connection already exists')
        throw new HttpError(409, 'SOURCE_ALREADY_CONNECTED', 'errors.conflict')
      throw error
    }
  }
  const { job } = await enqueueSyncJob(repo, {
    id: input.connectionId ? `initial_${connection.id}` : `initial_${randomUUID()}`,
    connectionId: connection.id,
    kind: 'initial',
    at: now().toISOString(),
  })
  deps.onSyncEnqueued?.(repo.workspaceId)
  return {
    connection: connectionDto(connection, [], now(), job),
    jobId: job.id,
    jobState: job.state,
  }
}

/**
 * REST source wizard and management. Every provider call runs here, server-side; the desktop
 * never talks to a provider and never receives a stored secret back.
 */
export function registerSourceRoutes(app: Hono<Env>, deps: SourceRouteDeps) {
  const { runtime, restEgress: policy, now, access } = deps
  // Probes make outbound requests on the caller's behalf; bound them per user.
  const probeLimiter = new RateLimiter(now, 30, 60_000)
  const probe = async (c: Context<Env>) => {
    const ctx = await access(c, 'integrations.manage')
    if (!probeLimiter.allow(c.get('userId')))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    return { ...ctx, body: await jsonObject(c) }
  }

  app.post('/workspaces/:workspaceId/sources/rest/test', async (c) => {
    const { body } = await probe(c)
    const result = await testRestConnection(
      { connection: body['connection'], secrets: body['secrets'], path: body['path'] },
      { policy },
    ).catch(draftError)
    return c.json<RestTestResultDto>(result)
  })

  app.post('/workspaces/:workspaceId/sources/rest/sample', async (c) => {
    const { body } = await probe(c)
    const result = await fetchRestSample(
      { connection: body['connection'], resource: body['resource'], secrets: body['secrets'] },
      { policy },
    ).catch(draftError)
    return c.json<RestSampleResultDto>(result)
  })

  app.post('/workspaces/:workspaceId/sources/rest/validate', async (c) => {
    const { body } = await probe(c)
    const result = await validateRestDraft(
      {
        connection: body['connection'],
        resources: body['resources'],
        secrets: body['secrets'],
        fieldMaps: body['fieldMaps'],
        statusMaps: body['statusMaps'],
      },
      { policy },
    ).catch(draftError)
    return c.json<RestValidationDto>(validationDto(result))
  })

  app.post('/workspaces/:workspaceId/sources/rest', async (c) => {
    const { repo, body } = await probe(c)
    const displayName = typeof body['displayName'] === 'string' ? body['displayName'].trim() : ''
    if (displayName.length < 1 || displayName.length > 80)
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', {
        displayName: 'REQUIRED',
      })
    const draft = await validateRestDraft(
      {
        connection: body['connection'],
        resources: body['resources'],
        secrets: body['secrets'],
        fieldMaps: body['fieldMaps'],
        statusMaps: body['statusMaps'],
      },
      { policy },
    ).catch(draftError)
    assertDraftValid(draft)
    const xrefFields = new Set(
      Object.values(draft.fieldMaps).flatMap((m) => (m.crossReferences ?? []).map((x) => x.field)),
    )
    const links = await validateLinks(repo, body['links'], xrefFields)
    const secrets = parseRestSecrets(draft.config.auth, body['secrets'])
    if (!secrets.ok)
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', secrets.errors)
    const activated = await activateRestSource(repo, deps, {
      draft,
      secrets: secrets.value,
      displayName,
      links,
      actorId: c.get('userId'),
    })
    return c.json<ActivatedSourceDto>(activated, 201)
  })

  // Owner-only, on-demand provider evidence, separate from minimized canonical analytics.
  // Existing stored MoySklad connections can read these fixed collections with their vault
  // token; no existing source configuration, sync cursor or revenue mapping is mutated.
  const moyskladRead = async (c: Context<Env>, positions = false, coverageOnly = false) => {
    const { repo } = await access(c, 'integrations.manage')
    if (!probeLimiter.allow(c.get('userId')))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const connection = await restConnection(repo, c.req.param('connectionId') ?? '')
    const stored = storedConfig(connection)
    if (
      stored.template !== 'moysklad' ||
      stored.baseUrl !== 'https://api.moysklad.ru/api/remap/1.2' ||
      (stored.auth.kind !== 'bearer' && stored.auth.kind !== 'basic')
    )
      throw new HttpError(404, 'CONNECTION_NOT_FOUND', 'errors.connectionNotFound')
    const collection = moyskladCollection(c.req.param('collection') ?? '')
    if (!collection) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    const path = positions
      ? moyskladPositionsPath(collection.key, c.req.param('documentId') ?? '')
      : collection.path
    if (!path) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    // One-row provider probe: no customer data returned and no implied import.
    const { limit, offset } = coverageOnly
      ? { limit: 1, offset: 0 }
      : parsePageWindow(c.req.query('limit'), c.req.query('offset'))
    const parsed = parseRestConfig({
      baseUrl: stored.baseUrl,
      auth: stored.auth,
      staticHeaders: { Accept: 'application/json;charset=utf-8' },
      timezone: '+03:00',
      resources: [
        {
          key: 'moysklad_read',
          entityType: 'product_or_service',
          path,
          responseRoot: 'rows',
          idPath: 'id',
          pagination: { kind: 'offset', offsetParam: 'offset', limitParam: 'limit' },
          pageSize: limit,
          timeoutMs: 30_000,
        },
      ],
    })
    if (!parsed.ok) throw new HttpError(500, 'VALIDATION_FAILED', 'errors.validation')
    const credentials = await runtime.vault.get(repo, {
      workspaceId: repo.workspaceId,
      connectionId: connection.id,
    })
    const client = createRestClient({
      config: parsed.value,
      policy,
      ...(deps.restTransport ? { transport: deps.restTransport } : {}),
    })
    try {
      const page = await client.fetchPage(
        parsed.value.resources[0]!,
        credentials,
        { offset },
        undefined,
        now(),
      )
      const body = page.response.body
      const reportedSize =
        body &&
        typeof body === 'object' &&
        !Array.isArray(body) &&
        'meta' in body &&
        body.meta &&
        typeof body.meta === 'object' &&
        'size' in body.meta &&
        typeof body.meta.size === 'number'
          ? body.meta.size
          : null
      if (coverageOnly) {
        c.header('Cache-Control', 'no-store, private')
        return c.json({
          collection: collection.key,
          state:
            reportedSize === 0 && page.records.length === 0
              ? 'empty'
              : reportedSize === null
                ? 'available_unverified'
                : 'available',
          checkedAt: now().toISOString(),
          reportedTotal: reportedSize,
          // Null is not zero; this endpoint does not measure the durable read store.
          storedCount: null,
          coveragePercent: null,
          complete: false,
          source: 'live_provider_probe',
          importedIntoCanonicalAnalytics: false,
        })
      }
      c.header('Cache-Control', 'no-store, private')
      return c.json({
        state: 'read',
        connectionId: connection.id,
        collection: collection.key,
        ...(positions ? { documentId: c.req.param('documentId') ?? '' } : {}),
        rows: page.records,
        offset,
        limit,
        reportedTotal: reportedSize,
        nextOffset: page.next && 'offset' in page.next ? page.next.offset : null,
        // A page of provider data is never evidence that the historic import is complete.
        importedIntoCanonicalAnalytics: false,
      })
    } catch (error) {
      if (isConnectorError(error) && error.code === 'AUTH_SCOPE_MISSING') {
        c.header('Cache-Control', 'no-store, private')
        if (coverageOnly)
          return c.json({
            collection: collection.key,
            state: 'permission_denied',
            checkedAt: now().toISOString(),
            reportedTotal: null,
            storedCount: null,
            coveragePercent: null,
            complete: false,
          })
        return c.json({
          state: 'permission_denied',
          collection: collection.key,
          rows: [],
          offset,
          limit,
          reportedTotal: null,
          nextOffset: null,
          importedIntoCanonicalAnalytics: false,
        })
      }
      if (isConnectorError(error) && error.code === 'RATE_LIMITED')
        throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
      if (coverageOnly && isConnectorError(error) && error.code === 'VALIDATION_FAILED') {
        c.header('Cache-Control', 'no-store, private')
        return c.json({
          collection: collection.key,
          state: 'unsupported_or_invalid',
          checkedAt: now().toISOString(),
          reportedTotal: null,
          storedCount: null,
          coveragePercent: null,
          complete: false,
        })
      }
      throw new HttpError(502, 'PROVIDER_UNAVAILABLE', 'errors.providerUnavailable')
    }
  }

  // Independent read-only token scope discovery. No employee/contact PII escapes this route.
  app.get('/workspaces/:workspaceId/connections/:connectionId/moysklad/permissions', async (c) => {
    const { repo } = await access(c, 'integrations.manage')
    if (!probeLimiter.allow(c.get('userId')))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const connection = await restConnection(repo, c.req.param('connectionId') ?? '')
    const stored = storedConfig(connection)
    if (
      stored.template !== 'moysklad' ||
      stored.baseUrl !== 'https://api.moysklad.ru/api/remap/1.2' ||
      (stored.auth.kind !== 'bearer' && stored.auth.kind !== 'basic')
    )
      throw new HttpError(404, 'CONNECTION_NOT_FOUND', 'errors.connectionNotFound')
    const parsed = parseRestConfig({
      baseUrl: stored.baseUrl,
      auth: stored.auth,
      staticHeaders: { Accept: 'application/json;charset=utf-8' },
      resources: [
        {
          key: 'moysklad_context',
          entityType: 'product_or_service',
          path: '/context/employee',
          responseRoot: '',
          idPath: 'id',
          pagination: { kind: 'none' },
          pageSize: 1,
          timeoutMs: 30_000,
        },
      ],
    })
    if (!parsed.ok) throw new HttpError(500, 'VALIDATION_FAILED', 'errors.validation')
    const credentials = await runtime.vault.get(repo, {
      workspaceId: repo.workspaceId,
      connectionId: connection.id,
    })
    const client = createRestClient({
      config: parsed.value,
      policy,
      ...(deps.restTransport ? { transport: deps.restTransport } : {}),
    })
    try {
      const result = await client.request(parsed.value.resources[0]!, credentials, null)
      const report = projectMoyskladReadPermissions(result.body)
      c.header('Cache-Control', 'no-store, private')
      return c.json({
        source: 'provider_employee_context',
        mode: 'read_permission_hints',
        checkedAt: now().toISOString(),
        connectionId: connection.id,
        collections: report,
        // A permission response is neither a per-endpoint GET nor full archive evidence.
        importedIntoCanonicalAnalytics: false,
        complete: false,
      })
    } catch (error) {
      if (isConnectorError(error) && error.code === 'AUTH_SCOPE_MISSING')
        throw new HttpError(403, 'SOURCE_AUTH_SCOPE_MISSING', 'errors.forbidden')
      if (isConnectorError(error) && error.code === 'RATE_LIMITED')
        throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
      throw new HttpError(502, 'PROVIDER_UNAVAILABLE', 'errors.providerUnavailable')
    }
  })

  app.get('/workspaces/:workspaceId/connections/:connectionId/moysklad/collections', async (c) => {
    const { repo } = await access(c, 'integrations.manage')
    const connection = await restConnection(repo, c.req.param('connectionId') ?? '')
    const config = storedConfig(connection)
    if (config.template !== 'moysklad')
      throw new HttpError(404, 'CONNECTION_NOT_FOUND', 'errors.connectionNotFound')
    c.header('Cache-Control', 'no-store, private')
    return c.json({
      connectionId: connection.id,
      mode: 'on_demand_read_only',
      collections: Object.entries(MOYSKLAD_READ_COLLECTIONS).map(([key, item]) => ({
        key,
        group: item.group,
      })),
      importedIntoCanonicalAnalytics: false,
    })
  })

  app.get('/workspaces/:workspaceId/connections/:connectionId/moysklad/coverage/:collection', (c) =>
    moyskladRead(c, false, true),
  )

  app.get(
    '/workspaces/:workspaceId/connections/:connectionId/moysklad/read/:collection/:documentId/positions',
    (c) => moyskladRead(c, true),
  )
  app.get('/workspaces/:workspaceId/connections/:connectionId/moysklad/read/:collection', (c) =>
    moyskladRead(c),
  )

  app.get('/workspaces/:workspaceId/connections/:connectionId', async (c) => {
    const { repo } = await access(c, 'integrations.read')
    const connection = await restConnection(repo, c.req.param('connectionId') ?? '')
    const [recordCount, jobPage, mapping, versions, rules, issues, auditSummary] =
      await Promise.all([
        repo.countActiveCanonicalRecords(connection.id),
        repo.listSyncJobsPage(connection.id, 10, 0),
        repo.getMapping(connection.id),
        repo.listMappingVersions(connection.id),
        repo.listLinkRules(connection.id),
        repo.listDataQualityIssues(connection.id),
        repo.getConnectionAuditSummary(connection.id),
      ])
    const source = sourceDescription(connection)
    // Database returns the newest ten in a stable order; never load the full history.
    const recent = jobPage.jobs
    return c.json<ConnectionOperationsDetailDto>({
      connection: connectionDto(connection, recordCount, now(), recent[0]),
      owner: auditSummary.createdBy ? { id: auditSummary.createdBy } : null,
      grantedScopes:
        source?.authKind === 'oauth2' ? grantedScopesFromAudit(auditSummary.grantedScopes) : [],
      source,
      mapping: mapping
        ? {
            version: mapping.version,
            createdAt: mapping.createdAt,
            createdBy: mapping.createdBy,
            fieldMaps: mapping.fieldMaps ?? {},
            statusMaps: mapping.statusMaps,
          }
        : null,
      mappingHistory: versions.map((v) => ({
        version: v.version,
        createdAt: v.createdAt,
        createdBy: v.createdBy,
      })),
      jobs: recent.map(syncJobDto),
      jobsTotal: jobPage.total,
      freshnessTargetSeconds: STALE_AFTER_SECONDS,
      linkRules: rules
        .filter((r) => r.fromConnectionId === connection.id)
        .map((r) => ({
          field: r.field,
          toConnectionId: r.toConnectionId,
          toProviderEntityType: r.toProviderEntityType,
        })),
      issues: issues.filter((i) => i.connectionId === connection.id).map(issueDto),
    })
  })

  app.get('/workspaces/:workspaceId/connections/:connectionId/jobs', async (c) => {
    const { repo } = await access(c, 'integrations.read')
    const connection = await restConnection(repo, c.req.param('connectionId') ?? '')
    const { limit, offset } = parsePageWindow(c.req.query('limit'), c.req.query('offset'))
    const page = await repo.listSyncJobsPage(connection.id, limit, offset)
    return c.json({
      items: page.jobs.map(syncJobDto),
      total: page.total,
      limit,
      offset,
    })
  })

  app.get('/workspaces/:workspaceId/audit', async (c) => {
    const { repo } = await access(c, 'workspace.update')
    const { limit, offset } = parsePageWindow(c.req.query('limit'), c.req.query('offset'))
    const page = await repo.listAuditPage([...SECURITY_ADMIN_AUDIT_ACTIONS], limit, offset)
    return c.json({
      // The repository selects only these public feed columns; details are never fetched.
      items: page.entries,
      total: page.total,
      limit,
      offset,
    })
  })

  app.put('/workspaces/:workspaceId/connections/:connectionId/credentials', async (c) => {
    const { repo, body } = await probe(c)
    const { connection, config } = await reconnectTarget(repo, c.req.param('connectionId') ?? '')
    // No provider-attested tenant proof means a new token might belong to a different clinic.
    // Reject before making a provider request or writing to the vault.
    assertSqnsCredentialRotationSafe(config)
    // OAuth tokens are only ever written by the consent flow; reconnecting means re-consenting.
    if (config.auth.kind === 'oauth2')
      throw new HttpError(409, 'OAUTH_REAUTH_REQUIRED', 'errors.oauthReauthRequired')
    const transport = deps.restTransport ? { transport: deps.restTransport } : {}
    let credentials: Record<string, string>
    let nextConfig: RestConfig = config
    if (body['values'] !== undefined) {
      // A catalog source: the person re-enters the preset form, as when connecting it.
      const preset = config.template ? presetById(config.template) : undefined
      // MoySklad proves its account through /context/employee (reconnectMatchesAccount), so it
      // can be reconnected by token even though its preset has no account field.
      if (
        !preset ||
        preset.method !== 'api' ||
        isOAuthOnly(preset) ||
        (!preset.account?.length && preset.id !== 'moysklad')
      )
        throw new HttpError(
          409,
          'PRESET_RECONNECT_UNSUPPORTED',
          'errors.sourceReconnectUnsupported',
        )
      const values = body['values']
      if (!values || typeof values !== 'object' || Array.isArray(values))
        throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { values: 'REQUIRED' })
      const input = await discoverPresetValues(preset, values, { policy, ...transport }).catch(
        draftError,
      )
      const compiled = (() => {
        try {
          return compilePreset(preset, input)
        } catch (error) {
          return draftError(error)
        }
      })()
      assertSameSource(config, compiled.config)
      credentials = secretsForVault(compiled.secrets)
      // A MoySklad source first connected by login/password (Basic) moves to the API token
      // (Bearer) the owner just pasted. Only the auth kind changes: same account, same datasets.
      if (config.template === 'moysklad' && compiled.config.auth.kind !== config.auth.kind) {
        nextConfig = { ...config, auth: compiled.config.auth }
      }
    } else {
      const parsed = parseRestSecrets(config.auth, body['secrets'])
      if (!parsed.ok)
        throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', parsed.errors)
      credentials = secretsForVault(parsed.value)
    }
    const first = nextConfig.resources[0]
    if (!first) throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation')
    await createRestClient({ config: nextConfig, policy, ...transport })
      .fetchPage(first, credentials, null)
      .catch(draftError)
    const target =
      nextConfig === config
        ? connection
        : { ...connection, config: nextConfig as unknown as Record<string, unknown> }
    return c.json<ConnectionMutationDto>(
      await replaceSourceCredentials(repo, deps, target, nextConfig, credentials, c.get('userId')),
    )
  })

  app.put('/workspaces/:workspaceId/connections/:connectionId/config', async (c) => {
    const { repo, body } = await probe(c)
    const connection = await restConnection(repo, c.req.param('connectionId') ?? '')
    const currentConfig = storedConfig(connection)
    // An SQNS singleton has no provider-attested clinic identity. Do not allow
    // resource/mapping edits to bypass the limited-data preset or rebind a clinic.
    if (
      currentConfig.template === 'sqns' &&
      connection.sourceIdentity === 'rest-api:singleton:sqns'
    )
      throw new HttpError(409, 'SOURCE_IDENTITY_UNVERIFIED', 'errors.sourceAccountMismatch')
    const rawConnection = body['connection']
    if (!rawConnection || typeof rawConnection !== 'object' || Array.isArray(rawConnection))
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { connection: 'INVALID' })
    const connectionInput = { ...(rawConnection as Record<string, unknown>) }
    if (!Object.prototype.hasOwnProperty.call(connectionInput, 'staticHeaders'))
      connectionInput['staticHeaders'] = currentConfig.staticHeaders
    const parsedConfig = parseRestConfig({ ...connectionInput, resources: body['resources'] })
    if (!parsedConfig.ok)
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', parsedConfig.errors)
    if (!sameResourceIdentity(currentConfig, parsedConfig.value))
      throw new HttpError(422, 'RESOURCE_IDENTITY_IMMUTABLE', 'errors.resourceIdentityImmutable')
    // A configuration editor can change filters/mapping without changing its account.
    // Compare immutable catalog scopes instead of serializing every query/header/body.
    if (
      currentConfig.template !== parsedConfig.value.template ||
      currentConfig.baseUrl !== parsedConfig.value.baseUrl ||
      !sameCatalogDatasetScopes(currentConfig, parsedConfig.value)
    )
      throw new HttpError(409, 'SOURCE_ACCOUNT_MISMATCH', 'errors.sourceAccountMismatch')
    const displayName = typeof body['displayName'] === 'string' ? body['displayName'].trim() : ''
    if (!displayName || displayName.length > 80)
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', {
        displayName: 'REQUIRED',
      })
    const mapping = await repo.getMapping(connection.id)
    if (!mapping) throw new HttpError(409, 'MAPPING_MISSING', 'errors.mappingMissing')
    const storedCredentials = await runtime.vault.get(repo, {
      workspaceId: repo.workspaceId,
      connectionId: connection.id,
    })
    const rawSecrets = body['secrets'] === undefined ? storedCredentials : body['secrets']
    const parsedSecrets = parseRestSecrets(parsedConfig.value.auth, rawSecrets)
    if (!parsedSecrets.ok)
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', parsedSecrets.errors)
    const draft = await validateRestDraft(
      {
        connection: connectionInput,
        resources: body['resources'],
        secrets: parsedSecrets.value,
        fieldMaps: mapping.fieldMaps ?? {},
        statusMaps: mapping.statusMaps,
      },
      { policy },
    ).catch(draftError)
    if (!draft.valid)
      throw new HttpError(
        422,
        'MAPPING_INVALID',
        'errors.mappingInvalid',
        Object.fromEntries(
          draft.issues
            .filter((i) => i.severity === 'error')
            .map((i) => [`${i.resource}.${i.field}`, i.code]),
        ),
      )
    const at = now().toISOString()
    const effectiveCredentials = secretsForVault(parsedSecrets.value)
    // Reverify identity even when only the configuration changes (e.g. an agency
    // Client-Login header selects another advertiser using the same token).
    try {
      const verifiedNext = await verifiedRemoteAccountIdentity(
        draft.config,
        effectiveCredentials,
        policy,
        deps.restTransport,
      )
      const verifiedPrevious = connection.sourceIdentity?.startsWith('rest-api:account:')
        ? connection.sourceIdentity.slice('rest-api:'.length)
        : await verifiedRemoteAccountIdentity(
            currentConfig,
            storedCredentials,
            policy,
            deps.restTransport,
          )
      if (verifiedNext || verifiedPrevious) {
        if (!verifiedNext || verifiedPrevious !== verifiedNext)
          throw new HttpError(409, 'SOURCE_ACCOUNT_MISMATCH', 'errors.sourceAccountMismatch')
      } else if (!catalogDatasetIdentity(currentConfig)) {
        // Unknown legacy account scope: retain the strict baseline until an
        // authenticated identity adapter exists; never invent a matching account.
        assertSameSource(currentConfig, draft.config)
      }
      if (connection.sourceIdentity) {
        const derived = verifiedNext ?? catalogDatasetIdentity(draft.config)
        if (!derived || connection.sourceIdentity !== `rest-api:${derived}`)
          throw new HttpError(409, 'SOURCE_ACCOUNT_MISMATCH', 'errors.sourceAccountMismatch')
      }
    } catch (error) {
      if (error instanceof AccountIdentityVerificationError)
        throw new HttpError(502, 'SOURCE_IDENTITY_UNVERIFIED', 'errors.sourceAccountMismatch')
      throw error
    }
    const updated: Connection = {
      ...connection,
      displayName,
      accountDescriptor: new URL(draft.config.baseUrl).host,
      config: draft.config as unknown as Record<string, unknown>,
      capabilities: draft.capabilities,
    }
    // The store refuses this too; a payment-only source cannot be edited into a CRM-like one.
    if (!occupiesSourceSlot(connection) && occupiesSourceSlot(updated))
      throw new HttpError(409, 'ENTITLEMENT_EXCEEDED', 'errors.entitlementExceeded')
    if (body['secrets'] !== undefined) {
      // Connection and encrypted credentials must commit atomically. If the database
      // rejects credential rotation, the old config remains intact as well.
      await repo.saveConnectionWithCredential(updated, (previous) =>
        runtime.vault.seal(
          {
            workspaceId: repo.workspaceId,
            connectionId: connection.id,
            providerKey: connection.providerKey,
          },
          effectiveCredentials,
          at,
          previous,
        ),
      )
    } else {
      await repo.saveConnection(updated)
    }
    runtime.bindConnector(
      updated.id,
      createRestConnector({ config: draft.config, capabilities: draft.capabilities, policy }),
    )
    await repo.appendAudit({
      id: randomUUID(),
      actorId: c.get('userId'),
      action: 'connection_config_changed',
      targetType: 'connection',
      targetId: updated.id,
      at,
      details: { credentialsRotated: body['secrets'] !== undefined },
    })
    const recovery = await enqueueRecovery(repo, updated, deps, 'initial')
    return c.json<ConnectionMutationDto>({
      connection: connectionDto(
        recovery.connection,
        await repo.countActiveCanonicalRecords(updated.id),
        now(),
        recovery.job,
      ),
      jobId: recovery.job.id,
    })
  })

  app.post('/workspaces/:workspaceId/connections/:connectionId/recover', async (c) => {
    const { repo } = await probe(c)
    const connection = await restConnection(repo, c.req.param('connectionId') ?? '')
    const config = storedConfig(connection)
    const mapping = await repo.getMapping(connection.id)
    if (!mapping) throw new HttpError(409, 'MAPPING_MISSING', 'errors.mappingMissing')
    const credentials = await runtime.vault.get(repo, {
      workspaceId: repo.workspaceId,
      connectionId: connection.id,
    })
    const draft = await validateRestDraft(
      {
        connection: {
          baseUrl: config.baseUrl,
          auth: config.auth,
          staticHeaders: config.staticHeaders,
        },
        resources: config.resources,
        secrets: credentials,
        fieldMaps: mapping.fieldMaps ?? {},
        statusMaps: mapping.statusMaps,
      },
      { policy },
    ).catch(draftError)
    if (!draft.valid) throw new HttpError(422, 'MAPPING_INVALID', 'errors.mappingInvalid')
    runtime.bindConnector(
      connection.id,
      createRestConnector({ config, capabilities: draft.capabilities, policy }),
    )
    const at = now().toISOString()
    await repo.appendAudit({
      id: randomUUID(),
      actorId: c.get('userId'),
      action: 'manual_sync',
      targetType: 'connection',
      targetId: connection.id,
      at,
      details: { recovery: true },
    })
    const recovery = await enqueueRecovery(repo, connection, deps)
    return c.json<ConnectionMutationDto>({
      connection: connectionDto(
        recovery.connection,
        await repo.countActiveCanonicalRecords(connection.id),
        now(),
        recovery.job,
      ),
      jobId: recovery.job.id,
    })
  })

  app.delete('/workspaces/:workspaceId/connections/:connectionId', async (c) => {
    const { repo } = await access(c, 'integrations.manage')
    const connection = await restConnection(repo, c.req.param('connectionId') ?? '')
    // Generic webhook presets, including Tilda, are ordinary removable sources.
    // The old REST-only guard returned 400 NOT_A_REST_SOURCE before the user
    // could revoke their webhook secret or remove the placeholder from the UI.
    // Keep arbitrary non-REST providers out of this route.
    if (connection.providerKey === REST_CONNECTOR_KEY) storedConfig(connection)
    else if (
      connection.providerKey !== 'generic-webhook' &&
      connection.providerKey !== 'tbank-eacq' &&
      connection.providerKey !== 'tbank-tacq'
    )
      throw new HttpError(400, 'NOT_A_REST_SOURCE', 'errors.notRestSource')
    await runtime.removeConnection(repo, connection.id, c.get('userId'))
    return c.body(null, 204)
  })

  /** Impact of a proposed mapping version, checked against a fresh sample with stored credentials. */
  const impactOf = async (
    repo: WorkspaceRepository,
    connection: Connection,
    body: Record<string, unknown>,
  ) => {
    const config = storedConfig(connection)
    const fieldMaps = parseFieldMaps(body['fieldMaps'] ?? {})
    const statusMaps = parseStatusMaps(body['statusMaps'])
    if (!fieldMaps.ok || !statusMaps.ok)
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', {
        ...(fieldMaps.ok ? {} : fieldMaps.errors),
        ...(statusMaps.ok ? {} : statusMaps.errors),
      })
    const current = await repo.getMapping(connection.id)
    if (!current) throw new HttpError(409, 'MAPPING_MISSING', 'errors.mappingMissing')
    const credentials = await runtime.vault.get(repo, {
      workspaceId: repo.workspaceId,
      connectionId: connection.id,
    })
    const client = createRestClient({ config, policy })
    const samples: Record<string, unknown[]> = {}
    for (const resource of config.resources) {
      samples[resource.key] = await client
        .fetchPage(resource, credentials, null)
        .then((p) => p.records)
        .catch(draftError)
    }
    const validation = validateMapping(config, fieldMaps.value, statusMaps.value, samples)
    const next = { fieldMaps: fieldMaps.value, statusMaps: statusMaps.value }
    const changes = diffMappings(current, next)
    const affected = await affectedRecords(repo, connection, config, changes)
    return {
      config,
      current,
      next,
      impact: {
        currentVersion: current.version,
        changes,
        affectedRecords: affected,
        changesHistoricalSemantics: changes.length > 0 && affected > 0,
        validation: validationDto({
          ...validation,
          capabilities: restCapabilities(config, fieldMaps.value),
        }),
      } satisfies MappingImpactDto,
    }
  }

  app.post('/workspaces/:workspaceId/connections/:connectionId/mapping/preview', async (c) => {
    const { repo, body } = await probe(c)
    const connection = await restConnection(repo, c.req.param('connectionId') ?? '')
    return c.json<MappingImpactDto>((await impactOf(repo, connection, body)).impact)
  })

  app.put('/workspaces/:workspaceId/connections/:connectionId/mapping', async (c) => {
    const { repo, body } = await probe(c)
    const connection = await restConnection(repo, c.req.param('connectionId') ?? '')
    const { config, current, next, impact } = await impactOf(repo, connection, body)
    if (body['baseVersion'] !== current.version)
      throw new HttpError(409, 'MAPPING_VERSION_CONFLICT', 'errors.mappingVersionConflict')
    if (!impact.validation.valid)
      throw new HttpError(
        422,
        'MAPPING_INVALID',
        'errors.mappingInvalid',
        Object.fromEntries(
          impact.validation.issues
            .filter((i) => i.severity === 'error')
            .map((i) => [`${i.resource}.${i.field}`, i.code]),
        ),
      )
    if (impact.changes.length === 0) {
      const recovery =
        connection.health.status === 'action_required'
          ? await enqueueRecovery(repo, connection, deps)
          : null
      return c.json<MappingUpdatedDto>({
        version: current.version,
        reprocessJobId: recovery?.job.id ?? null,
      })
    }
    if (impact.changesHistoricalSemantics && body['confirmHistoricalChange'] !== true)
      throw new HttpError(
        409,
        'MAPPING_CONFIRMATION_REQUIRED',
        'errors.mappingConfirmationRequired',
      )
    const actorId = c.get('userId')
    const profile: Omit<MappingProfile, 'id' | 'workspaceId' | 'createdAt'> = {
      connectionId: connection.id,
      version: current.version + 1,
      createdBy: actorId,
      statusMaps: next.statusMaps,
      fieldMaps: next.fieldMaps,
      requiredFields: requiredFieldsFor(config, next.fieldMaps),
    }
    await runtime.saveMapping(repo, profile, actorId)
    const updatedConnection: Connection = {
      ...connection,
      capabilities: restCapabilities(config, next.fieldMaps),
    }
    await repo.saveConnection(updatedConnection)
    let reprocessJobId: string | null = null
    if (impact.changesHistoricalSemantics) {
      const at = now().toISOString()
      // Bounded reprocessing: a full scan of the history window re-normalizes under the new
      // version (the mapping version is part of each record's provider version).
      const { job } = await enqueueRecovery(repo, updatedConnection, deps, 'initial')
      reprocessJobId = job.id
      await repo.appendAudit({
        id: randomUUID(),
        actorId,
        action: 'reprocess_requested',
        targetType: 'connection',
        targetId: connection.id,
        at,
        details: {
          fromVersion: current.version,
          toVersion: profile.version,
          affectedRecords: impact.affectedRecords,
          changes: impact.changes.length,
          jobId: job.id,
        },
      })
    } else if (connection.health.status === 'action_required') {
      reprocessJobId = (await enqueueRecovery(repo, updatedConnection, deps)).job.id
    }
    return c.json<MappingUpdatedDto>({ version: profile.version, reprocessJobId })
  })
}
