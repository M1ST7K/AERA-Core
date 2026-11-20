import { randomUUID } from 'node:crypto'
import {
  createTBankTacqConnector,
  parseTBankTacqConfig,
  type TBankTacqConfig,
  type TBankTransport,
} from '@aera/connector-tbank-tacq'
import { isConnectorError } from '@aera/connector-sdk'
import type { ActivatedSourceDto } from '@aera/contracts'
import { EntitlementError } from '@aera/domain'
import { enqueueSyncJob, type WorkspaceRepository } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { HttpError, jsonObject, type Env } from './http'
import { connectionDto } from './present'
import { RateLimiter } from './rate-limit'
import type { SourceRouteDeps } from './sources'

type Dependencies = Pick<
  SourceRouteDeps,
  'runtime' | 'now' | 'access' | 'onSyncEnqueued'
> & { tacqTransport?: TBankTransport }

function inputOf(body: Record<string, unknown>): {
  config: TBankTacqConfig
  token: string
  displayName: string
} {
  let config: TBankTacqConfig
  try {
    config = parseTBankTacqConfig(body)
  } catch {
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation')
  }
  const token = body['token']
  if (
    typeof token !== 'string' || token.length < 16 || token.length > 4_096 ||
    token.trim() !== token || /[\u0000-\u001f\u007f]/.test(token)
  ) throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation')
  const preferred = typeof body['displayName'] === 'string' ? body['displayName'].trim() : ''
  if (preferred.length > 80 || /[\u0000-\u001f\u007f]/.test(preferred))
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation')
  return {
    config,
    token,
    displayName: preferred || 'Т-Банк — торговый эквайринг',
  }
}

function providerError(error: unknown): never {
  if (isConnectorError(error)) {
    const status = error.code === 'AUTH_INVALID' ? 401
      : error.code === 'AUTH_SCOPE_MISSING' ? 403
        : error.code === 'RATE_LIMITED' ? 429
          : 502
    throw new HttpError(status, error.code, `errors.source.${error.code}`)
  }
  throw error
}

async function attestedSource(
  repo: WorkspaceRepository,
  deps: Dependencies,
  body: Record<string, unknown>,
  actorId: string,
): Promise<ActivatedSourceDto> {
  const { config, token, displayName } = inputOf(body)
  const sourceIdentity = `terminal:${config.terminalKey}`
  // The authenticated bank terminal is the source identity, not a user-defined nickname.
  // Race safety is provided by runtime's unique (workspace_id, source_identity) index.
  if ((await repo.listConnections()).some((c) =>
    c.providerKey === 'tbank-tacq' &&
    c.health.status !== 'disconnected' &&
    c.sourceIdentity === `tbank-tacq:${sourceIdentity}`
  )) throw new HttpError(409, 'SOURCE_ALREADY_CONNECTED', 'errors.conflict')

  const connector = createTBankTacqConnector(config, {
    ...(deps.tacqTransport ? { transport: deps.tacqTransport } : {}),
  })
  const proof = await connector.testConnection({
    workspaceId: repo.workspaceId,
    connectionId: 'tbank-tacq-probe',
    credentials: { token },
    scopedRequestGate: (scopeHash, intervalMs, send) =>
      repo.withScopedProviderRequestGate(scopeHash, intervalMs, send),
    config,
    historyFrom: deps.now().toISOString(),
    now: deps.now,
    logger: { info() {}, warn() {}, error() {} },
  })
  if (!proof.ok) {
    const status = proof.code === 'AUTH_INVALID' ? 401
      : proof.code === 'AUTH_SCOPE_MISSING' ? 403
        : proof.code === 'RATE_LIMITED' ? 429
          : 502
    throw new HttpError(status, proof.code, `errors.source.${proof.code}`)
  }

  let connection
  try {
    connection = await deps.runtime.addConnection(repo, {
      connector,
      displayName,
      accountDescriptor: config.terminalKey,
      sourceIdentity,
      category: 'payments',
      actorId,
      credentials: { token },
      scopedRequestGate: (scopeHash, intervalMs, send) =>
        repo.withScopedProviderRequestGate(scopeHash, intervalMs, send),
      config,
      // The provider-reported terminal is not proof of currency or transaction status.
      auditDetails: { terminalVerified: true, readOnly: true, currencyConfigured: true },
    })
  } catch (error) {
    if (error instanceof EntitlementError)
      throw new HttpError(409, 'ENTITLEMENT_EXCEEDED', 'errors.entitlementExceeded')
    if (error instanceof Error && error.message === 'Connection already exists')
      throw new HttpError(409, 'SOURCE_ALREADY_CONNECTED', 'errors.conflict')
    return providerError(error)
  }

  const { job } = await enqueueSyncJob(repo, {
    id: `initial_${randomUUID()}`,
    connectionId: connection.id,
    kind: 'initial',
    at: deps.now().toISOString(),
  })
  deps.onSyncEnqueued?.(repo.workspaceId)
  return {
    connection: connectionDto(connection, [], deps.now(), job),
    jobId: job.id,
    jobState: job.state,
  }
}

export function registerTBankTacqRoutes(app: Hono<Env>, deps: Dependencies) {
  // Do not expose acquisition of customer bank scopes before authenticated
  // owner first-read, migration QA and revenue reconciliation acceptance.
  // A source created under this flag remains recoverable through the vault,
  // but no NEW merchant credential can be accepted while the flag is false.
  if (process.env.AERA_TBANK_TACQ_READ_ENABLED !== 'true') return
  const limiter = new RateLimiter(deps.now, 8, 60_000)
  const guarded = async (c: Context<Env>) => {
    const { repo } = await deps.access(c, 'integrations.manage')
    if (!limiter.allow(c.get('userId')))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    return { repo, body: await jsonObject(c) }
  }

  app.post('/workspaces/:workspaceId/sources/tbank-tacq/test', async (c) => {
    const { repo, body } = await guarded(c)
    const { config, token } = inputOf(body)
    const connector = createTBankTacqConnector(config, {
    ...(deps.tacqTransport ? { transport: deps.tacqTransport } : {}),
  })
    const proof = await connector.testConnection({
      workspaceId: repo.workspaceId,
      connectionId: 'tbank-tacq-probe',
      credentials: { token },
      config,
      historyFrom: deps.now().toISOString(),
      now: deps.now,
      logger: { info() {}, warn() {}, error() {} },
    })
    return c.json(proof.ok
      ? { ok: true, terminalKey: config.terminalKey, capabilities: proof.capabilities }
      : { ok: false, code: proof.code })
  })

  app.post('/workspaces/:workspaceId/sources/tbank-tacq', async (c) => {
    const { repo, body } = await guarded(c)
    return c.json<ActivatedSourceDto>(
      await attestedSource(repo, deps, body, c.get('userId')),
      201,
    )
  })
}
