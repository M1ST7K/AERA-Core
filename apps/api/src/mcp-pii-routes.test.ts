import { MemoryMcpPiiSettingsStore } from '@aera/db'
import { DEFAULT_MCP_PII_POLICY } from '@aera/domain'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { HttpError, type Env } from './http'
import { registerMcpPiiRoutes } from './mcp-pii-routes'

const audits: unknown[] = []

function app(role: 'owner' | 'member') {
  const hono = new Hono<Env>()
  hono.onError((error, c) =>
    error instanceof HttpError
      ? c.json({ code: error.code, fields: error.fields ?? null }, error.status)
      : c.json({ code: 'INTERNAL' }, 500),
  )
  registerMcpPiiRoutes(hono, {
    auth: { resolveAccess: async () => ({ userId: 'u1' }) } as never,
    store: {
      listMemberships: async () => [{ workspaceId: 'w1', role, status: 'active' }],
      forWorkspace: async () => ({
        getWorkspace: async () => ({ id: 'w1', status: 'active' }),
        appendAudit: async (entry: unknown) => {
          audits.push(entry)
        },
      }),
    } as never,
    pii: new MemoryMcpPiiSettingsStore(),
    now: () => new Date('2026-11-03T00:00:00.000Z'),
  })
  return hono
}

describe('MCP PII settings', () => {
  it('starts hidden and lets the owner open a field with an audit row', async () => {
    audits.length = 0
    const owner = app('owner')
    const listed = await owner.request('/workspaces/w1/mcp/pii', {
      headers: { authorization: 'Bearer t' },
    })
    expect(listed.status).toBe(200)
    expect(await listed.json()).toEqual({
      workspaceId: 'w1',
      source: 'default',
      fields: DEFAULT_MCP_PII_POLICY,
    })

    const saved = await owner.request('/workspaces/w1/mcp/pii', {
      method: 'PUT',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ fields: { email: 'mask', name: 'open' } }),
    })
    expect(saved.status).toBe(200)
    expect(await saved.json()).toMatchObject({
      source: 'workspace',
      fields: { email: 'mask', name: 'open', phone: 'hidden' },
    })
    expect(audits.at(-1)).toMatchObject({
      action: 'mcp.pii_settings_changed',
      details: { email: 'mask', name: 'open', phone: 'hidden' },
    })

    expect(
      (
        await app('member').request('/workspaces/w1/mcp/pii', {
          method: 'PUT',
          headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
          body: JSON.stringify({ fields: { email: 'open' } }),
        })
      ).status,
    ).toBe(403)
  })
})
