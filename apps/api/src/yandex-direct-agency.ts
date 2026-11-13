import {
  parseRestConfig,
  safeGetJson,
  validateRestDraft,
  type EgressPolicy,
  type RestConfig,
  type RestTransport,
} from '@aera/connector-rest'
import type { OAuthClients } from '@aera/connector-sdk'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import type { Context, Hono } from 'hono'
import { HttpError, jsonObject, type Env } from './http'
import { RateLimiter } from './rate-limit'
import { activateRestSource, assertDraftValid, type SourceRouteDeps } from './sources'

/**
 * Agency accounts in the Direct API: one OAuth consent of the agency representative reaches
 * every advertiser of the agency. AERA lists those advertisers (AgencyClients.get) and
 * connects each selected one as its own advertising channel, scoped by the Client-Login
 * header. The agency token is copied into each new source's vault entry; nothing leaves
 * the server and the client list is never stored.
 */

export const DIRECT_BASE_URL = 'https://api.direct.yandex.com/json/v501'
const AGENCY_CLIENTS_URL = 'https://api.direct.yandex.com/json/v5/agencyclients'
const LOGIN = /^[A-Za-z0-9._-]{1,64}$/
const MAX_CLIENTS = 500
const MAX_CONNECT = 50

export type AgencyClient = {
  login: string
  name: string
  clientId: string | null
  /** An active AERA source already reads this advertiser. */
  connected: boolean
  connectionId: string | null
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function clientLoginOf(config: Pick<RestConfig, 'staticHeaders'>): string | null {
  const entry = Object.entries(config.staticHeaders ?? {}).find(
    ([name]) => name.toLowerCase() === 'client-login',
  )
  return entry && typeof entry[1] === 'string' && entry[1] ? entry[1].toLowerCase() : null
}

/** Parses AgencyClients.get. Any malformed row fails the whole list: never a partial guess. */
export function parseAgencyClients(
  body: unknown,
): Omit<AgencyClient, 'connected' | 'connectionId'>[] {
  const root = object(body)
  if (root?.['error']) {
    const code = object(root['error'])?.['error_code']
    // 3001/54: the token belongs to a direct advertiser, not to an agency representative.
    if (code === 3001 || code === 54 || code === '3001' || code === '54')
      throw new HttpError(409, 'DIRECT_NOT_AGENCY', 'errors.directNotAgency')
    throw new HttpError(502, 'PROVIDER_UNAVAILABLE', 'errors.providerUnavailable')
  }
  const raw = object(root?.['result'])?.['Clients']
  if (!Array.isArray(raw) || raw.length > MAX_CLIENTS)
    throw new HttpError(502, 'PROVIDER_UNAVAILABLE', 'errors.providerUnavailable')
  const seen = new Set<string>()
  const clients: Omit<AgencyClient, 'connected' | 'connectionId'>[] = []
  for (const item of raw) {
    const row = object(item)
    const login = typeof row?.['Login'] === 'string' ? row['Login'] : ''
    if (!LOGIN.test(login))
      throw new HttpError(502, 'PROVIDER_UNAVAILABLE', 'errors.providerUnavailable')
    const key = login.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const info =
      typeof row?.['ClientInfo'] === 'string' ? row['ClientInfo'].trim().slice(0, 120) : ''
    const id = row?.['ClientId']
    clients.push({
      login: key,
      name: info || login,
      clientId:
        typeof id === 'number' && Number.isSafeInteger(id)
          ? String(id)
          : typeof id === 'string' && /^[1-9]\d{0,19}$/.test(id)
            ? id
            : null,
    })
  }
  return clients.sort((a, b) => a.name.localeCompare(b.name, 'ru'))
}

export async function fetchAgencyClients(input: {
  token: string
  policy: EgressPolicy
  transport?: RestTransport
}): Promise<Omit<AgencyClient, 'connected' | 'connectionId'>[]> {
  let response: Awaited<ReturnType<RestTransport>>
  try {
    response = await (input.transport ?? (safeGetJson as RestTransport))({
      url: new URL(AGENCY_CLIENTS_URL),
      method: 'POST',
      body: JSON.stringify({
        method: 'get',
        params: {
          SelectionCriteria: { Archived: 'NO' },
          FieldNames: ['Login', 'ClientInfo', 'ClientId'],
          Page: { Limit: MAX_CLIENTS },
        },
      }),
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${input.token}`,
        'Accept-Language': 'ru',
      },
      timeoutMs: 15_000,
      policy: input.policy,
    })
  } catch {
    throw new HttpError(502, 'PROVIDER_UNAVAILABLE', 'errors.providerUnavailable')
  }
  if (response.status === 401 || response.status === 403)
    throw new HttpError(409, 'SOURCE_AUTH_INVALID', 'errors.sourceAuthInvalid')
  if (response.status !== 200)
    throw new HttpError(502, 'PROVIDER_UNAVAILABLE', 'errors.providerUnavailable')
  return parseAgencyClients(response.body)
}

/** Stored Direct source config, or 404: this route never touches another provider's source. */
async function agencySource(repo: WorkspaceRepository, connectionId: string) {
  const connection = await repo.getConnection(connectionId)
  if (!connection || connection.health.status === 'disconnected')
    throw new HttpError(404, 'CONNECTION_NOT_FOUND', 'errors.connectionNotFound')
  const parsed = parseRestConfig(connection.config ?? {})
  if (
    !parsed.ok ||
    parsed.value.template !== 'yandex-direct' ||
    parsed.value.baseUrl !== DIRECT_BASE_URL ||
    (parsed.value.auth.kind !== 'bearer' && parsed.value.auth.kind !== 'oauth2')
  )
    throw new HttpError(404, 'CONNECTION_NOT_FOUND', 'errors.connectionNotFound')
  // A source that already reads one advertiser is not the agency entry point.
  if (clientLoginOf(parsed.value))
    throw new HttpError(409, 'DIRECT_NOT_AGENCY', 'errors.directNotAgency')
  return { connection, config: parsed.value }
}

function tokenOf(config: RestConfig, credentials: Record<string, string>): string {
  const token = config.auth.kind === 'oauth2' ? credentials['accessToken'] : credentials['token']
  if (!token) throw new HttpError(409, 'SOURCE_AUTH_INVALID', 'errors.sourceAuthInvalid')
  return token
}

/** Active Direct sources by advertiser login (lower-case). */
async function connectedLogins(repo: WorkspaceRepository): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for (const connection of await repo.listConnections()) {
    if (connection.health.status === 'disconnected') continue
    const parsed = parseRestConfig(connection.config ?? {})
    if (!parsed.ok || parsed.value.template !== 'yandex-direct') continue
    const login = clientLoginOf(parsed.value)
    if (login) out.set(login, connection.id)
  }
  return out
}

/** The agency config re-scoped to one advertiser; spend rows carry that advertiser's login. */
export function advertiserConfig(agency: RestConfig, login: string): RestConfig {
  const headers = Object.fromEntries(
    Object.entries(agency.staticHeaders ?? {}).filter(
      ([name]) => name.toLowerCase() !== 'client-login',
    ),
  )
  return { ...agency, staticHeaders: { ...headers, 'Client-Login': login } }
}

export type DirectAgencyDeps = Pick<
  SourceRouteDeps,
  'runtime' | 'restEgress' | 'now' | 'access' | 'onSyncEnqueued' | 'restTransport' | 'oauthClients'
> & { runtime: IntegrationRuntime; oauthClients?: OAuthClients }

export function registerDirectAgencyRoutes(app: Hono<Env>, deps: DirectAgencyDeps) {
  const limiter = new RateLimiter(deps.now, 20, 60_000)
  const guard = async (c: Context<Env>) => {
    const ctx = await deps.access(c, 'integrations.manage')
    if (!limiter.allow(c.get('userId')))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    return ctx
  }

  app.get(
    '/workspaces/:workspaceId/connections/:connectionId/yandex-direct/agency-clients',
    async (c) => {
      const { repo } = await guard(c)
      const { connection, config } = await agencySource(repo, c.req.param('connectionId') ?? '')
      const credentials = await deps.runtime.vault.get(repo, {
        workspaceId: repo.workspaceId,
        connectionId: connection.id,
      })
      const clients = await fetchAgencyClients({
        token: tokenOf(config, credentials),
        policy: deps.restEgress,
        ...(deps.restTransport ? { transport: deps.restTransport } : {}),
      })
      const connected = await connectedLogins(repo)
      c.header('Cache-Control', 'no-store, private')
      return c.json({
        connectionId: connection.id,
        clients: clients.map<AgencyClient>((client) => ({
          ...client,
          connected: connected.has(client.login),
          connectionId: connected.get(client.login) ?? null,
        })),
      })
    },
  )

  app.post(
    '/workspaces/:workspaceId/connections/:connectionId/yandex-direct/agency-clients',
    async (c) => {
      const { repo } = await guard(c)
      const body = await jsonObject(c)
      const raw = body['logins']
      if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_CONNECT)
        throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { logins: 'INVALID' })
      const wanted = [...new Set(raw.map((v) => (typeof v === 'string' ? v.toLowerCase() : '')))]
      if (wanted.some((login) => !LOGIN.test(login)))
        throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { logins: 'INVALID' })
      const { connection, config } = await agencySource(repo, c.req.param('connectionId') ?? '')
      const credentials = await deps.runtime.vault.get(repo, {
        workspaceId: repo.workspaceId,
        connectionId: connection.id,
      })
      const mapping = await repo.getMapping(connection.id)
      if (!mapping) throw new HttpError(409, 'MAPPING_MISSING', 'errors.mappingMissing')
      // Only advertisers the agency token really reaches: never a caller-typed login.
      const clients = await fetchAgencyClients({
        token: tokenOf(config, credentials),
        policy: deps.restEgress,
        ...(deps.restTransport ? { transport: deps.restTransport } : {}),
      })
      const byLogin = new Map(clients.map((client) => [client.login, client]))
      const connected = await connectedLogins(repo)
      const results: {
        login: string
        state: 'connected' | 'already_connected' | 'not_found' | 'failed'
        connectionId: string | null
        code: string | null
      }[] = []
      for (const login of wanted) {
        const client = byLogin.get(login)
        if (!client) {
          results.push({ login, state: 'not_found', connectionId: null, code: null })
          continue
        }
        if (connected.has(login)) {
          results.push({
            login,
            state: 'already_connected',
            connectionId: connected.get(login)!,
            code: null,
          })
          continue
        }
        try {
          const scoped = advertiserConfig(config, login)
          const fieldMaps = Object.fromEntries(
            Object.entries(mapping.fieldMaps ?? {}).map(([resource, fields]) => [
              resource,
              { ...fields, adAccountId: { fixed: login } },
            ]),
          )
          const draft = await validateRestDraft(
            {
              connection: {
                baseUrl: scoped.baseUrl,
                auth: scoped.auth,
                staticHeaders: scoped.staticHeaders,
                ...(scoped.timezone ? { timezone: scoped.timezone } : {}),
                template: 'yandex-direct',
              },
              resources: scoped.resources,
              secrets: {},
              fieldMaps,
              statusMaps: mapping.statusMaps,
            },
            {
              policy: deps.restEgress,
              credentials,
              now: deps.now,
              ...(deps.restTransport ? { transport: deps.restTransport } : {}),
              ...(deps.oauthClients ? { oauthClients: deps.oauthClients } : {}),
            },
          )
          assertDraftValid(draft)
          const activated = await activateRestSource(repo, deps, {
            draft,
            secrets: {},
            credentials: { ...credentials },
            displayName: `Яндекс Директ · ${client.name}`.slice(0, 80),
            links: [],
            actorId: c.get('userId'),
            category: connection.category,
          })
          results.push({
            login,
            state: 'connected',
            connectionId: activated.connection.id,
            code: null,
          })
        } catch (error) {
          results.push({
            login,
            state:
              error instanceof HttpError && error.code === 'SOURCE_ALREADY_CONNECTED'
                ? 'already_connected'
                : 'failed',
            connectionId: null,
            code: error instanceof HttpError ? error.code : 'SOURCE_CONNECT_FAILED',
          })
        }
      }
      return c.json({ results }, results.some((r) => r.state === 'connected') ? 201 : 200)
    },
  )
}
