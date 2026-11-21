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
    // The paginated route must never load every job from the repository.
    listSyncJobs: async () => { throw new Error('Unbounded sync-job read is forbidden here') },
    listSyncJobsPage: async (connectionId: string, limit: number, offset: number) => {
      const jobs = (reads.jobs ?? []).filter((item) => item.connectionId === connectionId)
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id))
      return { jobs: jobs.slice(offset, offset + limit), total: jobs.length }
    },
    listAudit: async () => { throw new Error('Unbounded audit read is forbidden here') },
    listAuditPage: async (actions: readonly AuditEntry['action'][], limit: number, offset: number) => {
      const entries = (reads.audit ?? [])
        .filter((entry) => actions.includes(entry.action))
        .sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id))
      return {
        entries: entries.slice(offset, offset + limit).map(({ id, actorId, action, targetType, targetId, at }) =>
          ({ id, actorId, action, targetType, targetId, at })),
        total: entries.length,
      }
    },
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
    expect(() => parsePageWindow('10', '9007199254740992')).toThrow()
    expect(parsePageWindow('10', '9007199254740991')).toEqual({ limit: 10, offset: Number.MAX_SAFE_INTEGER })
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

  it('returns a small selected sync-job page with the full count and no full-history read', async () => {
    const jobs = Array.from({ length: 2501 }, (_, i) =>
      job('job_' + String(i).padStart(5, '0'), new Date(Date.parse('2026-11-02T00:00:00.000Z') + i * 1000).toISOString()))
    // A job from a different connection must not affect page totals or rows.
    jobs.push({ ...job('foreign', '2026-11-03T00:00:00.000Z'), connectionId: 'other_conn' })
    const { app, permissions } = appWith({ jobs })
    const response = await app.request('/workspaces/ws_1/connections/conn_1/jobs?limit=2&offset=2500')
    expect(response.status).toBe(200)
    const body = (await response.json()) as { items: Array<{ id: string }>; total: number; limit: number; offset: number }
    expect(body.items.map((row) => row.id)).toEqual(['job_00000'])
    expect(body.total).toBe(2501)
    expect(body.limit).toBe(2)
    expect(body.offset).toBe(2500)
    expect(permissions).toEqual(['integrations.read'])
  })

  it('paginates the approved security actions without disclosing audit JSON details', async () => {
    const security = Array.from({ length: 1250 }, (_, i) =>
      audit('security_' + String(i).padStart(4, '0'), 'role_changed',
        new Date(Date.parse('2026-11-01T00:00:00.000Z') + i * 1000).toISOString()))
    const ordinary = Array.from({ length: 1400 }, (_, i) =>
      audit('sync_' + i, 'manual_sync', '2026-11-04T00:00:00.000Z'))
    const { app, permissions } = appWith({ audit: [...security, ...ordinary] })
    const response = await app.request('/workspaces/ws_1/audit?limit=2&offset=1249')
    expect(response.status).toBe(200)
    const body = (await response.json()) as { items: Array<{ id: string; details?: unknown }>; total: number }
    expect(body.items.map((entry) => entry.id)).toEqual(['security_0000'])
    expect(body.total).toBe(1250)
    expect(body.items.every((entry) => !('details' in entry))).toBe(true)
    expect(permissions).toEqual(['workspace.update'])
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
