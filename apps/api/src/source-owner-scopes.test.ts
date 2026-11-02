import type { EgressPolicy } from '@aera/connector-rest'
import {
  NO_CAPABILITIES,
  type AuditEntry,
  type Connection,
  type WorkspacePermission,
} from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import type { Env } from './http'
import { oauthGrantedScopes } from './oauth-generic'
import { registerSourceRoutes } from './sources'

const connection: Connection = {
  id: 'conn_1',
  workspaceId: 'ws_1',
  kind: 'business',
  position: 1,
  providerKey: 'test-provider',
  providerVersion: '1',
  displayName: 'Test source',
  accountDescriptor: 'account-1',
  category: 'other',
  capabilities: NO_CAPABILITIES,
  health: { status: 'healthy', errorCount: 0 },
  createdAt: '2026-11-01T09:00:00.000Z',
  config: {
    baseUrl: 'https://api.example.com',
    auth: { kind: 'oauth2' },
    resources: [],
  },
}

const audit = (
  id: string,
  actorId: string,
  action: AuditEntry['action'],
  at: string,
  details: AuditEntry['details'],
  targetId = connection.id,
): AuditEntry => ({
  id,
  workspaceId: 'ws_1',
  actorId,
  action,
  targetType: 'connection',
  targetId,
  at,
  details,
})

function detailApp(entries: AuditEntry[], currentConnection: Connection = connection) {
  const permissions: WorkspacePermission[] = []
  const repo = {
    getConnection: async () => currentConnection,
    listRecords: async () => [],
    listSyncJobs: async () => [],
    getMapping: async () => null,
    listMappingVersions: async () => [],
    listLinkRules: async () => [],
    listDataQualityIssues: async () => [],
    listAudit: async () => entries,
  } as unknown as WorkspaceRepository
  const app = new Hono<Env>()
  registerSourceRoutes(app, {
    runtime: {} as IntegrationRuntime,
    restEgress: {} as EgressPolicy,
    now: () => new Date('2026-11-02T12:00:00.000Z'),
    access: async (_context, permission = 'workspace.read') => {
      permissions.push(permission)
      return { repo, role: 'admin' }
    },
  })
  return { app, permissions }
}

describe('source owner and OAuth granted scopes', () => {
  it('uses provider-returned scope when present and requested scope when omitted', () => {
    expect(oauthGrantedScopes({}, 'crm.read crm.write crm.read')).toEqual(['crm.read', 'crm.write'])
    expect(oauthGrantedScopes({ scope: 'crm.read' }, 'crm.read crm.write')).toEqual(['crm.read'])
    expect(() => oauthGrantedScopes({ scope: ['crm.read'] }, 'crm.read')).toThrow()
  })

  it('keeps creator stable and returns only the latest scope-bearing credential metadata', async () => {
    const { app, permissions } = detailApp([
      audit('created', 'user_creator', 'connection_created', '2026-11-01T09:00:00.000Z', {
        providerKey: 'test-provider',
        grantedScopes: 'crm.read crm.write',
      }),
      audit('changed_old', 'user_admin', 'credential_changed', '2026-11-01T10:00:00.000Z', {
        grantedScopes: 'crm.read crm.write',
        secret: 'must-not-leak',
      }),
      audit('changed_latest', 'user_other', 'credential_changed', '2026-11-01T11:00:00.000Z', {
        grantedScopes: 'crm.read',
        secret: 'must-not-leak',
      }),
      audit(
        'other',
        'user_other',
        'credential_changed',
        '2026-11-01T12:00:00.000Z',
        { grantedScopes: 'other.scope' },
        'conn_other',
      ),
    ])
    const response = await app.request('/workspaces/ws_1/connections/conn_1')
    expect(response.status).toBe(200)
    const body = (await response.json()) as Record<string, unknown>
    expect(body['owner']).toEqual({ id: 'user_creator' })
    expect(body['grantedScopes']).toEqual(['crm.read'])
    expect((body['source'] as { authKind?: string } | undefined)?.authKind).toBe('oauth2')
    expect(JSON.stringify(body)).not.toContain('must-not-leak')
    expect(permissions).toEqual(['integrations.read'])
  })

  it('does not surface historical OAuth scopes when the current source auth is non-OAuth', async () => {
    const nonOAuth: Connection = {
      ...connection,
      config: {
        baseUrl: 'https://api.example.com',
        auth: { kind: 'bearer' },
        resources: [],
      },
    }
    const { app } = detailApp(
      [
        audit('created', 'user_creator', 'connection_created', '2026-11-01T09:00:00.000Z', {
          grantedScopes: 'crm.read crm.write',
        }),
      ],
      nonOAuth,
    )
    const response = await app.request('/workspaces/ws_1/connections/conn_1')
    expect(response.status).toBe(200)
    const body = (await response.json()) as { grantedScopes: string[] }
    expect(body.grantedScopes).toEqual([])
  })
})
