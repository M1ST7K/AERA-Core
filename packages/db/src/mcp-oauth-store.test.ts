import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import { afterEach, describe, expect, it } from 'vitest'
import { createPgliteDb } from './index'
import {
  DrizzleMcpOAuthStore,
  MemoryMcpOAuthStore,
  type McpOAuthAuthorization,
  type McpOAuthGrant,
  type McpOAuthStore,
} from './mcp-oauth-store'
import * as s from './schema'

const migration = () =>
  readFile(new URL('../migrations/0069_mcp_oauth.sql', import.meta.url), 'utf8')

const request: McpOAuthAuthorization = {
  id: 'req_aaaaaaaaaaaaaaaaaaaaaaaa',
  clientId: 'mcp_client',
  redirectUri: 'https://chatgpt.com/connector/oauth/cb',
  state: 's1',
  codeChallenge: 'c'.repeat(43),
  requestedScopes: ['metrics.read', 'funnel.read'],
  resource: null,
  createdAt: '2026-11-04T10:00:00.000Z',
  expiresAt: '2026-11-04T10:10:00.000Z',
  decision: null,
  decidedAt: null,
  userId: null,
  workspaceId: null,
  scopes: null,
  codeDigest: null,
  codeExpiresAt: null,
  codeUsedAt: null,
  grantId: null,
}

const grant: McpOAuthGrant = {
  id: '00000000-0000-4000-8000-000000000001',
  clientId: 'mcp_client',
  workspaceId: 'ws_a',
  userId: 'u1',
  scopes: ['metrics.read'],
  resource: null,
  accessDigest: 'a1',
  accessExpiresAt: '2026-11-04T11:00:00.000Z',
  refreshDigest: 'r1',
  refreshExpiresAt: '2026-12-04T10:00:00.000Z',
  createdAt: '2026-11-04T10:00:00.000Z',
  lastUsedAt: null,
  revokedAt: null,
}

let close: (() => Promise<void>) | undefined
afterEach(async () => {
  await close?.()
  close = undefined
})

async function stores(): Promise<Array<[string, McpOAuthStore]>> {
  const pg = await createPgliteDb()
  close = pg.close
  await pg.db.insert(s.workspaces).values({
    id: 'ws_a',
    name: 'ws_a',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru',
    isDemo: false,
  })
  return [
    ['memory', new MemoryMcpOAuthStore()],
    ['postgres', new DrizzleMcpOAuthStore(pg.db as never)],
  ]
}

describe('0069_mcp_oauth migration', () => {
  it('is idempotent and rolls back cleanly', async () => {
    const db = new PGlite()
    try {
      await db.exec('create table "workspaces" ("id" text primary key);')
      const migrationSql = (await migration()).replaceAll('--> statement-breakpoint', '')
      await db.exec(migrationSql)
      await db.exec(migrationSql)
      await db.exec(
        'drop table if exists "mcp_oauth_refresh_history"; drop table if exists "mcp_oauth_grants"; drop table if exists "mcp_oauth_authorizations"; drop table if exists "mcp_oauth_clients";',
      )
      const left = await db.query(
        `select table_name from information_schema.tables where table_name like 'mcp_oauth_%'`,
      )
      expect(left.rows).toHaveLength(0)
    } finally {
      await db.close()
    }
  })
})

