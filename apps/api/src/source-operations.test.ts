import type { EgressPolicy } from '@aera/connector-rest'
import type { AuditEntry, Connection, SyncJob, WorkspacePermission } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import type { Env } from './http'
import { isSecurityAdminAuditAction, parsePageWindow, registerSourceRoutes } from './sources'

const connection = {
  id: 'conn_1',
  workspaceId: 'ws_1',
  health: { status: 'connected' },
} as unknown as Connection

function job(id: string, startedAt: string, state: SyncJob['state'] = 'succeeded'): SyncJob {
  return {
    id,
    workspaceId: 'ws_1',
    connectionId: connection.id,
    kind: 'incremental',
    state,
    cursor: null,
    recordsFetched: 12,
    recordsNormalized: 10,
    duplicates: 2,
    warnings: [],
    retryCount: 0,
    nextRetryAt: null,
    leaseExpiresAt: null,
    leaseOwner: null,
    startedAt,
    finishedAt: state === 'running' ? null : startedAt,
    durationMs: state === 'running' ? null : 100,
    errorCode: null,
  }
}

const audit = (
  id: string,
  action: AuditEntry['action'],
  at: string,
  details: AuditEntry['details'] = { secret: 'must-not-leak' },
): AuditEntry => ({
  id,
  workspaceId: 'ws_1',
  actorId: 'user_1',
  action,
  targetType: 'workspace',
  targetId: 'ws_1',
  at,
  details,
})

function appWith(reads: { jobs?: SyncJob[]; audit?: AuditEntry[] } = {}) {
  const permissions: WorkspacePermission[] = []
  const repo = {
    getConnection: async () => connection,
    listSyncJobs: async () => reads.jobs ?? [],
    listAudit: async () => reads.audit ?? [],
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

describe('Layer A operational read routes', () => {
  it('validates bounded pagination', () => {
    expect(parsePageWindow(undefined, undefined)).toEqual({ limit: 50, offset: 0 })
    expect(parsePageWindow('100', '25')).toEqual({ limit: 100, offset: 25 })
    expect(() => parsePageWindow('101', '0')).toThrow()
    expect(() => parsePageWindow('10', '-1')).toThrow()
  })

  it('recognizes only security/admin audit actions', () => {
    expect(isSecurityAdminAuditAction('role_changed')).toBe(true)
    expect(isSecurityAdminAuditAction('credential_changed')).toBe(true)
    expect(isSecurityAdminAuditAction('platform_permission_set_changed')).toBe(true)
    expect(isSecurityAdminAuditAction('manual_sync')).toBe(false)
    expect(isSecurityAdminAuditAction('sales_message_sent')).toBe(false)
  })

  it('keeps tied sync timestamps stable across page boundaries under integrations.read', async () => {
    const { app, permissions } = appWith({
      jobs: [
        job('job_old', '2026-11-01T10:00:00.000Z'),
        job('job_a', '2026-11-02T10:00:00.000Z'),
        job('job_b', '2026-11-02T10:00:00.000Z'),
      ],
    })
    const firstResponse = await app.request(
      '/workspaces/ws_1/connections/conn_1/jobs?limit=1&offset=0',
    )
    const secondResponse = await app.request(
      '/workspaces/ws_1/connections/conn_1/jobs?limit=1&offset=1',
    )
    expect(firstResponse.status).toBe(200)
    expect(secondResponse.status).toBe(200)
    const first = (await firstResponse.json()) as { items: Array<{ id: string }> }
    const second = (await secondResponse.json()) as { items: Array<{ id: string }> }
    expect(first.items.map((entry) => entry.id)).toEqual(['job_b'])
    expect(second.items.map((entry) => entry.id)).toEqual(['job_a'])
    expect(permissions).toEqual(['integrations.read', 'integrations.read'])
  })

  it('returns a safe recent security/admin feed under workspace.update', async () => {
    const { app, permissions } = appWith({
      audit: [
        audit('audit_sync', 'manual_sync', '2026-11-02T11:00:00.000Z'),
        audit('audit_role', 'role_changed', '2026-11-02T10:00:00.000Z'),
        audit(
          'audit_platform_permission',
          'platform_permission_set_changed',
          '2026-11-02T11:30:00.000Z',
        ),
        audit('audit_key', 'api_key.revoked', '2026-11-02T12:00:00.000Z'),
      ],
    })
    const response = await app.request('/workspaces/ws_1/audit?limit=10&offset=0')
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      items: Array<Record<string, unknown>>
      total: number
      limit: number
      offset: number
    }
    expect(body.total).toBe(3)
    expect(body.items.map((entry) => entry['id'])).toEqual([
      'audit_key',
      'audit_platform_permission',
      'audit_role',
    ])
    expect(body.items.every((entry) => !('details' in entry))).toBe(true)
    expect(permissions).toEqual(['workspace.update'])
  })
})
