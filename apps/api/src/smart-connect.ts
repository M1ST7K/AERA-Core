import { randomUUID } from 'node:crypto'
import {
  planConnection,
  presetById,
  providerManifest,
  type ConnectPlan,
  type Preset,
  type ProviderManifest,
} from '@aera/connector-presets'
import type {
  ConnectAttemptDto,
  ConnectionHealthDto,
  SmartConnectAttemptCreatedDto,
  SmartConnectPlanDto,
} from '@aera/contracts'
import {
  CONNECT_ATTEMPT_TTL_MS,
  connectionLifecycle,
  effectiveAttemptState,
  initialAttemptState,
  type ConnectAttempt,
  type Connection,
  type SyncJob,
} from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { HttpError, jsonObject, type Env } from './http'
import { verifiedConnectLink } from './connect-verification'
import type { SourceRouteDeps } from './sources'

/**
 * Smart Connect API (Core #361, ТЗ §12): a plan for the simplest official way to connect, a
 * server-side attempt the customer can leave and come back to, and the connection's lifecycle,
 * pause and resume. The OAuth start/complete routes stay the only place tokens are exchanged.
 */

export type SmartConnectDeps = Pick<SourceRouteDeps, 'access' | 'now'> & {
  /** A server-side OAuth client (or store-approval flow) is configured for this preset. */
  delegatedConfigured: (preset: Preset) => boolean
}

const ID = /^[A-Za-z0-9_.:-]{1,100}$/

function idField(body: Record<string, unknown>, key: string, optional = false): string | undefined {
  const value = body[key]
  if (value === undefined || value === null) {
    if (optional) return undefined
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { [key]: 'REQUIRED' })
  }
  if (typeof value !== 'string' || !ID.test(value))
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { [key]: 'INVALID' })
  return value
}

function planFor(deps: SmartConnectDeps, providerId: string) {
  const preset = presetById(providerId)
  if (!preset) throw new HttpError(404, 'PROVIDER_NOT_FOUND', 'errors.notFound')
  const manifest = providerManifest(preset)
  const plan = planConnection(manifest, { delegatedConfigured: deps.delegatedConfigured(preset) })
  return { preset, manifest, plan }
}

function planDto(manifest: ProviderManifest, plan: ConnectPlan): SmartConnectPlanDto {
  return {
    providerId: manifest.providerId,
    name: manifest.displayName,
    action: plan.action,
    method: plan.method,
    alternatives: plan.alternatives,
    ...(plan.delegatedUnavailable ? { delegatedUnavailable: plan.delegatedUnavailable } : {}),
    manifestVersion: manifest.manifestVersion,
    // What the customer sees before leaving for the provider (ТЗ §04.2).
    consent: {
      reads: manifest.reads,
      writeAccess: plan.writeAccess,
      dataClass: manifest.dataClass,
      docsUrl: manifest.docsUrl,
      ...(manifest.notes ? { notes: manifest.notes } : {}),
    },
  }
}

function attemptDto(attempt: ConnectAttempt, now: Date): ConnectAttemptDto {
  const state = effectiveAttemptState(attempt, now)
  return {
    id: attempt.id,
    providerId: attempt.providerId,
    method: attempt.method,
    state,
    failureCode: attempt.failureCode,
    connectionId: attempt.connectionId,
    targetConnectionId: attempt.targetConnectionId,
    createdAt: attempt.createdAt,
    expiresAt: attempt.expiresAt,
  }
}

function lastJob(jobs: readonly SyncJob[]): SyncJob | undefined {
  return [...jobs].sort(
    (a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id),
  )[0]
}

async function healthOf(
  repo: WorkspaceRepository,
  connection: Connection,
): Promise<ConnectionHealthDto> {
  const [pause, jobs] = await Promise.all([
    repo.getConnectionPause(connection.id),
    repo.listSyncJobs(connection.id),
  ])
  const last = lastJob(jobs)
  const succeeded = jobs
    .filter((j) => (j.state === 'succeeded' || j.state === 'partial') && j.finishedAt)
    .map((j) => j.finishedAt!)
    .sort()
    .at(-1)
  const lastSuccessAt =
    [succeeded, connection.health.lastIncrementalSyncAt, connection.health.lastWebhookAt]
      .filter((v): v is string => typeof v === 'string')
      .sort()
      .at(-1) ?? null
  return {
    connectionId: connection.id,
    lifecycle: connectionLifecycle({ connection, paused: pause !== undefined, jobs }),
    status: connection.health.status,
    paused: pause !== undefined,
    pausedAt: pause?.pausedAt ?? null,
    lastSuccessAt,
    lastAttemptAt: last?.startedAt ?? null,
    lastJob: last
      ? {
          state: last.state,
          errorCode: last.errorCode,
          startedAt: last.startedAt,
          finishedAt: last.finishedAt,
        }
      : null,
    tokenExpiresAt: connection.health.tokenExpiresAt ?? null,
    safeErrorCode: connection.health.lastErrorCode ?? null,
  }
}

