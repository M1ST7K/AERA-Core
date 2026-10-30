import { randomUUID } from 'node:crypto'
import type { AiRequestMeter } from '@aera/domain'
import type { WorkspaceApiKey, WorkspaceApiKeyScope } from '@aera/db'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import { analyzeWorkspace, crmFunnelWorkspace } from '@aera/semantic-layer'
import type { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { answerWorkspaceQuestion } from './ask-aera'
import type { WorkspaceApiKeyService } from './api-keys'
import { HttpError, type Env } from './http'
import { parsePeriods, PeriodError } from './period'
import { insightDtos, metricsDto } from './present'
import { RateLimiter } from './rate-limit'

const MCP_VERSION = '2026-07-28'
/**
 * Earlier revisions that ChatGPT, Claude and other clients still speak. They open with an
 * `initialize` handshake; this server stays stateless for them too (no Mcp-Session-Id), which those
 * revisions allow.
 */
const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const
/** The one revision whose clients may send JSON-RPC batches. */
const BATCH_VERSION = '2025-03-26'
const MAX_BATCH = 20
const SERVER_INFO = { name: 'aera', title: 'AERA', version: '0.1.0' }
const INSTRUCTIONS =
  'Read-only AERA business facts. Unknown values remain unknown; no mutation tools exist.'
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

export type McpDeps = {
  store: TenantStore
  keys: WorkspaceApiKeyService
  aiRequests?: AiRequestMeter
  isFrozen?: (workspaceId: string) => Promise<boolean>
  /** Ask AERA consumes quota, so it follows the product write-access authority. */
  requireWriteAccess?: (workspaceId: string) => Promise<void>
  now?: () => Date
}

const toolDefinitions = [
  {
    name: 'get_metrics',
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
    title: 'AERA CRM funnel',
    description: 'Read the observed provider-native CRM stage funnel with explicit limitations.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'get_signals',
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

function textResult(id: JsonRpcId, value: unknown, isError = false) {
  const structuredContent = value === undefined ? null : value
  return complete(id, {
    content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
    structuredContent,
    isError,
  })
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
  const args = asObject(raw)
  if (name === 'get_metrics' || name === 'get_signals') {
    const days = args['days']
    if (days !== undefined && ![7, 14, 30, 90].includes(Number(days)))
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

function toolsFor(key: WorkspaceApiKey) {
  return toolDefinitions.filter((tool) => key.scopes.includes(TOOL_SCOPE[tool.name]!))
}

export function registerMcpRoutes(app: Hono<Env>, deps: McpDeps): void {
  const now = deps.now ?? (() => new Date())
  const limiter = new RateLimiter(now, 60, 60_000)

  const audit = async (
    repo: WorkspaceRepository,
    key: WorkspaceApiKey,
    tool: string,
    scope: WorkspaceApiKeyScope,
    outcome: 'ok' | 'error',
  ) => {
    await repo.appendAudit({
      id: `audit_${randomUUID()}`,
      actorId: `api-key:${key.id}`,
      action: 'api_key.mcp_call',
      targetType: 'api_key',
      targetId: key.id,
      at: now().toISOString(),
      details: { tool, scope, outcome, prefix: key.prefix },
    })
  }

  // No server-initiated stream and no session to close: JSON responses to POST only.
  app.on(['GET', 'DELETE'], '/mcp', (c) =>
    c.json(rpcError(null, -32000, 'Method not allowed'), 405, { allow: 'POST' }),
  )

  app.post('/mcp', async (c) => {
    const version = c.req.header('mcp-protocol-version')
    const secret = bearerSecret(c.req.header('authorization'))
    if (!secret) return c.json(rpcError(null, -32001, 'Unauthorized'), 401)
    const key = await deps.keys.authenticate(secret)
    if (!key) return c.json(rpcError(null, -32001, 'Unauthorized'), 401)
    if (!limiter.allow(key.id)) return c.json(rpcError(null, -32002, 'Rate limit exceeded'), 429)

    const handle = mcpHandler(deps, c, key, version, now, audit)
    let raw: unknown
    try {
      raw = await c.req.json()
    } catch {
      return c.json(rpcError(null, -32700, 'Parse error'), 400)
    }
    // 2025-03-26 (also assumed without a version header) lets a client send a JSON-RPC batch;
    // later revisions removed it.
    if (Array.isArray(raw)) {
      if (version !== undefined && version !== BATCH_VERSION)
        return c.json(rpcError(null, -32600, 'Batches are not supported in this version'), 400)
      if (!raw.length || raw.length > MAX_BATCH)
        return c.json(rpcError(null, -32600, 'Invalid Request'), 400)
      const responses: unknown[] = []
      for (const [index, item] of raw.entries()) {
        const request = asObject(item) as McpRequest
        // The handshake is never part of a batch; every further item counts against the limit.
        const reply =
          request.method === 'initialize'
            ? { body: rpcError(idOf(request), -32600, 'initialize cannot be batched'), status: 400 }
            : index > 0 && !limiter.allow(key.id)
              ? { body: rpcError(idOf(request), -32002, 'Rate limit exceeded'), status: 429 }
              : await handle(request)
        if (reply.body !== null) responses.push(reply.body)
      }
      return responses.length ? c.json(responses) : c.body(null, 202)
    }
    const single = await handle(asObject(raw) as McpRequest)
    return single.body === null
      ? c.body(null, 202)
      : c.json(single.body, single.status as ContentfulStatusCode)
  })
}

type McpReply = { body: unknown; status: number }

function mcpHandler(
  deps: McpDeps,
  c: { req: { header(name: string): string | undefined } },
  key: WorkspaceApiKey,
  version: string | undefined,
  now: () => Date,
  audit: (
    repo: WorkspaceRepository,
    key: WorkspaceApiKey,
    tool: string,
    scope: WorkspaceApiKeyScope,
    outcome: 'ok' | 'error',
  ) => Promise<void>,
) {
  const reply = (body: unknown, status = 200): McpReply => ({ body, status })
  return async (request: McpRequest): Promise<McpReply> => {
    const id = idOf(request)
    if (request.jsonrpc !== '2.0' || typeof request.method !== 'string')
      return reply(rpcError(id, -32600, 'Invalid Request'), 400)
    // Without a version header a client speaks 2025-03-26 (as that revision defines).
    const legacy =
      request.method === 'initialize' ||
      version === undefined ||
      (LEGACY_VERSIONS as readonly string[]).includes(version)
    if (!legacy && version !== MCP_VERSION)
      return reply(
        rpcError(id, -32020, 'Unsupported protocol version', {
          supportedVersions: [MCP_VERSION, ...LEGACY_VERSIONS],
        }),
        400,
      )
    if (!legacy && c.req.header('mcp-method') !== request.method)
      return reply(rpcError(id, -32600, 'Mcp-Method header mismatch'), 400)
    // A notification (no id) needs no answer; this server keeps no session to update.
    if (request.id === undefined && request.method.startsWith('notifications/'))
      return reply(null, 202)

    const repo = await deps.store.forWorkspace(key.workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      return reply(rpcError(id, -32001, 'Workspace unavailable'), 404)
    if (deps.isFrozen && (await deps.isFrozen(key.workspaceId)))
      return reply(rpcError(id, -32003, 'Workspace is read-only or frozen'), 403)

    if (request.method === 'server/discover') {
      return reply(
        complete(id, {
          supportedVersions: [MCP_VERSION, ...LEGACY_VERSIONS],
          capabilities: { tools: {} },
          instructions: INSTRUCTIONS,
          ttlMs: 300_000,
          cacheScope: 'private',
        }),
      )
    }

    if (request.method === 'initialize') {
      const requested = asObject(request.params)['protocolVersion']
      const protocolVersion = (LEGACY_VERSIONS as readonly unknown[]).includes(requested)
        ? (requested as string)
        : LEGACY_VERSIONS[0]
      return reply({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        },
      })
    }

    if (request.method === 'ping') return reply({ jsonrpc: '2.0', id, result: {} })

    if (request.method === 'tools/list') {
      return reply(
        complete(id, {
          tools: toolsFor(key),
          ttlMs: 300_000,
          cacheScope: 'private',
        }),
      )
    }

    if (request.method !== 'tools/call') return reply(rpcError(id, -32601, 'Method not found'), 404)

    const params = asObject(request.params)
    const name = typeof params['name'] === 'string' ? params['name'] : ''
    const tool = toolFor(name)
    const scope = TOOL_SCOPE[name]
    if (!tool || !scope) return reply(rpcError(id, -32602, 'Unknown tool'), 400)
    if (!legacy && c.req.header('mcp-name') !== name)
      return reply(rpcError(id, -32600, 'Mcp-Name header mismatch'), 400)
    if (!key.scopes.includes(scope)) {
      await audit(repo, key, name, scope, 'error')
      return reply(rpcError(id, -32004, 'Insufficient scope'), 403)
    }

    let args: Record<string, unknown>
    try {
      args = assertToolArgs(name, params['arguments'])
    } catch (error) {
      await audit(repo, key, name, scope, 'error')
      return reply(
        rpcError(id, -32602, error instanceof Error ? error.message : 'Invalid arguments'),
        400,
      )
    }

    try {
      if (name === 'get_funnel') {
        const result = await crmFunnelWorkspace(repo, { now: now() })
        await audit(repo, key, name, scope, 'ok')
        return reply(textResult(id, result))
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
          const result = { workspaceId: key.workspaceId, metrics: metricsDto(analysis, requested) }
          await audit(repo, key, name, scope, 'ok')
          return reply(textResult(id, result))
        }
        const crm = await crmFunnelWorkspace(repo, { now: now() })
        const result = {
          workspaceId: key.workspaceId,
          insights: insightDtos(analysis),
          crmSignals: crm.signals,
          limitations: [...analysis.limitations, ...crm.limitations],
        }
        await audit(repo, key, name, scope, 'ok')
        return reply(textResult(id, result))
      }

      if (name === 'ask_aera') {
        if (!deps.requireWriteAccess || !deps.aiRequests) throw new Error('ASK_AERA_UNAVAILABLE')
        try {
          await deps.requireWriteAccess(key.workspaceId)
        } catch (error) {
          await audit(repo, key, name, scope, 'error')
          if (error instanceof HttpError) {
            return reply(textResult(id, { state: 'access-denied', code: error.code }, true))
          }
          throw error
        }
        const result = await answerWorkspaceQuestion({
          repo,
          message: String(args['message']).trim(),
          locale: args['locale'] === 'en' ? 'en' : 'ru',
          at: now(),
          aiRequests: deps.aiRequests,
          actorId: `api-key:${key.id}`,
        })
        const answered = result.state === 'answered'
        await audit(repo, key, name, scope, answered ? 'ok' : 'error')
        return reply(textResult(id, result, !answered))
      }

      return reply(rpcError(id, -32601, 'Method not found'), 404)
    } catch (error) {
      await audit(repo, key, name, scope, 'error')
      return reply(
        rpcError(id, -32603, error instanceof Error ? error.message : 'Internal error'),
        500,
      )
    }
  }
}
