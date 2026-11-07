import { randomUUID } from 'node:crypto'
import type { McpPiiSettingsStore } from '@aera/db'
import {
  applyMcpPii,
  DEFAULT_MCP_PII_POLICY,
  mcpPiiAuditDetails,
  type AiRequestMeter,
  type McpPiiPolicy,
} from '@aera/domain'
import type { WorkspaceApiKeyScope } from '@aera/db'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import { analyzeWorkspace, crmFunnelWorkspace } from '@aera/semantic-layer'
import type { Hono } from 'hono'
import { answerWorkspaceQuestion } from './ask-aera'
import { moyskladScopeQuestion, type AskMoyskladScopeReader } from './ask-aera-moysklad-scope'
import type { WorkspaceApiKeyService } from './api-keys'
import type { McpOAuthPrincipal } from './mcp-oauth'
import { HttpError, type Env } from './http'
import { parsePeriods, PeriodError } from './period'
import { insightDtos, metricsDto } from './present'
import { RateLimiter } from './rate-limit'

const MCP_VERSION = '2026-07-28'
const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18'] as const
const TOOL_SCOPE: Readonly<Record<string, WorkspaceApiKeyScope>> = {
  get_metrics: 'metrics.read',
  get_funnel: 'funnel.read',
  get_signals: 'signals.read',
  ask_aera: 'ask.read',
}

type JsonRpcId = string | number | null

type McpRequest = {
  jsonrpc?: unknown
  id?: unknown
  method?: unknown
  params?: unknown
}

/** Who calls MCP: a pasted workspace key or a connection approved through AERA sign-in. */
type McpCaller =
  | {
      kind: 'api_key'
      id: string
      workspaceId: string
      scopes: WorkspaceApiKeyScope[]
      prefix: string
    }
  | McpOAuthPrincipal

export type McpDeps = {
  store: TenantStore
  keys: WorkspaceApiKeyService
  aiRequests?: AiRequestMeter
  /** Same owner-only archive metadata contract as first-party Website ASK. */
  moyskladScopeReader?: AskMoyskladScopeReader
  isFrozen?: (workspaceId: string) => Promise<boolean>
  /** Ask AERA consumes quota, so it follows the product write-access authority. */
  requireWriteAccess?: (workspaceId: string) => Promise<void>
  now?: () => Date
  pii?: McpPiiSettingsStore
  /** OAuth sign-in through AERA; when absent only workspace keys authenticate. */
  oauth?: {
    authenticate(token: string): Promise<McpOAuthPrincipal | null>
    resourceMetadataUrl: string
  }
}

const toolDefinitions = [
  {
    name: 'get_metrics',
    securitySchemes: [{ type: 'oauth2', scopes: ['metrics.read'] }],
    _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['metrics.read'] }] },
    title: 'AERA metrics',
    description:
      'Read canonical AERA metrics with trust, freshness, provenance and comparison values.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        days: { type: 'integer', enum: [7, 14, 30, 90], default: 30 },
        metricKeys: {
          type: 'array',
          maxItems: 20,
          items: { type: 'string', pattern: '^[a-z0-9_]{1,64}$' },
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'get_funnel',
    securitySchemes: [{ type: 'oauth2', scopes: ['funnel.read'] }],
    _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['funnel.read'] }] },
    title: 'AERA CRM funnel',
    description: 'Read the observed provider-native CRM stage funnel with explicit limitations.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'get_signals',
    securitySchemes: [{ type: 'oauth2', scopes: ['signals.read'] }],
    _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['signals.read'] }] },
    title: 'AERA signals',
    description:
      'Read explainable Core insights plus CRM stage-drop signals; no raw customer records.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { days: { type: 'integer', enum: [7, 14, 30, 90], default: 30 } },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'ask_aera',
    securitySchemes: [{ type: 'oauth2', scopes: ['ask.read'] }],
    _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['ask.read'] }] },
    title: 'Ask AERA',
    description:
      'Ask a bounded read-only question over canonical AERA facts. It cannot mutate business data.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        message: { type: 'string', minLength: 1, maxLength: 500 },
        locale: { type: 'string', enum: ['ru', 'en'], default: 'ru' },
      },
      required: ['message'],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false },
  },
] as const

