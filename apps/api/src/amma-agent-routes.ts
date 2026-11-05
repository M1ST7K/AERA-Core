import { randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import {
  createAmmaAgent,
  deleteAmmaAgent,
  fetchTransport,
  isAmmaError,
  parseAmoAddress,
  type AmmaAccount,
  type AmmaErrorCode,
  type AmoTransport,
} from '@aera/connector-amocrm'
import type { WorkspaceApiKeyScope } from '@aera/db'
import type { TenantStore } from '@aera/ingestion'
import type { Hono } from 'hono'
import { workspaceManager } from './api-key-routes'
import type { WorkspaceApiKeyService } from './api-keys'
import { HttpError, jsonObject, type Env } from './http'
import { RateLimiter } from './rate-limit'

/**
 * AI Revenue R14 (Core #350): connect AERA's MCP server to amoCRM as an Amma agent.
 *
 * The owner pastes the access token of their amoCRM integration that has the «Амма» scope. AERA
 * creates a dedicated read-only workspace key, registers the agent with that key as its MCP
 * `Authorization` header, and forgets the amoCRM token. Any provider refusal (no scope, Amma not on
 * the tariff, bad token) revokes the new key: nothing half-connected is left behind.
 */

/** Read-only and quota-free: Amma answers amoCRM users, and Ask AERA would spend paid requests. */
export const AMMA_AGENT_SCOPES: readonly WorkspaceApiKeyScope[] = [
  'metrics.read',
  'funnel.read',
  'signals.read',
]

const MAX_TOKEN = 4_096
const KEY_ID = /^[0-9a-f-]{36}$/i
const AGENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const AGENT_TEXT = {
  name: 'AERA',
  description:
    'Выручка, воронка и сигналы компании из AERA: оплаченная выручка, конверсия, каналы и риски потери денег.',
  systemPrompt: [
    'Ты отвечаешь на вопросы о выручке, воронке и сигналах компании по данным AERA.',
    'Бери цифры только из инструментов get_metrics, get_funnel и get_signals. Ничего не досчитывай и не придумывай.',
    'Если значения нет, так и скажи: «нет данных». Никогда не заменяй неизвестное нулём.',
    'Ожидаемую выручку не смешивай с оплаченной.',
    'Ты только читаешь данные и ничего не меняешь ни в AERA, ни в amoCRM.',
  ].join('\n'),
}

const STATUS: Record<AmmaErrorCode, 409 | 422 | 502> = {
  AMMA_INVALID_INPUT: 422,
  AMMA_AUTH_FAILED: 422,
  AMMA_REJECTED: 422,
  AMMA_NOT_FOUND: 422,
  AMMA_UNAVAILABLE: 409,
  AMMA_SCOPE_MISSING: 409,
  AMMA_PROVIDER_UNAVAILABLE: 502,
  AMMA_SCHEMA_CHANGED: 502,
}

export type AmmaAgentRouteDeps = {
  auth: AuthService
  store: TenantStore
  keys: WorkspaceApiKeyService
  /** Public MCP endpoint, e.g. https://api.aera-platform.ru/v1/mcp. */
  mcpUrl: string
  transport?: AmoTransport
  now?: () => Date
}

function readAccount(body: Record<string, unknown>): AmmaAccount {
  const address = parseAmoAddress(body['address'])
  const token = typeof body['accessToken'] === 'string' ? body['accessToken'].trim() : ''
  const fields: Record<string, string> = {}
  if (!address.ok) fields['address'] = 'INVALID'
  if (!token || token.length > MAX_TOKEN || /\s/.test(token)) fields['accessToken'] = 'REQUIRED'
  if (!address.ok || Object.keys(fields).length > 0)
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', fields)
  return { subdomain: address.subdomain, zone: address.zone, accessToken: token }
}

function providerError(error: unknown): never {
  if (!isAmmaError(error)) throw error
  const fields = Object.fromEntries(error.validation.map((item) => [item.path, item.code]))
  throw new HttpError(STATUS[error.code], error.code, `errors.amma.${error.code}`, fields)
}

export function registerAmmaAgentRoutes(app: Hono<Env>, deps: AmmaAgentRouteDeps): void {
  const now = deps.now ?? (() => new Date())
  const transport = deps.transport ?? fetchTransport
  const manage = workspaceManager(deps)
  const limiter = new RateLimiter(now, 10, 60 * 60_000)
  const base = '/workspaces/:workspaceId/integrations/amocrm/amma-agent'

  const guarded = async (c: Parameters<typeof manage>[0]) => {
    const ctx = await manage(c)
    if (!limiter.allow(ctx.actorId)) throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    return { ...ctx, body: await jsonObject(c) }
  }

  app.post(base, async (c) => {
    const { workspaceId, actorId, repo, body } = await guarded(c)
    const account = readAccount(body)
    const descriptor = `${account.subdomain}.${account.zone}`
    const key = await deps.keys.create({
      workspaceId,
      name: `amoCRM Amma · ${descriptor}`.slice(0, 80),
      scopes: [...AMMA_AGENT_SCOPES],
      createdBy: actorId,
    })
    const audit = (
      action: 'crm_agent.created' | 'crm_agent.failed',
      details: Record<string, string>,
    ) =>
      repo.appendAudit({
        id: `audit_${randomUUID()}`,
        actorId,
        action,
        targetType: 'api_key',
        targetId: key.id,
        at: now().toISOString(),
        details: { platform: 'amma', account: descriptor, prefix: key.prefix, ...details },
      })
    try {
      const agent = await createAmmaAgent(transport, account, {
        ...AGENT_TEXT,
        mcp: {
          url: deps.mcpUrl,
          transport: 'streamable-http',
          headers: { Authorization: `Bearer ${key.secret}` },
        },
      })
      await audit('crm_agent.created', { agentId: agent.id, scopes: key.scopes.join(',') })
      return c.json(
        {
          agent: {
            id: agent.id,
            name: agent.name,
            isActive: agent.isActive,
            mcp: { url: agent.mcp.url, transport: agent.mcp.transport },
          },
          apiKey: { id: key.id, name: key.name, prefix: key.prefix, scopes: key.scopes },
        },
        201,
      )
    } catch (error) {
      // Fail closed: a key whose agent was never created must not stay valid.
      await deps.keys.revoke(workspaceId, key.id)
      await audit('crm_agent.failed', { code: isAmmaError(error) ? error.code : 'UNEXPECTED' })
      return providerError(error)
    }
  })

  app.delete(`${base}/:agentId`, async (c) => {
    const { workspaceId, actorId, repo, body } = await guarded(c)
    const agentId = c.req.param('agentId')
    const keyId = typeof body['keyId'] === 'string' ? body['keyId'] : ''
    if (!AGENT_ID.test(agentId) || !KEY_ID.test(keyId))
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { keyId: 'INVALID' })
    const account = readAccount(body)
    // The key goes first: even if amoCRM is unreachable, the agent can no longer read anything.
    const revoked = await deps.keys.revoke(workspaceId, keyId)
    let removed = true
    try {
      await deleteAmmaAgent(transport, account, agentId)
    } catch (error) {
      if (!isAmmaError(error)) throw error
      removed = false
    }
    await repo.appendAudit({
      id: `audit_${randomUUID()}`,
      actorId,
      action: 'crm_agent.deleted',
      targetType: 'api_key',
      targetId: keyId,
      at: now().toISOString(),
      details: {
        platform: 'amma',
        agentId,
        keyRevoked: String(revoked),
        agentRemoved: String(removed),
      },
    })
    return c.json({ keyRevoked: revoked, agentRemoved: removed })
  })
}
