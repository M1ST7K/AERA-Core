import {
  ASK_SOURCE_NATIVE_PAGE_SIZE,
  isAskSourceNativeResourceKey,
  validAskSourceNativeFields,
} from '@aera/domain'
import {
  createRestClient,
  parseRestConfig,
  REST_CONNECTOR_KEY,
  type EgressPolicy,
  type RestTransport,
  type RestResource,
} from '@aera/connector-rest'
import type { OAuthClients } from '@aera/connector-sdk'
import { isConnectorError } from '@aera/connector-sdk'
import type { AskSourceNativeGrant, DrizzleAskSourceNativeStore } from '@aera/db'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'

const ID = /^[A-Za-z0-9_-]{1,128}$/
const BLOCKED_PATH =
  /(?:^|[/?=_-])(?:delete|destroy|remove|update|edit|create|send|transfer|refund|execute|trigger|cancel|approve|archive|disable|modify)(?:[/?=_-]|$)/i

export type AskRestResourceArgs = {
  connectionId: string
  resourceKey: string
  fields: string[]
  /** Page/offset based, bounded; client never supplies URLs, cursors or SQL. */
  page?: number
}
export type AskRestResourceResult = {
  workspaceId: string
  connectionId: string
  resourceKey: string
  providerKey: 'rest-api'
  provenance: 'live_declared_rest_resource'
  state:
    | 'unverified'
    | 'permission_denied'
    | 'rate_limited'
    | 'auth_expired'
    | 'provider_unavailable'
    | 'unsupported'
    | 'not_consented'
  reason: string
  fetchedAt: string
  returnedRows: number
  rows: Array<{ fields: Record<string, string | number | boolean | null> }>
  nextPage: number | null
  fieldPresenceVerified: false
  sourceCompletenessVerified: false
  providerTokenScopesVerified: false
  modelDisclosureAllowed: false
  rawDocumentsReturned: false
}

export const ASK_REST_NATIVE_CONFIRMATION = 'I_AUTHORIZE_FIRST_PARTY_ASK_REST_RESOURCE_FIELDS'
export const ASK_REST_NATIVE_MAX_PAGE = 10000

/** A single, current, saved GET resource. Never execute arbitrary client URLs. */
export function safeAskRestResource(resource: RestResource): boolean {
  return (
    (resource.method === undefined || resource.method === 'GET') &&
    resource.window !== 'daily' &&
    (resource.responseFormat === undefined || resource.responseFormat === 'json') &&
    ['none', 'page', 'offset'].includes(resource.pagination.kind) &&
    !BLOCKED_PATH.test(resource.path) &&
    resource.pageSize > 0 &&
    resource.pageSize <= 200 &&
    (!resource.fixedPageSize || resource.fixedPageSize <= ASK_SOURCE_NATIVE_PAGE_SIZE) &&
    resource.path.startsWith('/') &&
    !resource.path.startsWith('//')
  )
}

export function validAskRestResourceArgs(input: unknown): input is AskRestResourceArgs {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false
  const obj = input as Record<string, unknown>
  const fields = Object.keys(obj)
  return (
    fields.length >= 3 &&
    fields.length <= 4 &&
    fields.every((key) => ['connectionId', 'resourceKey', 'fields', 'page'].includes(key)) &&
    typeof obj['connectionId'] === 'string' &&
    ID.test(obj['connectionId']) &&
    isAskSourceNativeResourceKey(obj['resourceKey']) &&
    validAskSourceNativeFields(obj['fields']) &&
    (obj['page'] === undefined ||
      (typeof obj['page'] === 'number' &&
        Number.isInteger(obj['page']) &&
        obj['page'] >= 0 &&
        obj['page'] <= ASK_REST_NATIVE_MAX_PAGE))
  )
}

