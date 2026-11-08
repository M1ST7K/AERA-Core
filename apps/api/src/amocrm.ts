import { randomUUID } from 'node:crypto'
import {
  amoClientFor,
  createAmoConnector,
  defaultAmoStatusMap,
  fetchAmoAccount,
  fetchAmoPipelines,
  fetchTransport,
  parseAmoAddress,
  type AmoConfig,
  type AmoPipeline,
  type AmoTransport,
  type AmoZone,
} from '@aera/connector-amocrm'
import { isConnectorError, type OAuthClientConfig } from '@aera/connector-sdk'
import type { ActivatedSourceDto, AmoTestResultDto } from '@aera/contracts'
import { EntitlementError, MAPPABLE_STATES, type OutcomeState } from '@aera/domain'
import { enqueueSyncJob, type WorkspaceRepository } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { HttpError, jsonObject, type Env } from './http'
import { connectionDto } from './present'
import { RateLimiter } from './rate-limit'
import type { SourceRouteDeps } from './sources'

export type AmoRouteDeps = Omit<SourceRouteDeps, 'restEgress'> & {
  amoTransport?: AmoTransport
  /** AERA's amoCRM OAuth integration, for refreshing OAuth-connected accounts. */
  amoOAuth?: OAuthClientConfig
}

const MAX_TOKEN_LENGTH = 4_096

function readDraft(body: Record<string, unknown>) {
  const address = parseAmoAddress(body['address'])
  const token = typeof body['accessToken'] === 'string' ? body['accessToken'].trim() : ''
  const errors: Record<string, string> = {}
  if (!address.ok) errors['address'] = 'INVALID'
  if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) errors['accessToken'] = 'REQUIRED'
  if (!address.ok || Object.keys(errors).length > 0)
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', errors)
  return { subdomain: address.subdomain, zone: address.zone, token }
}

function sourceError(error: unknown): never {
  if (isConnectorError(error))
    throw new HttpError(502, `SOURCE_${error.code}`, `errors.source.${error.code}`)
  throw error
}

export function registerAmoRoutes(app: Hono<Env>, deps: AmoRouteDeps) {
  const { now, access } = deps
  const transport = deps.amoTransport ?? fetchTransport
  const limiter = new RateLimiter(now, 30, 60_000)
  const probe = (body: Record<string, unknown>) => probeAmo(body, transport, now)

  async function guarded(c: Context<Env>) {
    const ctx = await access(c, 'integrations.manage')
    if (!limiter.allow(c.get('userId')))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    return { ...ctx, body: await jsonObject(c) }
  }

  app.post('/workspaces/:workspaceId/sources/amocrm/test', async (c) => {
    const { body } = await guarded(c)
    try {
      const { draft, account, pipelines } = await probe(body)
      const suggested = defaultAmoStatusMap(pipelines)
      return c.json<AmoTestResultDto>({
        ok: true,
        account: {
          descriptor: `${draft.subdomain}.${draft.zone}`,
          name: account.name,
          currency: account.currency,
        },
        pipelines: pipelines.map((p) => ({
          id: p.id,
          name: p.name,
          statuses: p.statuses.map((s) => ({
            key: `${p.id}:${s.id}`,
            name: s.name,
            state: suggested[`${p.id}:${s.id}`] ?? 'qualified',
          })),
        })),
      })
    } catch (error) {
      if (isConnectorError(error)) return c.json<AmoTestResultDto>({ ok: false, code: error.code })
      throw error
    }
  })

  app.post('/workspaces/:workspaceId/sources/amocrm', async (c) => {
    const { body, repo } = await guarded(c)
    return c.json<ActivatedSourceDto>(
      await activateAmoSource(repo, deps, body, c.get('userId')),
      201,
    )
  })
}

export async function activateAmoSource(
  repo: WorkspaceRepository,
  deps: AmoRouteDeps,
  body: Record<string, unknown>,
  actorId: string,
): Promise<ActivatedSourceDto> {
  const { now } = deps
  const transport = deps.amoTransport ?? fetchTransport
  const probe = (b: Record<string, unknown>) => probeAmo(b, transport, now)
  const { draft, account, pipelines } = await probe(body).catch(sourceError)
  return createAmoSource(repo, deps, {
    account: { subdomain: draft.subdomain, zone: draft.zone },
    details: account,
    pipelines,
    credentials: { accessToken: draft.token },
    body,
    actorId,
  })
}

