import { ConnectorError, type OAuthClients } from '@aera/connector-sdk'
import type { ConnectorCapabilities, EntityFieldMap, MappingProfile } from '@aera/domain'
import {
  parseBaseUrl,
  parseResource,
  parseRestConfig,
  parseRestSecrets,
  type ConfigErrors,
  type RestConfig,
  type RestResource,
  type RestSecrets,
} from './config'
import {
  connectorErrorFromHttp,
  createRestClient,
  httpStatusError,
  restCapabilities,
  type RestTransport,
} from './connector'
import type { EgressPolicy } from './egress'
import { RestHttpError, safeGetJson, type SafeRequest } from './http'
import { validateMapping, type MappingValidation } from './mapping'
import { parseFieldMaps, parseStatusMaps } from './mapping-input'
import { discoverFields, readPath, type DiscoveredField } from './paths'

/**
 * Pre-activation operations for the connection wizard. They run server-side with the secret
 * supplied in the request; the secret is used for one outbound call and never stored, logged
 * or returned.
 */
export class DraftError extends Error {
  constructor(readonly errors: ConfigErrors) {
    super('Invalid REST source draft')
    this.name = 'DraftError'
  }
}

export type ProbeOptions = {
  policy: EgressPolicy
  resolve?: SafeRequest['resolve']
  /** Test seam; production uses the hardened HTTP client. */
  transport?: RestTransport
  /**
   * Vault-shaped credentials written by a server flow (OAuth consent) rather than typed by a
   * person; used instead of the parsed `secrets` for the probe requests.
   */
  credentials?: Readonly<Record<string, string>>
  /** Clock for OAuth token expiry. */
  now?: () => Date
  /** Server-configured OAuth clients (their per-client headers apply to probe requests). */
  oauthClients?: OAuthClients
  /** Server-side observability hook. The caller must sanitize any captured exception. */
  onValidationProbeError?: (error: unknown, resourceKey: string) => void
}

const clientOptions = (config: RestConfig, options: ProbeOptions) => ({
  config,
  policy: options.policy,
  ...(options.resolve ? { resolve: options.resolve } : {}),
  ...(options.transport ? { transport: options.transport } : {}),
  ...(options.now ? { now: options.now } : {}),
  ...(options.oauthClients ? { oauthClients: options.oauthClients } : {}),
})

type Draft = { config: RestConfig; secrets: RestSecrets }

function secretsRecord(secrets: RestSecrets): Record<string, string> {
  return Object.fromEntries(Object.entries(secrets).filter(([, v]) => typeof v === 'string'))
}

/** Parses connection + resources + secrets; throws DraftError with field codes. */
export function parseDraft(raw: {
  connection: unknown
  resources: unknown
  secrets: unknown
}): Draft {
  const connection = (typeof raw.connection === 'object' && raw.connection) || {}
  const parsed = parseRestConfig({ ...connection, resources: raw.resources })
  if (!parsed.ok) throw new DraftError(parsed.errors)
  const secrets = parseRestSecrets(parsed.value.auth, raw.secrets)
  if (!secrets.ok) throw new DraftError(secrets.errors)
  return { config: parsed.value, secrets: secrets.value }
}

export type ConnectionTestResult = {
  reachable: boolean
  /** null when the endpoint answered but did not prove the credentials either way. */
  authAccepted: boolean | null
  httpStatus: number | null
  latencyMs: number | null
  code: string
}

