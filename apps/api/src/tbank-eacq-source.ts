import {
  createTBankEacqConnector,
  parseMerchantConfig,
  type TBankEacqTransport,
} from '@aera/integration-runtime'
import { EntitlementError } from '@aera/domain'
import { isConnectorError } from '@aera/connector-sdk'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { HttpError, jsonObject, type Env } from './http'
import { connectionDto } from './present'
import { RateLimiter } from './rate-limit'
import type { SourceRouteDeps } from './sources'

type Dependencies = Pick<SourceRouteDeps, 'runtime' | 'now' | 'access'> & {
  eacqTransport?: TBankEacqTransport
}
const PAYMENT_ID = /^\d{1,20}$/
const SECRET = /^[^\u0000-\u001f\u007f]{12,4096}$/

const input = (body: Record<string, unknown>) => {
  let config: ReturnType<typeof parseMerchantConfig>
  try { config = parseMerchantConfig(body) } catch {
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation')
  }
  const merchantPassword = body['merchantPassword']
  const proofPaymentId = body['proofPaymentId']
  if (typeof merchantPassword !== 'string' ||
    !SECRET.test(merchantPassword) ||
    typeof proofPaymentId !== 'string' || !PAYMENT_ID.test(proofPaymentId))
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation')
  // The payment terminal AERA uses to charge for its OWN subscriptions cannot
  // be configured as a merchant source of any AERA customer.
  if (process.env.TBANK_TERMINAL_KEY &&
    config.terminalKey === process.env.TBANK_TERMINAL_KEY)
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation')
  return { config, credentials: { merchantPassword, proofPaymentId } }
}

function providerFailure(code: string): never {
  const status = code === 'AUTH_INVALID' || code === 'AUTH_SCOPE_MISSING' ? 403
    : code === 'RATE_LIMITED' ? 429 : 502
  throw new HttpError(status, code, `errors.source.${code}`)
}

/**
 * These routes are disabled in all environments by default. The internet
 * acquiring merchant password can authorize bank-side write operations even
 * though THIS connector calls only GetState. AERA must obtain explicit owner
 * consent and complete a credential-risk review before enabling.
 */
export function registerTBankEacqRoutes(app: Hono<Env>, deps: Dependencies) {
  if (process.env.AERA_TBANK_EACQ_MERCHANT_READ_ENABLED !== 'true') return
  const limiter = new RateLimiter(deps.now, 4, 60_000)
  const guard = async (c: Context<Env>) => {
    const { repo } = await deps.access(c, 'integrations.manage')
    if (!limiter.allow(c.get('userId')))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    return { repo, body: await jsonObject(c) }
  }
  const proof = async (repo: WorkspaceRepository, body: Record<string, unknown>) => {
    const values = input(body)
    const connector = createTBankEacqConnector(
      values.config,
      deps.eacqTransport ? { transport: deps.eacqTransport } : {},
    )
    const tested = await connector.testConnection({
      workspaceId: repo.workspaceId,
      connectionId: 'tbank-eacq-owner-probe',
      credentials: values.credentials,
      config: values.config,
      historyFrom: deps.now().toISOString(),
      now: deps.now,
      logger: { info() {}, warn() {}, error() {} },
    })
    if (!tested.ok) return providerFailure(tested.code)
    return { ...values, connector }
  }
  app.post('/workspaces/:workspaceId/sources/tbank-eacq/test', async (c) => {
    const { repo, body } = await guard(c)
    const { config } = await proof(repo, body)
    return c.json({ ok: true, terminalKey: config.terminalKey })
  })
  app.post('/workspaces/:workspaceId/sources/tbank-eacq', async (c) => {
    const { repo, body } = await guard(c)
    const { config, credentials, connector } = await proof(repo, body)
    const sourceIdentity = `merchant:${config.terminalKey}`
    if ((await repo.listConnections()).some((connection) =>
      connection.providerKey === connector.key &&
      connection.health.status !== 'disconnected' &&
      connection.sourceIdentity === `${connector.key}:${sourceIdentity}`
    )) throw new HttpError(409, 'SOURCE_ALREADY_CONNECTED', 'errors.conflict')
    let connection
    try {
      connection = await deps.runtime.addConnection(repo, {
        connector,
        displayName: 'Т-Банк — интернет-эквайринг',
        accountDescriptor: config.terminalKey,
        sourceIdentity,
        category: 'payments',
        actorId: c.get('userId'),
        credentials,
        config,
        auditDetails: {
          merchantPaymentIdVerified: true,
          bankApiMethods: 'GetState only',
          financialHistoryComplete: false,
        },
      })
    } catch (error) {
      if (error instanceof EntitlementError)
        throw new HttpError(409, 'ENTITLEMENT_EXCEEDED', 'errors.entitlementExceeded')
      if (error instanceof Error && error.message === 'Connection already exists')
        throw new HttpError(409, 'SOURCE_ALREADY_CONNECTED', 'errors.conflict')
      if (isConnectorError(error)) return providerFailure(error.code)
      throw error
    }
    return c.json({
      connection: connectionDto(connection, [], deps.now()),
      webhook: {
        path: `/v1/webhooks/${repo.workspaceId}/${connection.id}`,
        requiresMerchantNotificationUrlApproval: true,
      },
      history: { availability: 'not_supported', completeness: 'unknown' },
      state: 'awaiting_first_verified_notification',
    }, 201)
  })
}