export function validAskRestResourceConsent(input: unknown): input is {
  connectionId: string
  resourceKey: string
  fields: string[]
  expiresAt: string
  confirmation: typeof ASK_REST_NATIVE_CONFIRMATION
} {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false
  const obj = input as Record<string, unknown>
  const keys = Object.keys(obj)
  return (
    keys.length === 5 &&
    keys.every((key) =>
      ['connectionId', 'resourceKey', 'fields', 'expiresAt', 'confirmation'].includes(key),
    ) &&
    validAskRestResourceArgs({
      connectionId: obj['connectionId'],
      resourceKey: obj['resourceKey'],
      fields: obj['fields'],
    }) &&
    obj['confirmation'] === ASK_REST_NATIVE_CONFIRMATION &&
    typeof obj['expiresAt'] === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(obj['expiresAt']) &&
    Number.isFinite(Date.parse(obj['expiresAt']))
  )
}

function sanitizedScalar(value: unknown): string | number | boolean | null {
  if (typeof value === 'string')
    return value.length > 0 &&
      value.length <= 256 &&
      !Array.from(value).some(
        (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
      )
      ? value
      : null
  if (typeof value === 'number')
    return Number.isFinite(value) && Math.abs(value) <= 1_000_000_000_000_000 ? value : null
  if (typeof value === 'boolean') return value
  return null
}

/** Rebuild fixed client DTO even if a provider or adapter adds extra properties. */
export function projectAskRestResourceRows(
  raw: unknown[],
  fields: string[],
): AskRestResourceResult['rows'] {
  if (
    !Array.isArray(raw) ||
    raw.length > ASK_SOURCE_NATIVE_PAGE_SIZE ||
    !validAskSourceNativeFields(fields)
  )
    throw new Error('ASK_REST_PROVIDER_PAGE_UNSAFE')
  return raw.map((record) => {
    if (!record || typeof record !== 'object' || Array.isArray(record))
      throw new Error('ASK_REST_PROVIDER_ROW_UNSUPPORTED')
    const source = record as Record<string, unknown>
    const out: Record<string, string | number | boolean | null> = Object.create(null)
    for (const field of fields)
      out[field] = Object.hasOwn(source, field) ? sanitizedScalar(source[field]) : null
    return { fields: out }
  })
}

export type AskRestResourceReaderDeps = {
  runtime: IntegrationRuntime
  grantStore: Pick<DrizzleAskSourceNativeStore, 'grantSummary' | 'auditRead' | 'actorCanRead'>
  policy: EgressPolicy
  now: () => Date
  oauthClients?: OAuthClients
  transport?: RestTransport
}

/**
 * Provider-neutral REST read execution with separate owner consent.
 * A source "healthy" flag is never permission evidence. Provider 403/429 is
 * explicit, never silently treated as an empty list. No model/tool planning
 * sends a raw HTTP method/URL, arbitrary filter or provider response.
 */
export async function readAskRestResource(input: {
  repo: WorkspaceRepository
  actorId: string
  args: AskRestResourceArgs
  deps: AskRestResourceReaderDeps
}): Promise<AskRestResourceResult> {
  if (!validAskRestResourceArgs(input.args) || !input.actorId || input.actorId.length > 128)
    throw new Error('ASK_REST_ARGUMENTS_INVALID')
  const at = input.deps.now()
  const args = input.args
  const scope = {
    workspaceId: input.repo.workspaceId,
    connectionId: args.connectionId,
    resourceKey: args.resourceKey,
  }
  const common: Omit<AskRestResourceResult, 'state' | 'reason'> = {
    ...scope,
    providerKey: REST_CONNECTOR_KEY,
    provenance: 'live_declared_rest_resource' as const,
    fetchedAt: at.toISOString(),
    returnedRows: 0,
    rows: [],
    nextPage: null,
    fieldPresenceVerified: false as const,
    sourceCompletenessVerified: false as const,
    providerTokenScopesVerified: false as const,
    modelDisclosureAllowed: false as const,
    rawDocumentsReturned: false as const,
  }
  // A separate owner's consent cannot authorize an unrelated requester.
  // Check active actor RBAC before vault access or any remote provider GET.
  if (
    !(await input.deps.grantStore.actorCanRead({
      workspaceId: scope.workspaceId,
      actorId: input.actorId,
    }))
  )
    return { ...common, state: 'not_consented', reason: 'OWNER_PERMISSION_REQUIRED' }
  const grant = await input.deps.grantStore.grantSummary({
    ...scope,
    at: at.toISOString(),
  })
  if (!grant || args.fields.some((field) => !grant.fields.includes(field)))
    return { ...common, state: 'not_consented', reason: 'OWNER_SOURCE_FIELD_GRANT_REQUIRED' }
  const connection = await input.repo.getConnection(args.connectionId)
  if (
    !connection ||
    connection.workspaceId !== scope.workspaceId ||
    connection.providerKey !== REST_CONNECTOR_KEY ||
    connection.health.status === 'disconnected'
  )
    return { ...common, state: 'unsupported', reason: 'SOURCE_NOT_AVAILABLE' }
  const parsed = parseRestConfig(connection.config ?? {})
  if (!parsed.ok) return { ...common, state: 'unsupported', reason: 'SOURCE_CONFIG_INVALID' }
  const resource = parsed.value.resources.find((item) => item.key === args.resourceKey)
  if (
    !resource ||
    !safeAskRestResource(resource) ||
    ['token_exchange', 'body_template'].includes(parsed.value.auth.kind)
  )
    return { ...common, state: 'unsupported', reason: 'READ_ONLY_RESOURCE_MODE_UNSUPPORTED' }
  const p = resource.pagination
  if (args.page !== undefined && args.page > 0 && p.kind === 'none')
    return { ...common, state: 'unsupported', reason: 'RESOURCE_NOT_PAGINATED' }
  const page =
    p.kind === 'offset'
      ? {
          offset: (args.page ?? 0) * Math.min(resource.pageSize, ASK_SOURCE_NATIVE_PAGE_SIZE),
        }
      : p.kind === 'page'
        ? {
            page: p.firstPage + (args.page ?? 0),
          }
        : null
  const normalized = {
    ...resource,
    pageSize: Math.min(resource.pageSize, ASK_SOURCE_NATIVE_PAGE_SIZE),
    timeoutMs: Math.min(resource.timeoutMs, 15_000),
  }
  // A resource field grant must exist BEFORE unlocking an integration secret.
  let response
  try {
    const credentials = await input.deps.runtime.vault.get(input.repo, {
      workspaceId: scope.workspaceId,
      connectionId: scope.connectionId,
    })
    const client = createRestClient({
      config: parsed.value,
      policy: input.deps.policy,
      ...(input.deps.oauthClients ? { oauthClients: input.deps.oauthClients } : {}),
      ...(input.deps.transport ? { transport: input.deps.transport } : {}),
    })
    response = await client.fetchPage(normalized, credentials, page, undefined, at, {
      key: scope.workspaceId + ':' + scope.connectionId,
    })
  } catch (error) {
    const code = isConnectorError(error) ? error.code : null
    const state =
      code === 'AUTH_SCOPE_MISSING'
        ? 'permission_denied'
        : code === 'RATE_LIMITED'
          ? 'rate_limited'
          : code === 'AUTH_EXPIRED' || code === 'AUTH_INVALID' || code === 'AUTH_REVOKED'
            ? 'auth_expired'
            : 'provider_unavailable'
    return {
      ...common,
      state,
      reason:
        code === 'AUTH_SCOPE_MISSING'
          ? 'PROVIDER_TOKEN_SCOPE_DENIED'
          : code === 'RATE_LIMITED'
            ? 'PROVIDER_RATE_LIMITED'
            : state === 'auth_expired'
              ? 'PROVIDER_CREDENTIAL_RECONNECT_REQUIRED'
              : 'PROVIDER_READ_UNAVAILABLE',
    }
  }
  const latest: AskSourceNativeGrant | null = await input.deps.grantStore.grantSummary({
    ...scope,
    at: input.deps.now().toISOString(),
  })
  if (
    !latest ||
    latest.revision !== grant.revision ||
    latest.configDigest !== grant.configDigest ||
    args.fields.some((field) => !latest.fields.includes(field))
  )
    return { ...common, state: 'not_consented', reason: 'OWNER_FIELD_GRANT_CHANGED_DURING_READ' }
  if (response.records.length > ASK_SOURCE_NATIVE_PAGE_SIZE)
    return { ...common, state: 'unsupported', reason: 'PROVIDER_PAGE_EXCEEDS_SAFE_LIMIT' }
  const rows = projectAskRestResourceRows(response.records, args.fields)
  // The final owner, source and consent fence must be atomic with a durable,
  // values-free audit. Do not release a successfully fetched page on failure.
  const audited = await input.deps.grantStore.auditRead({
    ...scope,
    actorId: input.actorId,
    revision: grant.revision,
    configDigest: grant.configDigest,
    requestedFields: args.fields,
    returnedRows: rows.length,
  })
  if (!audited)
    return { ...common, state: 'not_consented', reason: 'OWNER_FIELD_GRANT_CHANGED_DURING_READ' }
  const nextPage =
    response.next &&
    (p.kind === 'page' || p.kind === 'offset') &&
    (args.page ?? 0) < ASK_REST_NATIVE_MAX_PAGE
      ? (args.page ?? 0) + 1
      : null
  return {
    ...common,
    state: 'unverified',
    reason:
      nextPage !== null
        ? 'LIVE_PAGE_MORE_AVAILABLE_UNVERIFIED'
        : 'LIVE_PAGE_READ_NO_SOURCE_COMPLETENESS_PROOF',
    returnedRows: rows.length,
    rows,
    nextPage,
  }
}

/**
 * Second, independent output allowlist: an adapter bug cannot smuggle a raw
 * provider object, extra fields or credential into the authenticated API DTO.
 */
export function projectAskRestResourceResult(
  result: AskRestResourceResult,
  workspaceId: string,
  args: AskRestResourceArgs,
): AskRestResourceResult {
  const permittedStates: AskRestResourceResult['state'][] = [
    'unverified',
    'permission_denied',
    'rate_limited',
    'auth_expired',
    'provider_unavailable',
    'unsupported',
    'not_consented',
  ]
  if (
    !validAskRestResourceArgs(args) ||
    result.workspaceId !== workspaceId ||
    result.connectionId !== args.connectionId ||
    result.resourceKey !== args.resourceKey ||
    result.providerKey !== 'rest-api' ||
    result.provenance !== 'live_declared_rest_resource' ||
    !permittedStates.includes(result.state) ||
    !result.fetchedAt ||
    !Number.isFinite(Date.parse(result.fetchedAt)) ||
    result.fieldPresenceVerified !== false ||
    result.sourceCompletenessVerified !== false ||
    result.providerTokenScopesVerified !== false ||
    result.modelDisclosureAllowed !== false ||
    result.rawDocumentsReturned !== false ||
    !Array.isArray(result.rows) ||
    result.rows.length > ASK_SOURCE_NATIVE_PAGE_SIZE ||
    (result.state !== 'unverified' && result.rows.length > 0) ||
    (result.nextPage !== null &&
      (!Number.isInteger(result.nextPage) ||
        result.nextPage < 0 ||
        result.nextPage > ASK_REST_NATIVE_MAX_PAGE))
  )
    throw new Error('ASK_REST_RESULT_SCOPE_VIOLATION')
  const rows = result.rows.map((row) => {
    if (!row || !row.fields || typeof row.fields !== 'object' || Array.isArray(row.fields))
      throw new Error('ASK_REST_RESULT_ROW_VIOLATION')
    const out: Record<string, string | number | boolean | null> = Object.create(null)
    for (const field of args.fields) out[field] = sanitizedScalar(row.fields[field])
    return { fields: out }
  })
  return {
    workspaceId,
    connectionId: args.connectionId,
    resourceKey: args.resourceKey,
    providerKey: 'rest-api',
    provenance: 'live_declared_rest_resource',
    state: result.state,
    reason:
      typeof result.reason === 'string' && /^[A-Z][A-Z0-9_]{0,99}$/.test(result.reason)
        ? result.reason
        : 'PROVIDER_RESULT_UNVERIFIED',
    fetchedAt: new Date(result.fetchedAt).toISOString(),
    returnedRows: rows.length,
    rows,
    nextPage: result.nextPage,
    fieldPresenceVerified: false,
    sourceCompletenessVerified: false,
    providerTokenScopesVerified: false,
    modelDisclosureAllowed: false,
    rawDocumentsReturned: false,
  }
}