/** "Проверить соединение": one authenticated GET against the base URL or a given path. */
export async function testRestConnection(
  raw: { connection: unknown; secrets: unknown; path?: unknown },
  options: ProbeOptions,
): Promise<ConnectionTestResult> {
  const probePath = typeof raw.path === 'string' && raw.path ? raw.path : '/'
  const connection = (typeof raw.connection === 'object' && raw.connection) || {}
  const parsed = parseRestConfig({
    ...connection,
    resources: [{ key: 'probe', entityType: 'customer', path: probePath, idPath: 'id' }],
  })
  if (!parsed.ok) throw new DraftError(parsed.errors)
  const secrets = parseRestSecrets(parsed.value.auth, raw.secrets)
  if (!secrets.ok) throw new DraftError(secrets.errors)
  const client = createRestClient(clientOptions(parsed.value, options))
  const resource = parsed.value.resources[0]!
  const url = new URL(parsed.value.baseUrl)
  url.pathname = `${url.pathname.replace(/\/$/, '')}${resource.path}`
  try {
    const response = await (options.transport ?? safeGetJson)({
      url,
      headers: client.headersFor(secretsRecord(secrets.value)),
      policy: options.policy,
      timeoutMs: resource.timeoutMs,
      ...(options.resolve ? { resolve: options.resolve } : {}),
    }).catch((error: unknown) => {
      // A non-JSON 2xx still proves the endpoint and the credentials.
      if (error instanceof RestHttpError && error.failure === 'INVALID_JSON')
        return { status: 200, headers: {}, body: null, bytes: 0, durationMs: 0 }
      throw error
    })
    if (response.status >= 200 && response.status < 300)
      return {
        reachable: true,
        authAccepted: true,
        httpStatus: response.status,
        latencyMs: response.durationMs,
        code: 'OK',
      }
    const error = httpStatusError(response)
    const authFailure = error.code.startsWith('AUTH_')
    return {
      reachable: true,
      authAccepted: authFailure ? false : null,
      httpStatus: response.status,
      latencyMs: response.durationMs,
      code: authFailure || error.code === 'RATE_LIMITED' ? error.code : `HTTP_${response.status}`,
    }
  } catch (error) {
    if (error instanceof RestHttpError)
      return {
        reachable: false,
        authAccepted: null,
        httpStatus: null,
        latencyMs: null,
        code:
          error.failure === 'EGRESS_BLOCKED'
            ? `EGRESS_BLOCKED:${error.detail ?? ''}`
            : error.failure,
      }
    throw error
  }
}

export type SampleResult = {
  records: unknown[]
  recordCount: number
  hasMore: boolean
  fields: DiscoveredField[]
  /** When the configured root is not an array: top-level paths that are arrays. */
  rootCandidates: string[]
}

const SAMPLE_RECORDS = 5

/** Bounds provider data returned to the wizard: depth, width and string length. */
export function boundedSample(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return value.length > 200 ? `${value.slice(0, 200)}…` : value
  if (value === null || typeof value !== 'object') return value
  if (depth >= 6) return '…'
  if (Array.isArray(value)) return value.slice(0, 5).map((v) => boundedSample(v, depth + 1))
  return Object.fromEntries(
    Object.entries(value)
      .slice(0, 50)
      .map(([k, v]) => [k.slice(0, 64), boundedSample(v, depth + 1)]),
  )
}

function arrayPaths(body: unknown): string[] {
  if (Array.isArray(body)) return ['']
  if (!body || typeof body !== 'object') return []
  const found: string[] = []
  for (const [key, value] of Object.entries(body).slice(0, 50)) {
    if (Array.isArray(value)) found.push(key)
    else if (value && typeof value === 'object')
      for (const [inner, v] of Object.entries(value).slice(0, 50))
        if (Array.isArray(v)) found.push(`${key}.${inner}`)
  }
  return found.slice(0, 10)
}

/** "Получить пример": first page of one resource, bounded, with discovered field paths. */
export async function fetchRestSample(
  raw: { connection: unknown; resource: unknown; secrets: unknown },
  options: ProbeOptions,
): Promise<SampleResult> {
  const errors: ConfigErrors = {}
  const connection = (typeof raw.connection === 'object' && raw.connection) || {}
  const base = parseBaseUrl((connection as Record<string, unknown>)['baseUrl'])
  if (base.error) errors['baseUrl'] = base.error
  const draftResource = parseResource(raw.resource, 'resource', errors)
  if (!draftResource || base.error) throw new DraftError(errors)
  const { config, secrets } = parseDraft({
    connection,
    resources: [raw.resource],
    secrets: raw.secrets,
  })
  const resource: RestResource = config.resources[0]!
  const client = createRestClient(clientOptions(config, options))
  const response = await client.request(resource, secretsRecord(secrets), null)
  const root = readPath(response.body, resource.responseRoot)
  if (!Array.isArray(root))
    return {
      records: [],
      recordCount: 0,
      hasMore: false,
      fields: [],
      rootCandidates: arrayPaths(response.body),
    }
  const page = client.pageFrom(resource, response, null)
  return {
    records: page.records.slice(0, SAMPLE_RECORDS).map((r) => boundedSample(r)),
    recordCount: page.records.length,
    hasMore: page.next !== null,
    fields: discoverFields(page.records),
    rootCandidates: [],
  }
}

