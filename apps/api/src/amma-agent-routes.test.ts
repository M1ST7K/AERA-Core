import { describe, expect, it } from 'vitest'
import type { AmoRequest, AmoResponse } from '@aera/connector-amocrm'
import { MemoryWorkspaceApiKeyStore } from '@aera/db'
import type { TenantStore } from '@aera/ingestion'
import { Hono } from 'hono'
import { registerAmmaAgentRoutes } from './amma-agent-routes'
import { WorkspaceApiKeyService } from './api-keys'
import { HttpError, type Env } from './http'

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const AGENT_ID = '0b4f1c1e-5a8e-4f53-9d1e-2b8f6a0c9e11'
const MCP_URL = 'https://api.aera-platform.ru/v1/mcp'

function harness(reply: (request: AmoRequest) => AmoResponse, role: 'owner' | 'member' = 'owner') {
  const requests: AmoRequest[] = []
  const audits: Json[] = []
  const keys = new WorkspaceApiKeyService(new MemoryWorkspaceApiKeyStore())
  const repo = {
    getWorkspace: async () => ({ id: 'w1', status: 'active' }),
    appendAudit: async (event: Json) => void audits.push(event),
  }
  const store = {
    listMemberships: async () => [{ workspaceId: 'w1', role, status: 'active' }],
    forWorkspace: async (id: string) => {
      if (id !== 'w1') throw new Error('wrong workspace')
      return repo
    },
  } as unknown as TenantStore
  const app = new Hono<Env>().basePath('/v1')
  app.onError((error, c) =>
    error instanceof HttpError
      ? c.json({ error: { code: error.code, fields: error.fields } }, error.status as 400)
      : c.json({ error: 'x' }, 500),
  )
  registerAmmaAgentRoutes(app, {
    auth: { resolveAccess: async () => ({ userId: 'u1' }) } as never,
    store,
    keys,
    mcpUrl: MCP_URL,
    transport: async (request) => {
      requests.push(request)
      return reply(request)
    },
  })
  const call = (method: 'POST' | 'DELETE', path: string, body: Json) =>
    app.request(`/v1/workspaces/w1/integrations/amocrm/amma-agent${path}`, {
      method,
      headers: { authorization: 'Bearer session', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  return { call, requests, audits, keys }
}

const created = (request: AmoRequest): AmoResponse => {
  const [agent] = JSON.parse(request.body ?? '[]') as Json[]
  return {
    status: 201,
    headers: {},
    body: {
      _total_items: 1,
      _embedded: {
        agents: [
          {
            id: AGENT_ID,
            name: agent?.name,
            is_active: true,
            mcp: { url: agent?.mcp.url, transport: agent?.mcp.transport, has_headers: true },
          },
        ],
      },
    },
  }
}

describe('amoCRM Amma agent', () => {
  it('registers AERA MCP with a dedicated read-only key and never returns or keeps secrets', async () => {
    const { call, requests, audits, keys } = harness(created)
    const response = await call('POST', '', {
      address: 'https://shop.amocrm.ru',
      accessToken: 'amo-token',
    })
    expect(response.status).toBe(201)
    const body = (await response.json()) as Json
    expect(body.agent).toEqual({
      id: AGENT_ID,
      name: 'AERA',
      isActive: true,
      mcp: { url: MCP_URL, transport: 'streamable-http' },
    })
    expect(body.apiKey.scopes).toEqual(['metrics.read', 'funnel.read', 'signals.read'])

    const [request] = requests
    expect(request?.url).toBe('https://shop.amocrm.ru/api/v4/amma/agents')
    expect(request?.method).toBe('POST')
    expect(request?.headers['Authorization']).toBe('Bearer amo-token')
    const [agent] = JSON.parse(request?.body ?? '[]') as Json[]
    expect(agent?.mcp.url).toBe(MCP_URL)
    expect(agent?.mcp.transport).toBe('streamable-http')
    const secret = String(agent?.mcp.headers.Authorization).replace('Bearer ', '')
    expect(await keys.authenticate(secret)).not.toBeNull()
    expect(JSON.stringify(body)).not.toContain(secret)
    expect(Object.keys(agent?.mcp.headers ?? {})).toEqual(['Authorization'])

    expect(audits.map((event) => event.action)).toEqual(['crm_agent.created'])
    expect(JSON.stringify(audits)).not.toContain('amo-token')
    expect(JSON.stringify(audits)).not.toContain(secret)
  })

  it.each([
    [403, 'AMMA_SCOPE_MISSING', 409],
    [402, 'AMMA_UNAVAILABLE', 409],
    [401, 'AMMA_AUTH_FAILED', 422],
    [503, 'AMMA_PROVIDER_UNAVAILABLE', 502],
  ])(
    'fails closed on amoCRM %i: %s, and the new key is revoked',
    async (status, code, httpStatus) => {
      const { call, requests, audits, keys } = harness(() => ({ status, headers: {}, body: null }))
      const response = await call('POST', '', {
        address: 'shop.amocrm.ru',
        accessToken: 'amo-token',
      })
      expect(response.status).toBe(httpStatus)
      expect(((await response.json()) as Json).error.code).toBe(code)
      const [agent] = JSON.parse(requests[0]?.body ?? '[]') as Json[]
      const secret = String(agent?.mcp.headers.Authorization).replace('Bearer ', '')
      expect(await keys.authenticate(secret)).toBeNull()
      expect(audits.map((event) => [event.action, event.details.code])).toEqual([
        ['crm_agent.failed', code],
      ])
    },
  )

  it('passes amoCRM validation codes through without provider text', async () => {
    const { call } = harness(() => ({
      status: 400,
      headers: {},
      body: {
        title: 'Bad',
        detail: 'secret detail',
        'validation-errors': [
          { request_id: '0', errors: [{ code: 'Url', path: 'mcp.url', detail: 'leak' }] },
        ],
      },
    }))
    const response = await call('POST', '', { address: 'shop.amocrm.ru', accessToken: 'amo-token' })
    expect(response.status).toBe(422)
    const body = (await response.json()) as Json
    expect(body.error).toEqual({ code: 'AMMA_REJECTED', fields: { 'mcp.url': 'Url' } })
  })

  it('only owners and admins connect, and only amoCRM hosts are contacted', async () => {
    const member = harness(created, 'member')
    expect(
      (await member.call('POST', '', { address: 'shop.amocrm.ru', accessToken: 't' })).status,
    ).toBe(403)
    expect(member.requests).toHaveLength(0)
    const owner = harness(created)
    const evil = await owner.call('POST', '', {
      address: 'https://evil.example.com',
      accessToken: 't',
    })
    expect(evil.status).toBe(422)
    expect(owner.requests).toHaveLength(0)
  })

  it('disconnect revokes the key first, then deletes the agent in amoCRM', async () => {
    const { call, requests, keys } = harness((request) =>
      request.method === 'DELETE' ? { status: 204, headers: {}, body: null } : created(request),
    )
    const body = (await (
      await call('POST', '', { address: 'shop.amocrm.ru', accessToken: 't' })
    ).json()) as Json
    const [agent] = JSON.parse(requests[0]?.body ?? '[]') as Json[]
    const secret = String(agent?.mcp.headers.Authorization).replace('Bearer ', '')
    const removed = await call('DELETE', `/${AGENT_ID}`, {
      address: 'shop.amocrm.ru',
      accessToken: 't',
      keyId: body.apiKey.id,
    })
    expect(await removed.json()).toEqual({ keyRevoked: true, agentRemoved: true })
    expect(requests[1]?.url).toBe(`https://shop.amocrm.ru/api/v4/amma/agents/${AGENT_ID}`)
    expect(await keys.authenticate(secret)).toBeNull()
  })

  it('disconnect still revokes the key when amoCRM refuses', async () => {
    const { call, keys, requests } = harness((request) =>
      request.method === 'DELETE' ? { status: 402, headers: {}, body: null } : created(request),
    )
    const body = (await (
      await call('POST', '', { address: 'shop.amocrm.ru', accessToken: 't' })
    ).json()) as Json
    const [agent] = JSON.parse(requests[0]?.body ?? '[]') as Json[]
    const secret = String(agent?.mcp.headers.Authorization).replace('Bearer ', '')
    const removed = await call('DELETE', `/${AGENT_ID}`, {
      address: 'shop.amocrm.ru',
      accessToken: 't',
      keyId: body.apiKey.id,
    })
    expect(await removed.json()).toEqual({ keyRevoked: true, agentRemoved: false })
    expect(await keys.authenticate(secret)).toBeNull()
  })
})

describe('published CRM agent contract', () => {
  it('matches the code', async () => {
    const { readFileSync } = await import('node:fs')
    const { AMMA_AGENT_SCOPES } = await import('./amma-agent-routes')
    const { AMMA_AGENT_LIMITS, AMMA_RESERVED_HEADERS } = await import('@aera/connector-amocrm')
    const contract = JSON.parse(
      readFileSync(
        new URL('../../../docs/integrations/crm-ai-agents.contract.json', import.meta.url),
        'utf8',
      ),
    ) as Json
    expect(contract.amma.aera.connect.keyScopes).toEqual([...AMMA_AGENT_SCOPES])
    expect(contract.amma.provider.limits).toEqual(AMMA_AGENT_LIMITS)
    expect(
      contract.amma.provider.reservedHeaders.map((name: string) => name.toLowerCase()),
    ).toEqual([...AMMA_RESERVED_HEADERS])
    expect(contract.mcp.writeTools).toEqual([])
    expect(JSON.stringify(contract)).not.toMatch(/aera_live_[A-Za-z0-9_-]{12,}/)
  })
})