function rpcError(id: JsonRpcId, code: number, message: string, data?: unknown) {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } }
}

function complete(id: JsonRpcId, result: Record<string, unknown>) {
  return {
    jsonrpc: '2.0',
    id,
    result: {
      resultType: 'complete',
      ...result,
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'aera-core', version: '0.1.0' } },
    },
  }
}

function rpcResult(id: JsonRpcId, value: Record<string, unknown>, legacy: boolean) {
  return legacy ? { jsonrpc: '2.0' as const, id, result: value } : complete(id, value)
}

function textResult(id: JsonRpcId, value: unknown, isError = false, legacy = false) {
  const structuredContent = value === undefined ? null : value
  return rpcResult(
    id,
    {
      content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
      structuredContent,
      isError,
    },
    legacy,
  )
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function idOf(request: McpRequest): JsonRpcId {
  return typeof request.id === 'string' || typeof request.id === 'number' || request.id === null
    ? request.id
    : null
}

function bearerSecret(header: string | undefined): string | null {
  if (!header) return null
  const match = /^Bearer\s+([^\s]+)$/i.exec(header.trim())
  return match?.[1] ?? null
}

function toolFor(name: string) {
  return toolDefinitions.find((tool) => tool.name === name)
}

function assertToolArgs(name: string, raw: unknown): Record<string, unknown> {
  if (raw !== undefined && (raw === null || typeof raw !== 'object' || Array.isArray(raw)))
    throw new Error('INVALID_ARGUMENTS')
  const args = asObject(raw)
  const allowed: Record<string, readonly string[]> = {
    get_metrics: ['days', 'metricKeys'],
    get_signals: ['days'],
    ask_aera: ['message', 'locale'],
    get_funnel: [],
  }
  if (Object.keys(args).some((key) => !(allowed[name] ?? []).includes(key)))
    throw new Error('INVALID_ARGUMENTS')
  if (name === 'get_metrics' || name === 'get_signals') {
    const days = args['days']
    if (days !== undefined && (typeof days !== 'number' || ![7, 14, 30, 90].includes(days)))
      throw new Error('INVALID_DAYS')
  }
  if (name === 'get_metrics' && args['metricKeys'] !== undefined) {
    const keys = args['metricKeys']
    if (
      !Array.isArray(keys) ||
      keys.length > 20 ||
      keys.some((key) => typeof key !== 'string' || !/^[a-z0-9_]{1,64}$/.test(key))
    )
      throw new Error('INVALID_METRIC_KEYS')
  }
  if (name === 'ask_aera') {
    const message = args['message']
    const locale = args['locale'] ?? 'ru'
    if (typeof message !== 'string' || message.trim().length < 1 || message.length > 500)
      throw new Error('INVALID_MESSAGE')
    if (locale !== 'ru' && locale !== 'en') throw new Error('INVALID_LOCALE')
  }
  return args
}

function actorOf(caller: McpCaller): string {
  return caller.kind === 'oauth' ? `mcp-oauth:${caller.id}` : `api-key:${caller.id}`
}

function toolsFor(key: McpCaller) {
  return toolDefinitions.filter((tool) => key.scopes.includes(TOOL_SCOPE[tool.name]!))
}

export function registerMcpRoutes(app: Hono<Env>, deps: McpDeps): void {
  const now = deps.now ?? (() => new Date())
  const limiter = new RateLimiter(now, 60, 60_000)

  const policyOf = async (workspaceId: string): Promise<McpPiiPolicy> =>
    (await deps.pii?.get(workspaceId)) ?? DEFAULT_MCP_PII_POLICY

  const audit = async (
    repo: WorkspaceRepository,
    key: McpCaller,
    tool: string,
    scope: WorkspaceApiKeyScope,
    outcome: 'ok' | 'error',
    policy: McpPiiPolicy,
  ) => {
    await repo.appendAudit({
      id: `audit_${randomUUID()}`,
      actorId: actorOf(key),
      action: key.kind === 'oauth' ? 'mcp_oauth.mcp_call' : 'api_key.mcp_call',
      targetType: key.kind === 'oauth' ? 'mcp_oauth_grant' : 'api_key',
      targetId: key.id,
      at: now().toISOString(),
      details: {
        tool,
        scope,
        outcome,
        ...(key.kind === 'oauth' ? { clientId: key.clientId } : { prefix: key.prefix }),
        ...mcpPiiAuditDetails(policy),
      },
    })
  }

  // Streamable HTTP: AERA opens no server-initiated SSE stream and keeps no session, so GET and
  // DELETE answer 405 as the transport spec requires (a 404 makes some agents give up).
  for (const method of ['GET', 'DELETE'] as const)
    app.on(method, '/mcp', (c) => c.body(null, 405, { allow: 'POST' }))

  app.post('/mcp', async (c) => {
    const version = c.req.header('mcp-protocol-version')
    const secret = bearerSecret(c.req.header('authorization'))
    // RFC 9728: tell an OAuth-capable client (ChatGPT, Claude) where to sign in.
    const challenge = (invalidToken: boolean) =>
      deps.oauth
        ? {
            'www-authenticate': `Bearer resource_metadata="${deps.oauth.resourceMetadataUrl}"${
              invalidToken ? ', error="invalid_token"' : ''
            }`,
          }
        : undefined
    if (!secret) return c.json(rpcError(null, -32001, 'Unauthorized'), 401, challenge(false))
    const apiKey = await deps.keys.authenticate(secret)
    const key: McpCaller | null = apiKey
      ? {
          kind: 'api_key',
          id: apiKey.id,
          workspaceId: apiKey.workspaceId,
          scopes: apiKey.scopes,
          prefix: apiKey.prefix,
        }
      : ((await deps.oauth?.authenticate(secret)) ?? null)
    if (!key) return c.json(rpcError(null, -32001, 'Unauthorized'), 401, challenge(true))
    if (!limiter.allow(key.id)) return c.json(rpcError(null, -32002, 'Rate limit exceeded'), 429)

    let request: McpRequest
    try {
      request = (await c.req.json()) as McpRequest
    } catch {
      return c.json(rpcError(null, -32700, 'Parse error'), 400)
    }
    if (!request || typeof request !== 'object' || Array.isArray(request))
      return c.json(rpcError(null, -32600, 'Invalid Request'), 400)
    const id = idOf(request)
    if (request.jsonrpc !== '2.0' || typeof request.method !== 'string')
      return c.json(rpcError(id, -32600, 'Invalid Request'), 400)
    const supportedVersions = [MCP_VERSION, ...LEGACY_VERSIONS]
    const unsupported = (requested: string) =>
      c.json(
        rpcError(id, -32022, 'Unsupported protocol version', {
          supported: supportedVersions,
          requested,
        }),
        400,
      )
    const legacy =
      version === undefined || LEGACY_VERSIONS.some((candidate) => candidate === version)
    if (!legacy && version !== MCP_VERSION) return unsupported(version ?? '')
    const params = asObject(request.params)
    const meta = asObject(params['_meta'])
    const bodyVersion = meta['io.modelcontextprotocol/protocolVersion']
    const clientCapabilities = meta['io.modelcontextprotocol/clientCapabilities']
    if (legacy) {
      // Legacy initialize clients do not use 2026 routing headers or request metadata.
      // An absent header must never silently downgrade an explicitly modern request.
      if (bodyVersion !== undefined && bodyVersion !== version)
        return unsupported(String(bodyVersion))
    } else {
      if (typeof bodyVersion !== 'string')
        return c.json(rpcError(id, -32600, 'Missing MCP protocol metadata'), 400)
      if (bodyVersion !== MCP_VERSION) return unsupported(bodyVersion)
      if (
        !clientCapabilities ||
        typeof clientCapabilities !== 'object' ||
        Array.isArray(clientCapabilities)
      )
        return c.json(rpcError(id, -32600, 'Missing MCP client capabilities'), 400)
    }
    const methodHeader = c.req.header('mcp-method')
    if (
      (!legacy && methodHeader !== request.method) ||
      (legacy && methodHeader && methodHeader !== request.method)
    )
      return c.json(rpcError(id, -32600, 'Mcp-Method header mismatch'), 400)

    const repo = await deps.store.forWorkspace(key.workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      return c.json(rpcError(id, -32001, 'Workspace unavailable'), 404)
    if (deps.isFrozen && (await deps.isFrozen(key.workspaceId)))
      return c.json(rpcError(id, -32003, 'Workspace is read-only or frozen'), 403)

    if (legacy && request.method === 'initialize') {
      const offered = params['protocolVersion']
      if (typeof offered !== 'string' || !LEGACY_VERSIONS.some((item) => item === offered))
        return unsupported(String(offered ?? ''))
      if (version && version !== offered) return unsupported(offered)
      return c.json(
        rpcResult(
          id,
          {
            protocolVersion: offered,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'aera-core', version: '0.1.0' },
            instructions: 'Read-only AERA workspace data. No mutation tools exist.',
          },
          true,
        ),
      )
    }
    if (legacy && request.method === 'notifications/initialized') return c.body(null, 202)
    if (request.method === 'ping') return c.json(rpcResult(id, {}, legacy))

    if (!legacy && request.method === 'server/discover') {
      return c.json(
        complete(id, {
          supportedVersions,
          capabilities: { tools: {} },
          instructions:
            'Read-only AERA business facts. Unknown values remain unknown; no mutation tools exist.',
          ttlMs: 300_000,
          cacheScope: 'private',
        }),
      )
    }

    if (request.method === 'tools/list') {
      return c.json(
        rpcResult(
          id,
          legacy
            ? { tools: toolsFor(key) }
            : {
                tools: toolsFor(key),
                ttlMs: 300_000,
                cacheScope: 'private',
              },
          legacy,
        ),
      )
    }

    if (request.method !== 'tools/call')
      return c.json(rpcError(id, -32601, 'Method not found'), 404)

    const policy = await policyOf(key.workspaceId)
    const name = typeof params['name'] === 'string' ? params['name'] : ''
    const tool = toolFor(name)
    const scope = TOOL_SCOPE[name]
    if (!tool || !scope) return c.json(rpcError(id, -32602, 'Unknown tool'), 400)
    const nameHeader = c.req.header('mcp-name')
    if ((!legacy && nameHeader !== name) || (legacy && nameHeader && nameHeader !== name))
      return c.json(rpcError(id, -32600, 'Mcp-Name header mismatch'), 400)
    if (!key.scopes.includes(scope)) {
      await audit(repo, key, name, scope, 'error', policy)
      return c.json(rpcError(id, -32004, 'Insufficient scope'), 403)
    }

    let args: Record<string, unknown>
    try {
      args = assertToolArgs(name, params['arguments'])
    } catch (error) {
      await audit(repo, key, name, scope, 'error', policy)
      return c.json(
        rpcError(id, -32602, error instanceof Error ? error.message : 'Invalid arguments'),
        400,
      )
    }

    try {
      if (name === 'get_funnel') {
        const result = applyMcpPii(await crmFunnelWorkspace(repo, { now: now() }), policy)
        await audit(repo, key, name, scope, 'ok', policy)
        return c.json(textResult(id, result, false, legacy))
      }

      if (name === 'get_metrics' || name === 'get_signals') {
        let periods
        try {
          periods = parsePeriods(
            { days: String(args['days'] ?? 30) },
            now(),
            workspace.entitlements.historyDays,
          )
        } catch (error) {
          if (error instanceof PeriodError)
            throw new Error('PERIOD_OUTSIDE_ENTITLEMENT', { cause: error })
          throw error
        }
        const analysis = await analyzeWorkspace(repo, { ...periods, now: now() })
        if (name === 'get_metrics') {
          const requested = Array.isArray(args['metricKeys'])
            ? (args['metricKeys'] as string[])
            : Object.keys(analysis.current.metrics)
          const result = applyMcpPii(
            { workspaceId: key.workspaceId, metrics: metricsDto(analysis, requested) },
            policy,
          )
          await audit(repo, key, name, scope, 'ok', policy)
          return c.json(textResult(id, result, false, legacy))
        }
        const crm = await crmFunnelWorkspace(repo, { now: now() })
        const result = applyMcpPii(
          {
            workspaceId: key.workspaceId,
            insights: insightDtos(analysis),
            crmSignals: crm.signals,
            limitations: [...analysis.limitations, ...crm.limitations],
          },
          policy,
        )
        await audit(repo, key, name, scope, 'ok', policy)
        return c.json(textResult(id, result, false, legacy))
      }

      if (name === 'ask_aera') {
        if (!deps.requireWriteAccess || !deps.aiRequests) throw new Error('ASK_AERA_UNAVAILABLE')
        try {
          await deps.requireWriteAccess(key.workspaceId)
        } catch (error) {
          await audit(repo, key, name, scope, 'error', policy)
          if (error instanceof HttpError) {
            return c.json(
              textResult(id, { state: 'access-denied', code: error.code }, true, legacy),
            )
          }
          throw error
        }
        // OAuth is bound to an actual AERA user. Recheck their live workspace
        // membership for every ASK invocation; never infer actor permissions from
        // a bearer API key or its workspace-level ask.read scope.
        const membership = key.kind === 'oauth'
          ? (await deps.store.listMemberships(key.userId)).find(
              (item) => item.workspaceId === key.workspaceId && item.status === 'active',
            )
          : undefined
        const askMessage = String(args['message']).trim()
        const result = await answerWorkspaceQuestion({
          repo,
          message: askMessage,
          locale: args['locale'] === 'en' ? 'en' : 'ru',
          at: now(),
          aiRequests: deps.aiRequests,
          actorId: actorOf(key),
          ...(membership ? { actorRole: membership.role } : {}),
          ...(key.kind === 'oauth' && deps.moyskladScopeReader
            ? { scopeReader: deps.moyskladScopeReader } : {}),
        })
        // A consent read can outlive the user's owner membership. Never disclose
        // grant metadata to an OAuth actor whose live role changed mid-request.
        if (key.kind === 'oauth' && moyskladScopeQuestion(askMessage)) {
          const fresh = (await deps.store.listMemberships(key.userId)).find(
            (item) => item.workspaceId === key.workspaceId && item.status === 'active',
          )
          if (!fresh || fresh.role !== membership?.role || fresh.role !== 'owner') {
            await audit(repo, key, name, scope, 'error', policy)
            return c.json(textResult(id, { state: 'access-denied', code: 'PERMISSION_DENIED' }, true, legacy))
          }
        }
        const answered = result.state === 'answered'
        await audit(repo, key, name, scope, answered ? 'ok' : 'error', policy)
        return c.json(textResult(id, applyMcpPii(result, policy), !answered, legacy))
      }

      return c.json(rpcError(id, -32601, 'Method not found'), 404)
    } catch {
      await audit(repo, key, name, scope, 'error', policy)
      return c.json(rpcError(id, -32603, 'Internal error'), 500)
    }
  })
}