export async function createAmoSource(
  repo: WorkspaceRepository,
  deps: AmoRouteDeps,
  input: {
    account: { subdomain: string; zone: AmoZone }
    details: { name: string | null; currency: string }
    pipelines: AmoPipeline[]
    credentials: Record<string, string>
    body: Record<string, unknown>
    actorId: string
  },
): Promise<ActivatedSourceDto> {
  const { now } = deps
  const transport = deps.amoTransport ?? fetchTransport
  const { account: draft, details: account, pipelines, body, actorId } = input
  const statusMap = defaultAmoStatusMap(pipelines)
  const overrides = body['statusMap']
  if (overrides !== undefined) {
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides))
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { statusMap: 'INVALID' })
    const allowed = MAPPABLE_STATES.opportunity ?? []
    for (const [key, state] of Object.entries(overrides as Record<string, unknown>)) {
      if (!(key in statusMap) || !allowed.includes(state as OutcomeState))
        throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', {
          [`statusMap.${key}`]: 'INVALID',
        })
      statusMap[key] = state as OutcomeState
    }
  }
  const requested = typeof body['displayName'] === 'string' ? body['displayName'].trim() : ''
  const displayName = (requested || account.name || 'amoCRM').slice(0, 80)
  const config: AmoConfig = {
    subdomain: draft.subdomain,
    zone: draft.zone,
    currency: account.currency,
  }
  const pipelineCatalog = pipelines.map((pipeline, pipelineOrder) => ({
    id: pipeline.id,
    name: pipeline.name.slice(0, 120),
    order: pipelineOrder,
    stages: pipeline.statuses.map((stage, stageOrder) => ({
      id: stage.id,
      name: stage.name.slice(0, 120),
      order: stageOrder,
      state: statusMap[`${pipeline.id}:${stage.id}`] ?? 'qualified',
    })),
  }))
  // Native amoCRM rows created before source_identity existed are still active.
  // Their accountDescriptor/config is a canonical portal from the authenticated
  // amoCRM probe, so reject the same portal before a new secret or slot is created.
  const portal = `${draft.subdomain}.${draft.zone}`.toLowerCase()
  if (
    (await repo.listConnections()).some(
      (candidate) =>
        candidate.providerKey === 'amocrm' &&
        candidate.health.status !== 'disconnected' &&
        (candidate.accountDescriptor.toLowerCase() === portal ||
          (candidate.config?.['subdomain'] === draft.subdomain &&
            candidate.config?.['zone'] === draft.zone)),
    )
  )
    throw new HttpError(409, 'SOURCE_ALREADY_CONNECTED', 'errors.conflict')
  let connection
  try {
    connection = await deps.runtime.addConnection(repo, {
      connector: createAmoConnector({
        config,
        transport,
        ...(deps.amoOAuth ? { oauth: deps.amoOAuth } : {}),
      }),
      displayName,
      accountDescriptor: `${draft.subdomain}.${draft.zone}`,
      // Manual token and OAuth both authenticate this canonical portal first.
      sourceIdentity: `portal:${draft.subdomain}.${draft.zone}`,
      category: 'crm',
      credentials: input.credentials,
      actorId,
      // Non-secret provider metadata is persisted with the connection. IDs, not names, identify
      // pipelines/stages; the catalog is used only for labels/order in the funnel projection.
      config: { ...config, pipelineCatalog },
      mapping: {
        statusMaps: { opportunity: statusMap },
        requiredFields: [
          { providerEntityType: 'lead', canonicalType: 'opportunity', fields: ['status'] },
        ],
      },
    })
  } catch (error) {
    if (error instanceof EntitlementError)
      throw new HttpError(409, 'ENTITLEMENT_EXCEEDED', 'errors.entitlementExceeded')
    if (error instanceof Error && error.message === 'Connection already exists')
      throw new HttpError(409, 'SOURCE_ALREADY_CONNECTED', 'errors.conflict')
    throw error
  }
  const { job } = await enqueueSyncJob(repo, {
    id: `initial_${randomUUID()}`,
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

async function probeAmo(body: Record<string, unknown>, transport: AmoTransport, now: () => Date) {
  const draft = readDraft(body)
  const client = amoClientFor({ credentials: { accessToken: draft.token }, now }, draft, transport)
  const account = await fetchAmoAccount(client)
  const pipelines = await fetchAmoPipelines(client)
  return { draft, account, pipelines }
}