async function liveConnection(repo: WorkspaceRepository, id: string): Promise<Connection> {
  const connection = ID.test(id) ? await repo.getConnection(id) : undefined
  if (!connection || connection.health.status === 'disconnected')
    throw new HttpError(404, 'CONNECTION_NOT_FOUND', 'errors.notFound')
  return connection
}

async function attemptIn(repo: WorkspaceRepository, id: string): Promise<ConnectAttempt> {
  const attempt = ID.test(id) ? await repo.getConnectAttempt(id) : undefined
  if (!attempt) throw new HttpError(404, 'CONNECT_ATTEMPT_NOT_FOUND', 'errors.notFound')
  return attempt
}

/** The connection was made from this provider's catalog entry. */
function connectionMatchesProvider(connection: Connection, providerId: string): boolean {
  return connection.config?.['template'] === providerId || connection.providerKey === providerId
}

export function registerSmartConnectRoutes(app: Hono<Env>, deps: SmartConnectDeps) {
  const base = '/workspaces/:workspaceId/smart-connect'

  app.post(`${base}/plan`, async (c) => {
    await deps.access(c, 'integrations.manage')
    const body = await jsonObject(c)
    const { manifest, plan } = planFor(deps, idField(body, 'providerId')!)
    return c.json<SmartConnectPlanDto>(planDto(manifest, plan))
  })

  app.post(`${base}/attempts`, async (c: Context<Env>) => {
    const { repo } = await deps.access(c, 'integrations.manage')
    const body = await jsonObject(c)
    const providerId = idField(body, 'providerId')!
    const idempotencyKey = idField(body, 'idempotencyKey')!
    const targetConnectionId = idField(body, 'targetConnectionId', true)
    const { manifest, plan } = planFor(deps, providerId)
    if (targetConnectionId !== undefined) {
      const target = await liveConnection(repo, targetConnectionId)
      if (!connectionMatchesProvider(target, providerId))
        throw new HttpError(409, 'SOURCE_ACCOUNT_MISMATCH', 'errors.sourceAccountMismatch')
    }
    const now = deps.now()
    const at = now.toISOString()
    const { attempt, created } = await repo.createConnectAttempt({
      id: `cat_${randomUUID()}`,
      workspaceId: repo.workspaceId,
      actorId: c.get('userId'),
      providerId,
      method: plan.method,
      targetConnectionId: targetConnectionId ?? null,
      idempotencyKey,
      state: initialAttemptState(plan.action),
      failureCode: plan.action === 'request' ? 'UNSUPPORTED_PROVIDER' : null,
      connectionId: null,
      manifestVersion: manifest.manifestVersion,
      createdAt: at,
      updatedAt: at,
      expiresAt: new Date(now.getTime() + CONNECT_ATTEMPT_TTL_MS).toISOString(),
    })
    // The same key for another provider or target is a client bug, not a retry.
    if (
      !created &&
      (attempt.providerId !== providerId ||
        attempt.targetConnectionId !== (targetConnectionId ?? null))
    )
      throw new HttpError(409, 'IDEMPOTENCY_CONFLICT', 'errors.conflict')
    return c.json<SmartConnectAttemptCreatedDto>(
      { attempt: attemptDto(attempt, now), plan: planDto(manifest, plan), created },
      created ? 201 : 200,
    )
  })

  // Only the authenticated actor's own recent attempts; no tokens or provider payloads.
  // The Website can show expired Airtable consent as unfinished, never as connected.
  app.get(`${base}/attempts`, async (c) => {
    const { repo } = await deps.access(c, 'integrations.read')
    const attempts = await repo.listConnectAttempts(c.get('userId'))
    return c.json({ attempts: attempts.map((attempt) => attemptDto(attempt, deps.now())) })
  })

  app.get(`${base}/attempts/:attemptId`, async (c) => {
    const { repo } = await deps.access(c, 'integrations.read')
    const attempt = await attemptIn(repo, c.req.param('attemptId'))
    const connection = attempt.connectionId
      ? await repo.getConnection(attempt.connectionId)
      : undefined
    return c.json({
      attempt: attemptDto(attempt, deps.now()),
      health: connection ? await healthOf(repo, connection) : null,
    })
  })

  app.post(`${base}/attempts/:attemptId/cancel`, async (c) => {
    const { repo } = await deps.access(c, 'integrations.manage')
    const attempt = await attemptIn(repo, c.req.param('attemptId'))
    const at = deps.now()
    if (effectiveAttemptState(attempt, at) === 'EXPIRED' && attempt.state !== 'EXPIRED')
      await repo.transitionConnectAttempt(attempt.id, { state: 'EXPIRED', at: at.toISOString() })
    const cancelled = await repo.transitionConnectAttempt(attempt.id, {
      state: 'CANCELLED',
      at: at.toISOString(),
    })
    // Cancelling a reconnect never touches the connection it targeted (ТЗ DoD-009).
    if (!cancelled) throw new HttpError(409, 'CONNECT_ATTEMPT_FINISHED', 'errors.conflict')
    return c.json({ attempt: attemptDto(cancelled, at) })
  })

  // Key, webhook and integrator flows create the source through the existing source routes; the
  // site then links that source to its attempt so the attempt reports the real outcome.
  app.post(`${base}/attempts/:attemptId/link`, async (c) => {
    const { repo } = await deps.access(c, 'integrations.manage')
    const attempt = await attemptIn(repo, c.req.param('attemptId'))
    const body = await jsonObject(c)
    const connection = await liveConnection(repo, idField(body, 'connectionId')!)
    const now = deps.now()
    if (
      attempt.actorId !== c.get('userId') ||
      attempt.method === 'oauth' ||
      !connectionMatchesProvider(connection, attempt.providerId) ||
      (attempt.targetConnectionId !== null && attempt.targetConnectionId !== connection.id) ||
      effectiveAttemptState(attempt, now) === 'EXPIRED'
    )
      throw new HttpError(409, 'CONNECT_ATTEMPT_INVALID', 'errors.connectAttemptInvalid')
    // A provisioning endpoint is not a provider-authenticated connection.
    // Integrators (including Tilda) only provision an AERA webhook; they cannot
    // attest that the upstream provider has actually been configured.
    // A direct webhook attempt may complete only after a verified secret-bearing delivery.
    if (!verifiedConnectLink({
      method: attempt.method,
      attemptCreatedAt: attempt.createdAt,
      ...(connection.health.lastWebhookAt
        ? { lastWebhookAt: connection.health.lastWebhookAt }
        : {}),
    }))
      throw new HttpError(409, 'CONNECT_ATTEMPT_UNVERIFIED', 'errors.connectAttemptInvalid')
    const linked = await repo.transitionConnectAttempt(attempt.id, {
      state: 'COMPLETED_AUTHORIZED',
      at: now.toISOString(),
      connectionId: connection.id,
    })
    if (!linked) throw new HttpError(409, 'CONNECT_ATTEMPT_FINISHED', 'errors.conflict')
    return c.json({ attempt: attemptDto(linked, now), health: await healthOf(repo, connection) })
  })

  app.get('/workspaces/:workspaceId/connections/:connectionId/health', async (c) => {
    const { repo } = await deps.access(c, 'integrations.read')
    const connection = await liveConnection(repo, c.req.param('connectionId'))
    return c.json<ConnectionHealthDto>(await healthOf(repo, connection))
  })

  app.post('/workspaces/:workspaceId/connections/:connectionId/pause', async (c) => {
    const { repo } = await deps.access(c, 'integrations.manage')
    const connection = await liveConnection(repo, c.req.param('connectionId'))
    const at = deps.now().toISOString()
    if (!(await repo.getConnectionPause(connection.id))) {
      await repo.setConnectionPause({
        connectionId: connection.id,
        pausedBy: c.get('userId'),
        pausedAt: at,
      })
      await repo.appendAudit({
        id: randomUUID(),
        actorId: c.get('userId'),
        action: 'connection_paused',
        targetType: 'connection',
        targetId: connection.id,
        at,
        details: {},
      })
    }
    return c.json<ConnectionHealthDto>(await healthOf(repo, connection))
  })

  app.post('/workspaces/:workspaceId/connections/:connectionId/resume', async (c) => {
    const { repo } = await deps.access(c, 'integrations.manage')
    const connection = await liveConnection(repo, c.req.param('connectionId'))
    if (await repo.clearConnectionPause(connection.id))
      await repo.appendAudit({
        id: randomUUID(),
        actorId: c.get('userId'),
        action: 'connection_resumed',
        targetType: 'connection',
        targetId: connection.id,
        at: deps.now().toISOString(),
        details: {},
      })
    return c.json<ConnectionHealthDto>(await healthOf(repo, connection))
  })
}
