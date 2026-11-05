import { createHash } from 'node:crypto'
import { MemoryMcpOAuthStore, MemoryWorkspaceApiKeyStore } from '@aera/db'
import type { TenantStore } from '@aera/ingestion'
import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import { WorkspaceApiKeyService } from './api-keys'
import { ConfigError } from './config'
import { HttpError, type Env } from './http'
import { registerMcpRoutes } from './mcp'
import {
  loadMcpOAuthConfig,
  mcpOAuthWellKnown,
  mcpResourceMetadataUrl,
  registerMcpOAuthRoutes,
  type McpOAuthConfig,
} from './mcp-oauth'

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

const config: McpOAuthConfig = {
  issuer: 'https://api.aera.test',
  consentUrl: 'https://aera.test/connect-ai',
}
const REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect'
const VERIFIER = 'v'.repeat(50)
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url')

function harness() {
  let clock = new Date('2026-11-04T10:00:00.000Z')
  const now = () => clock
  const roles: Record<string, 'owner' | 'admin' | 'member' | undefined> = {
    owner: 'owner',
    member: 'member',
  }
  const audits: Json[] = []
  const disabledUsers = new Set<string>()
  const workspace = {
    id: 'w1',
    name: 'Пекарня',
    status: 'active' as const,
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru',
    isDemo: false,
    entitlements: { historyDays: 90 },
  }
  const repo = {
    workspaceId: 'w1',
    getWorkspace: async () => workspace,
    listConnections: async () => [],
    listRecords: async () => [],
    listLinkRules: async () => [],
    listPaymentDecisions: async () => [],
    listDataQualityIssues: async () => [],
    getAuthority: async () => undefined,
    appendAudit: async (event: Json) => {
      audits.push(event)
    },
  }
  const tenants = {
    listMemberships: async (userId: string) =>
      roles[userId] ? [{ workspaceId: 'w1', role: roles[userId], status: 'active' }] : [],
    forWorkspace: async (id: string) => {
      if (id !== 'w1') throw new Error('wrong workspace')
      return repo
    },
  } as unknown as TenantStore
  const auth = {
    resolveAccess: async (token: string | undefined) => {
      if (!token) throw new HttpError(401, 'UNAUTHENTICATED', 'errors.auth')
      return { userId: token }
    },
    isUserActive: async (userId: string) => !disabledUsers.has(userId),
  }
  const app = new Hono<Env>().basePath('/v1')
  app.onError((error, c) =>
    error instanceof HttpError
      ? c.json({ code: error.code }, error.status)
      : c.json({ code: 'INTERNAL', message: String(error) }, 500),
  )
  const store = new MemoryMcpOAuthStore()
  const oauth = registerMcpOAuthRoutes(app, {
    auth: auth as never,
    tenants,
    store,
    config,
    now,
  })
  registerMcpRoutes(app, {
    store: tenants,
    keys: new WorkspaceApiKeyService(new MemoryWorkspaceApiKeyStore()),
    now,
    oauth: {
      authenticate: (token) => oauth.authenticate(token),
      resourceMetadataUrl: mcpResourceMetadataUrl(config),
    },
  })
  const wellKnown = mcpOAuthWellKnown(config)
  const fetch = async (path: string, init?: RequestInit) => {
    const request = new Request(`https://api.aera.test${path}`, init)
    return wellKnown(request) ?? app.fetch(request)
  }

  const register = async (body: Json = {}) =>
    fetch('/v1/oauth/mcp/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'ChatGPT', redirect_uris: [REDIRECT], ...body }),
    })

  const authorize = async (clientId: string, extra: Record<string, string> = {}) =>
    fetch(
      `/v1/oauth/mcp/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_challenge: CHALLENGE,
        code_challenge_method: 'S256',
        state: 'st-1',
        scope: 'metrics.read funnel.read',
        resource: 'https://api.aera.test/v1/mcp',
        ...extra,
      })}`,
      { redirect: 'manual' },
    )

  const decide = async (requestId: string, user: string, body: Json) =>
    fetch(`/v1/oauth/mcp/requests/${requestId}/decision`, {
      method: 'POST',
      headers: { authorization: `Bearer ${user}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

  const token = async (form: Record<string, string>) =>
    fetch('/v1/oauth/mcp/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form).toString(),
    })

  const mcp = async (accessToken: string | null, method = 'tools/list') =>
    fetch('/v1/mcp', {
      method: 'POST',
      headers: {
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
        'content-type': 'application/json',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': method,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    })

  /** Registers, asks and approves as owner; returns the not yet exchanged code. */
  const approve = async (scopes = ['metrics.read']) => {
    const client = (await (await register()).json()) as Json
    const consent = new URL((await authorize(client.client_id)).headers.get('location')!)
    const requestId = consent.searchParams.get('request')!
    const approved = (await (
      await decide(requestId, 'owner', { decision: 'approve', workspaceId: 'w1', scopes })
    ).json()) as Json
    return { client, code: new URL(approved.redirectTo).searchParams.get('code')! }
  }
  const exchange = (client: Json, code: string) =>
    token({
      grant_type: 'authorization_code',
      code,
      client_id: client.client_id,
      redirect_uri: REDIRECT,
      resource: 'https://api.aera.test/v1/mcp',
      code_verifier: VERIFIER,
      resource: 'https://api.aera.test/v1/mcp',
    })

  /** Registers, asks, approves as owner and exchanges the code. */
  const connect = async (scopes = ['metrics.read']) => {
    const { client, code } = await approve(scopes)
    const tokens = (await (await exchange(client, code)).json()) as Json
    return { client, code, tokens }
  }

  return {
    store,
    fetch,
    register,
    authorize,
    decide,
    token,
    mcp,
    approve,
    exchange,
    connect,
    disabledUsers,
    audits,
    roles,
    advance: (ms: number) => {
      clock = new Date(clock.getTime() + ms)
    },
  }
}

describe('sign-in through AERA for MCP clients', () => {
  it('serves only a configured exact OpenAI portal domain token as plain text', async () => {
    const url = 'https://api.aera.test/.well-known/openai-apps-challenge'
    expect(mcpOAuthWellKnown(config)(new Request(url))).toBeNull()
    const wellKnown = mcpOAuthWellKnown({ ...config, openAiChallengeToken: 'portal-issued_exact-token' })
    const response = wellKnown(new Request(url))
    expect(response?.status).toBe(200)
    expect(response?.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(response?.headers.get('cache-control')).toBe('no-store')
    expect(await response?.text()).toBe('portal-issued_exact-token')
    expect(await wellKnown(new Request(url, { method: 'HEAD' }))?.text()).toBe('')
  })

  it('publishes protected-resource and authorization-server metadata at the origin root', async () => {
    const h = harness()
    const resource = (await (
      await h.fetch('/.well-known/oauth-protected-resource/v1/mcp')
    ).json()) as Json
    expect(resource).toMatchObject({
      resource: 'https://api.aera.test/v1/mcp',
      authorization_servers: ['https://api.aera.test'],
      scopes_supported: ['metrics.read', 'funnel.read', 'signals.read', 'ask.read'],
    })
    const server = (await (await h.fetch('/.well-known/oauth-authorization-server')).json()) as Json
    expect(server).toMatchObject({
      issuer: 'https://api.aera.test',
      authorization_endpoint: 'https://api.aera.test/v1/oauth/mcp/authorize',
      token_endpoint: 'https://api.aera.test/v1/oauth/mcp/token',
      registration_endpoint: 'https://api.aera.test/v1/oauth/mcp/register',
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
    })
  })

  it('points an unauthenticated MCP call to the resource metadata', async () => {
    const h = harness()
    const response = await h.mcp(null)
    expect(response.status).toBe(401)
    expect(response.headers.get('www-authenticate')).toBe(
      'Bearer resource_metadata="https://api.aera.test/.well-known/oauth-protected-resource/v1/mcp"',
    )
    const bad = await h.mcp('aera_oat_not-a-real-token')
    expect(bad.headers.get('www-authenticate')).toContain('error="invalid_token"')
  })

  it('connects a client end to end with only the scopes the owner approved', async () => {
    const h = harness()
    const client = (await (await h.register()).json()) as Json
    expect(client.client_id).toMatch(/^mcp_/)
    expect(client.token_endpoint_auth_method).toBe('none')

    const started = await h.authorize(client.client_id)
    expect(started.status).toBe(302)
    const consent = new URL(started.headers.get('location')!)
    expect(consent.origin + consent.pathname).toBe('https://aera.test/connect-ai')
    const requestId = consent.searchParams.get('request')!

    const shown = (await (
      await h.fetch(`/v1/oauth/mcp/requests/${requestId}`, {
        headers: { authorization: 'Bearer owner' },
      })
    ).json()) as Json
    expect(shown).toMatchObject({
      client: { name: 'ChatGPT' },
      redirectHost: 'chatgpt.com',
      scopes: ['metrics.read', 'funnel.read'],
      workspaces: [{ id: 'w1', name: 'Пекарня' }],
    })

    // A plain member cannot hand the workspace to an outside app.
    expect(
      (await h.decide(requestId, 'member', { decision: 'approve', workspaceId: 'w1' })).status,
    ).toBe(403)
    // Nor can the owner grant more than the app asked for.
    expect(
      (
        await h.decide(requestId, 'owner', {
          decision: 'approve',
          workspaceId: 'w1',
          scopes: ['ask.read'],
        })
      ).status,
    ).toBe(400)

    const approved = (await (
      await h.decide(requestId, 'owner', {
        decision: 'approve',
        workspaceId: 'w1',
        scopes: ['metrics.read'],
      })
    ).json()) as Json
    const back = new URL(approved.redirectTo)
    expect(back.origin + back.pathname).toBe(REDIRECT)
    expect(back.searchParams.get('state')).toBe('st-1')
    expect(back.searchParams.get('iss')).toBe('https://api.aera.test')
    const code = back.searchParams.get('code')!
    expect(code).toMatch(/^aera_oac_/)
    expect(h.audits.at(-1)).toMatchObject({ action: 'mcp_oauth.approved', actorId: 'owner' })

    const wrongVerifier = await h.token({
      grant_type: 'authorization_code',
      code,
      client_id: client.client_id,
      redirect_uri: REDIRECT,
      resource: 'https://api.aera.test/v1/mcp',
      code_verifier: 'x'.repeat(50),
    })
    expect(wrongVerifier.status).toBe(400)
    expect(((await wrongVerifier.json()) as Json).error).toBe('invalid_grant')

    const issued = await h.token({
      grant_type: 'authorization_code',
      code,
      client_id: client.client_id,
      redirect_uri: REDIRECT,
      resource: 'https://api.aera.test/v1/mcp',
      code_verifier: VERIFIER,
    })
    expect(issued.status).toBe(200)
    const tokens = (await issued.json()) as Json
    expect(tokens).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'metrics.read' })

    const listed = (await (await h.mcp(tokens.access_token)).json()) as Json
    expect(listed.result.tools.map((tool: Json) => tool.name)).toEqual(['get_metrics'])
  })

  it('revokes the connection when an authorization code is replayed', async () => {
    const h = harness()
    const { client, code, tokens } = await h.connect()
    const replay = await h.token({
      grant_type: 'authorization_code',
      code,
      client_id: client.client_id,
      redirect_uri: REDIRECT,
      resource: 'https://api.aera.test/v1/mcp',
      code_verifier: VERIFIER,
    })
    expect(((await replay.json()) as Json).error).toBe('invalid_grant')
    expect((await h.mcp(tokens.access_token)).status).toBe(401)
  })

  it('requires the protected resource identifier during authorization and code exchange', async () => {
    const h = harness()
    const registered = (await (await h.register()).json()) as Json
    const rejected = await h.authorize(registered.client_id, { resource: '' })
    expect(new URL(rejected.headers.get('location')!).searchParams.get('error')).toBe('invalid_target')

    const { client, code } = await h.approve()
    const missingResource = await h.token({
      grant_type: 'authorization_code',
      code,
      client_id: client.client_id,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
    })
    expect(((await missingResource.json()) as Json).error).toBe('invalid_target')
    const valid = await h.exchange(client, code)
    expect(valid.status).toBe(200)
  })

  it('rotates refresh tokens and cuts the connection when an old one comes back', async () => {
    const h = harness()
    const { client, tokens } = await h.connect(['metrics.read', 'funnel.read'])
    h.advance(61 * 60_000)
    expect((await h.mcp(tokens.access_token)).status).toBe(401)

    const refreshed = (await (
      await h.token({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: client.client_id,
        scope: 'metrics.read',
      })
    ).json()) as Json
    expect(refreshed.refresh_token).not.toBe(tokens.refresh_token)
    expect(refreshed.scope).toBe('metrics.read')
    expect((await h.mcp(refreshed.access_token)).status).toBe(200)

    const widen = await h.token({
      grant_type: 'refresh_token',
      refresh_token: refreshed.refresh_token,
      client_id: client.client_id,
      scope: 'metrics.read ask.read',
    })
    expect(((await widen.json()) as Json).error).toBe('invalid_scope')

    const reused = await h.token({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: client.client_id,
    })
    expect(((await reused.json()) as Json).error).toBe('invalid_grant')
    expect((await h.mcp(refreshed.access_token)).status).toBe(401)
  })

  it('revokes the connection when any earlier refresh token comes back, not only the last one', async () => {
    const h = harness()
    const { client, tokens } = await h.connect()
    const refresh = async (token: string) =>
      (await (
        await h.token({
          grant_type: 'refresh_token',
          refresh_token: token,
          client_id: client.client_id,
        })
      ).json()) as Json
    const second = await refresh(tokens.refresh_token)
    const third = await refresh(second.refresh_token)
    expect((await h.mcp(third.access_token)).status).toBe(200)

    expect((await refresh(tokens.refresh_token)).error).toBe('invalid_grant')
    expect((await h.mcp(third.access_token)).status).toBe(401)
    expect((await refresh(third.refresh_token)).error).toBe('invalid_grant')
  })

  it('revokes the connection when a concurrent use of the same refresh token loses the race', async () => {
    const h = harness()
    const { client, tokens } = await h.connect()
    // The other request rotated first: this one saw the token as current but lost the swap.
    vi.spyOn(h.store, 'rotateGrant').mockResolvedValueOnce(false)
    const lost = await h.token({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: client.client_id,
    })
    expect(((await lost.json()) as Json).error).toBe('invalid_grant')
    expect((await h.mcp(tokens.access_token)).status).toBe(401)
  })

  it('limits how many authorization requests one caller can open', async () => {
    const h = harness()
    const client = (await (await h.register()).json()) as Json
    for (let i = 0; i < 30; i++) expect((await h.authorize(client.client_id)).status).toBe(302)
    const limited = await h.authorize(client.client_id)
    expect(limited.status).toBe(429)
    expect(limited.headers.get('location')).toBeNull()
    expect(limited.headers.get('retry-after')).toBe('600')
    h.advance(10 * 60_000)
    expect((await h.authorize(client.client_id)).status).toBe(302)
  })

  it('revokes the winner when the same code is exchanged twice at the same time', async () => {
    const h = harness()
    const { client, code } = await h.approve()
    const answers = await Promise.all([h.exchange(client, code), h.exchange(client, code)])
    const bodies = (await Promise.all(answers.map((answer) => answer.json()))) as Json[]
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 400])
    const winner = bodies.find((body) => body.access_token)!
    expect(bodies.find((body) => !body.access_token)!.error).toBe('invalid_grant')
    expect((await h.mcp(winner.access_token)).status).toBe(401)
  })

  it('cuts the connection when the approving owner deletes their account', async () => {
    const h = harness()
    const { client, tokens } = await h.connect()
    expect((await h.mcp(tokens.access_token)).status).toBe(200)
    h.disabledUsers.add('owner')
    expect((await h.mcp(tokens.access_token)).status).toBe(401)
    const refreshed = await h.token({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: client.client_id,
    })
    expect(((await refreshed.json()) as Json).error).toBe('invalid_grant')
    h.disabledUsers.delete('owner')
    expect((await h.mcp(tokens.access_token)).status).toBe(401)
  })

  it('stops working when the approving owner loses admin rights', async () => {
    const h = harness()
    const { tokens } = await h.connect()
    expect((await h.mcp(tokens.access_token)).status).toBe(200)
    h.roles['owner'] = 'member'
    expect((await h.mcp(tokens.access_token)).status).toBe(401)
  })

  it('lets the owner see and disconnect a connected app, and the client revoke its token', async () => {
    const h = harness()
    const { tokens } = await h.connect()
    const list = (await (
      await h.fetch('/v1/workspaces/w1/ai-connections', {
        headers: { authorization: 'Bearer owner' },
      })
    ).json()) as Json
    expect(list.items).toHaveLength(1)
    expect(list.items[0]).toMatchObject({ clientName: 'ChatGPT', scopes: ['metrics.read'] })
    expect(
      (
        await h.fetch('/v1/workspaces/w1/ai-connections', {
          headers: { authorization: 'Bearer member' },
        })
      ).status,
    ).toBe(404)

    const removed = await h.fetch(`/v1/workspaces/w1/ai-connections/${list.items[0].id}`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer owner' },
    })
    expect(removed.status).toBe(204)
    expect(h.audits.at(-1)).toMatchObject({ action: 'mcp_oauth.revoked' })
    expect((await h.mcp(tokens.access_token)).status).toBe(401)

    const second = await h.connect()
    const revoked = await h.fetch('/v1/oauth/mcp/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: second.tokens.refresh_token }).toString(),
    })
    expect(revoked.status).toBe(200)
    expect((await h.mcp(second.tokens.access_token)).status).toBe(401)
  })

  it('sends a denial back to the client and refuses a second decision', async () => {
    const h = harness()
    const client = (await (await h.register()).json()) as Json
    const requestId = new URL(
      (await h.authorize(client.client_id)).headers.get('location')!,
    ).searchParams.get('request')!
    const denied = (await (await h.decide(requestId, 'owner', { decision: 'deny' })).json()) as Json
    const back = new URL(denied.redirectTo)
    expect(back.searchParams.get('error')).toBe('access_denied')
    expect(back.searchParams.get('state')).toBe('st-1')
    expect(
      (await h.decide(requestId, 'owner', { decision: 'approve', workspaceId: 'w1' })).status,
    ).toBe(410)
  })

  it('expires an undecided request after ten minutes', async () => {
    const h = harness()
    const client = (await (await h.register()).json()) as Json
    const requestId = new URL(
      (await h.authorize(client.client_id)).headers.get('location')!,
    ).searchParams.get('request')!
    h.advance(11 * 60_000)
    expect(
      (await h.decide(requestId, 'owner', { decision: 'approve', workspaceId: 'w1' })).status,
    ).toBe(410)
  })

  it('never redirects to an unregistered address and requires PKCE S256', async () => {
    const h = harness()
    const client = (await (await h.register()).json()) as Json
    const foreign = await h.authorize(client.client_id, { redirect_uri: 'https://evil.test/cb' })
    expect(foreign.status).toBe(400)
    expect(foreign.headers.get('location')).toBeNull()

    const plain = await h.authorize(client.client_id, { code_challenge_method: 'plain' })
    const back = new URL(plain.headers.get('location')!)
    expect(back.origin + back.pathname).toBe(REDIRECT)
    expect(back.searchParams.get('error')).toBe('invalid_request')

    const otherResource = await h.authorize(client.client_id, {
      resource: 'https://api.aera.test/v1/other',
    })
    expect(new URL(otherResource.headers.get('location')!).searchParams.get('error')).toBe(
      'invalid_target',
    )
  })

  it('accepts only https redirect addresses (http only on loopback) and public clients', async () => {
    const h = harness()
    expect((await h.register({ redirect_uris: ['http://evil.test/cb'] })).status).toBe(400)
    expect((await h.register({ redirect_uris: ['http://127.0.0.1:33418/cb'] })).status).toBe(201)
    const secretClient = await h.register({ token_endpoint_auth_method: 'client_secret_post' })
    expect(((await secretClient.json()) as Json).error).toBe('invalid_client_metadata')
  })
})

describe('MCP OAuth configuration', () => {
  it('is off when unset, needs both URLs, and https with an origin-only issuer in production', () => {
    expect(loadMcpOAuthConfig({}, true)).toBeUndefined()
    expect(() => loadMcpOAuthConfig({ AERA_MCP_OAUTH_ISSUER: 'https://api.x' }, true)).toThrow(
      ConfigError,
    )
    expect(() =>
      loadMcpOAuthConfig(
        { AERA_MCP_OAUTH_ISSUER: 'http://api.x', AERA_MCP_OAUTH_CONSENT_URL: 'https://x/c' },
        true,
      ),
    ).toThrow(ConfigError)
    expect(() =>
      loadMcpOAuthConfig(
        { AERA_MCP_OAUTH_ISSUER: 'https://api.x/v1', AERA_MCP_OAUTH_CONSENT_URL: 'https://x/c' },
        true,
      ),
    ).toThrow(ConfigError)
    expect(
      loadMcpOAuthConfig(
        {
          AERA_MCP_OAUTH_ISSUER: 'https://api.aera-platform.ru/',
          AERA_MCP_OAUTH_CONSENT_URL: 'https://aera-platform.ru/connect-ai',
        },
        true,
      ),
    ).toEqual({
      issuer: 'https://api.aera-platform.ru',
      consentUrl: 'https://aera-platform.ru/connect-ai',
    })
  })
})