export type DraftValidation = MappingValidation & {
  capabilities: ConnectorCapabilities
  config: RestConfig
  fieldMaps: Record<string, EntityFieldMap>
  statusMaps: MappingProfile['statusMaps']
}

/** Validates a complete draft against a fresh server-side sample of every resource. */
export async function validateRestDraft(
  raw: {
    connection: unknown
    resources: unknown
    secrets: unknown
    fieldMaps: unknown
    statusMaps: unknown
  },
  options: ProbeOptions,
): Promise<DraftValidation> {
  const { config, secrets } = parseDraft(raw)
  const fieldMaps = parseFieldMaps(raw.fieldMaps ?? {})
  const statusMaps = parseStatusMaps(raw.statusMaps)
  if (!fieldMaps.ok || !statusMaps.ok)
    throw new DraftError({
      ...(fieldMaps.ok ? {} : fieldMaps.errors),
      ...(statusMaps.ok ? {} : statusMaps.errors),
    })
  const client = createRestClient(clientOptions(config, options))
  const samples: Record<string, unknown[]> = {}
  for (const resource of config.resources) {
    const credentials = options.credentials ?? secretsRecord(secrets)
    const probeResource =
      config.template === 'moysklad'
        ? { ...resource, pageSize: Math.min(resource.pageSize, 10) }
        : resource
    try {
      samples[resource.key] = (await client.isAvailable(
        probeResource,
        credentials,
        options.now?.(),
      ))
        ? (await client.fetchPage(probeResource, credentials, null)).records
        : []
    } catch (error) {
      // Keep evidence of the original failure before mapping it to a generic DraftError.
      // This is internal-only; the callback must never expose raw errors to the client.
      try {
        options.onValidationProbeError?.(error, resource.key)
      } catch {
        /* diagnostic is best effort */
      }
      const e = connectorErrorFromHttp(error)
      // Which resource a provider refused, and how, without credentials or provider text: without
      // it a failed connect leaves no trace and cannot be diagnosed.
      console.warn(
        `[source-probe] ${JSON.stringify({
          op: 'draft.probe_failed',
          template: config.template ?? null,
          resource: resource.key,
          code: e instanceof ConnectorError ? e.code : 'SYNC_FAILED',
          detail: e instanceof ConnectorError ? e.message.slice(0, 160) : null,
        })}`,
      )
      // Same rule as the sync: a skippable resource refused for missing read rights is sampled
      // as empty, so the source still connects and its other resources sync.
      if (
        (resource.onDenied === 'skip' || resource.availability?.onDenied === 'skip') &&
        e instanceof ConnectorError &&
        e.code === 'AUTH_SCOPE_MISSING'
      ) {
        samples[resource.key] = []
        continue
      }
      // Same rule as the sync: a secondary skippable resource refused as a request is sampled as
      // empty and reported unavailable after the first sync; the first resource must pass.
      if (
        resource !== config.resources[0] &&
        (resource.onDenied === 'skip' || resource.availability?.onDenied === 'skip') &&
        e instanceof ConnectorError &&
        e.code === 'VALIDATION_FAILED'
      ) {
        samples[resource.key] = []
        continue
      }
      throw new DraftError({
        [`resources.${resource.key}`]: e instanceof ConnectorError ? e.code : 'SYNC_FAILED',
      })
    }
  }
  const validation = validateMapping(config, fieldMaps.value, statusMaps.value, samples)
  return {
    ...validation,
    capabilities: restCapabilities(config, fieldMaps.value),
    config,
    fieldMaps: fieldMaps.value,
    statusMaps: statusMaps.value,
  }
}

export function secretsForVault(secrets: RestSecrets): Record<string, string> {
  return secretsRecord(secrets)
}