describe('MCP OAuth store parity', () => {
  it('decides once, consumes a code once, rotates and detects refresh reuse', async () => {
    for (const [name, store] of await stores()) {
      await store.insertClient({
        id: 'mcp_client',
        name: 'ChatGPT',
        redirectUris: [request.redirectUri],
        createdAt: request.createdAt,
      })
      expect((await store.getClient('mcp_client'))?.redirectUris, name).toEqual([
        request.redirectUri,
      ])
      await store.insertAuthorization(request)

      // Too late: the request expired before the decision.
      expect(
        await store.decideAuthorization(request.id, {
          decision: 'denied',
          decidedAt: '2026-11-04T10:11:00.000Z',
          userId: 'u1',
        }),
        name,
      ).toBe(false)
      const approved = {
        decision: 'approved' as const,
        decidedAt: '2026-11-04T10:01:00.000Z',
        userId: 'u1',
        workspaceId: 'ws_a',
        scopes: ['metrics.read' as const],
        codeDigest: 'code1',
        codeExpiresAt: '2026-11-04T10:06:00.000Z',
      }
      expect(await store.decideAuthorization(request.id, approved), name).toBe(true)
      expect(await store.decideAuthorization(request.id, approved), name).toBe(false)
      expect((await store.findAuthorizationByCode('code1'))?.workspaceId, name).toBe('ws_a')
      expect(
        await store.consumeCodeIssuingGrant(request.id, '2026-11-04T10:02:00.000Z', grant),
        name,
      ).toBe(true)
      expect(
        await store.consumeCodeIssuingGrant(request.id, '2026-11-04T10:02:01.000Z', {
          ...grant,
          id: 'other-grant',
          accessDigest: 'ax',
          refreshDigest: 'rx',
        }),
        name,
      ).toBe(false)
      expect((await store.findAuthorizationByCode('code1'))?.grantId, name).toBe(grant.id)
      expect((await store.findActiveGrantByAccess('a1', '2026-11-04T10:30:00.000Z'))?.id).toBe(
        grant.id,
      )
      expect(await store.findActiveGrantByAccess('a1', '2026-11-04T11:00:00.000Z'), name).toBeNull()
      expect(
        await store.rotateGrant(
          grant.id,
          'r1',
          {
            accessDigest: 'a2',
            accessExpiresAt: '2026-11-04T12:00:00.000Z',
            refreshDigest: 'r2',
            refreshExpiresAt: '2026-12-04T11:00:00.000Z',
            scopes: ['metrics.read'],
          },
          '2026-11-04T11:00:00.000Z',
        ),
        name,
      ).toBe(true)
      expect((await store.findGrantByRefresh('r1'))?.current, name).toBe(false)
      expect((await store.findGrantByRefresh('r2'))?.current, name).toBe(true)
      expect(
        await store.rotateGrant(
          grant.id,
          'r1',
          {
            accessDigest: 'a3',
            accessExpiresAt: '2026-11-04T12:00:00.000Z',
            refreshDigest: 'r3',
            refreshExpiresAt: '2026-12-04T11:00:00.000Z',
            scopes: ['metrics.read'],
          },
          '2026-11-04T11:00:01.000Z',
        ),
        name,
      ).toBe(false)
      // A second rotation keeps both earlier tokens recognisable as reuse.
      expect(
        await store.rotateGrant(
          grant.id,
          'r2',
          {
            accessDigest: 'a3',
            accessExpiresAt: '2026-11-04T13:00:00.000Z',
            refreshDigest: 'r3',
            refreshExpiresAt: '2026-12-04T12:00:00.000Z',
            scopes: ['metrics.read'],
          },
          '2026-11-04T12:00:00.000Z',
        ),
        name,
      ).toBe(true)
      expect(await store.findGrantByRefresh('r1'), name).toMatchObject({ current: false })
      expect(await store.findGrantByRefresh('r2'), name).toMatchObject({ current: false })
      expect((await store.findGrantByRefresh('r3'))?.current, name).toBe(true)
      expect(await store.findGrantByRefresh('nope'), name).toBeNull()

      await store.touchGrant(grant.id, '2026-11-04T10:40:00.000Z')
      expect(await store.listActiveGrants('ws_a'), name).toEqual([
        {
          id: grant.id,
          clientId: 'mcp_client',
          clientName: 'ChatGPT',
          workspaceId: 'ws_a',
          userId: 'u1',
          scopes: ['metrics.read'],
          createdAt: grant.createdAt,
          lastUsedAt: '2026-11-04T10:40:00.000Z',
        },
      ])
      expect(await store.revokeWorkspaceGrant('ws_other', grant.id, grant.createdAt), name).toBe(
        false,
      )
      expect(await store.revokeWorkspaceGrant('ws_a', grant.id, grant.createdAt), name).toBe(true)
      expect(await store.listActiveGrants('ws_a'), name).toEqual([])
      expect(await store.findActiveGrantByAccess('a2', '2026-11-04T10:30:00.000Z'), name).toBeNull()
    }
  })
})
