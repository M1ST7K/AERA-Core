import { MemoryTenantStore } from '@aera/ingestion'
import type { Workspace, CrossConnectionLinkRule } from '@aera/domain'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (path: string) => readFileSync(path, 'utf8')

describe('tenant-bound source detail metadata queries', () => {
  it('requests only the selected connection audit, DQ, and outbound rules', () => {
    const routes = read('apps/api/src/sources.ts')
    expect(routes).toContain('repo.getConnectionAuditSummary(connection.id)')
    expect(routes).not.toContain("repo.listAudit({ targetType: 'connection', targetId: connection.id })")
    expect(routes).toContain('repo.listDataQualityIssues(connection.id)')
    expect(routes).toContain('repo.listLinkRules(connection.id)')
    // The workspace-wide audit feed must stay independent and still support no-arg queries.
    expect(routes).toContain('repo.listAuditPage([...SECURITY_ADMIN_AUDIT_ACTIONS], limit, offset)')
  })

  it('keeps unscoped repository callers backward compatible, scopes SQL by tenant plus target', () => {
    const api = read('packages/ingestion/src/repository.ts')
    const sql = read('packages/db/src/store.ts')
    expect(api).toMatch(/listAudit\(target\?: Pick<AuditEntry, 'targetType' \| 'targetId'>\)/)
    expect(api).toContain('listDataQualityIssues(connectionId?: string)')
    expect(api).toContain('listLinkRules(fromConnectionId?: string)')
    expect(sql).toMatch(/and\(\s*W\(s\.auditLog\)/) // audit-specific predicate must be layered over tenant isolation
    expect(sql).toContain('eq(s.auditLog.targetType, target.targetType)')
    expect(sql).toContain('eq(s.auditLog.targetId, target.targetId)')
    expect(sql).toContain('and(W(s.dataQualityIssues), eq(s.dataQualityIssues.connectionId, connectionId))')
    expect(sql).toContain('and(W(s.crossConnectionLinkRules), eq(s.crossConnectionLinkRules.fromConnectionId, fromConnectionId))')
    expect(sql).toContain("target === undefined")
    expect(sql).toContain("connectionId === undefined")
    expect(sql).toContain("fromConnectionId === undefined")
  })

  it('migration 0128 adds matching composite indexes without changing sensitive source tables', () => {
    const schema = read('packages/db/src/schema.ts')
    const migration = read('packages/db/migrations/0128_source_detail_scoped_indices.sql')
    for (const [name, table] of [
      ['audit_log_workspace_target_idx', 'audit_log'],
      ['data_quality_issues_ws_connection_idx', 'data_quality_issues'],
      ['cross_link_rules_workspace_from_idx', 'cross_connection_link_rules'],
    ]) {
      expect(schema).toContain(name)
      expect(migration).toContain('CREATE INDEX IF NOT EXISTS "' + name + '"')
      expect(migration).toContain('ON "' + table + '"')
    }
    expect(schema).toContain('t.workspaceId, t.targetType, t.targetId, t.at, t.id')
    expect(migration).toContain('"workspace_id", "target_type", "target_id", "at", "id"')
    expect(schema).toContain('t.workspaceId, t.connectionId')
    expect(schema).toContain('t.workspaceId, t.fromConnectionId')
    const journal = JSON.parse(read('packages/db/migrations/meta/_journal.json')) as {
      entries: Array<{ idx: number; tag: string; when: number }>
    }
    const current = journal.entries.at(-1)
    expect(current).toMatchObject({ idx: 128, tag: '0128_source_detail_scoped_indices' })
    expect(current!.when).toBeGreaterThan(journal.entries.at(-2)!.when)
    expect((migration.match(/--> statement-breakpoint/g) ?? []).length).toBe(2)
    expect(migration.match(/CREATE INDEX IF NOT EXISTS/g)).toHaveLength(3)
    expect(migration).not.toMatch(/DROP TABLE|ALTER TABLE|UPDATE /)
  })
})

describe('bounded connection audit summary SQL', () => {
  it('uses two tenant-scoped LIMIT 1 audit projections instead of fetching source history', () => {
    const sqlStore = read('packages/db/src/store.ts')
    const start = sqlStore.indexOf('async getConnectionAuditSummary(')
    const end = sqlStore.indexOf('async listAuditPage(', start)
    const projection = sqlStore.slice(start, end)
    expect(start).toBeGreaterThan(-1)
    expect(projection).toContain("eq(s.auditLog.targetType, 'connection')")
    expect(projection).toContain('eq(s.auditLog.targetId, connectionId)')
    expect(projection).toContain("eq(s.auditLog.action, 'connection_created')")
    expect(projection).toContain('jsonb_typeof(')
    expect(projection).toContain("= 'string'")
    expect(projection.match(/\.limit\(1\)/g)).toHaveLength(2)
    expect(projection).not.toContain('.select()')
    expect(projection).not.toContain('details: s.auditLog.details')
  })

})

describe('memory and SQL scoped-read parity', () => {
  it('summarizes earliest owner and latest string scopes with deterministic ties and tenant isolation', async () => {
    const store = new MemoryTenantStore()
    for (const id of ['ws_one', 'ws_two']) {
      await store.createWorkspace({
        id, name: id, baseCurrency: 'RUB', timezone: 'UTC', locale: 'ru',
        isDemo: true, entitlements: { businessSources: 3 },
      } as unknown as Workspace)
    }
    const one = await store.forWorkspace('ws_one')
    const two = await store.forWorkspace('ws_two')
    const add = async (
      repo: typeof one, id: string, actorId: string, action: 'connection_created' | 'credential_changed',
      targetId: string, at: string, details: Record<string, unknown>,
    ) => repo.appendAudit({ id, actorId, action, targetType: 'connection', targetId, at,
      details: details as unknown as Parameters<typeof repo.appendAudit>[0]['details'] })
    const t0 = '2026-11-20T10:00:00.000Z'
    const t1 = '2026-11-21T10:00:00.000Z'
    const t2 = '2026-11-22T10:00:00.000Z'
    await add(one, 'created_z', 'actor_z', 'connection_created', 'conn_a', t0, {})
    await add(one, 'created_a', 'actor_a', 'connection_created', 'conn_a', t0, { grantedScopes: 'old.read' })
    await add(one, 'scope_a', 'actor_b', 'credential_changed', 'conn_a', t1, { grantedScopes: 'read.items' })
    await add(one, 'scope_z', 'actor_c', 'credential_changed', 'conn_a', t1, { grantedScopes: 'read.orders' })
    await add(one, 'scope_invalid', 'actor_d', 'credential_changed', 'conn_a', t2, { grantedScopes: 123 })
    await add(one, 'created_b', 'actor_e', 'connection_created', 'conn_b', t0, {})
    await add(two, 'created_other', 'foreign_actor', 'connection_created', 'conn_a', t0,
      { grantedScopes: 'foreign.read' })
    expect(await one.getConnectionAuditSummary('conn_a'))
      .toEqual({ createdBy: 'actor_a', grantedScopes: 'read.orders' })
    expect(await one.getConnectionAuditSummary('conn_b'))
      .toEqual({ createdBy: 'actor_e', grantedScopes: null })
    expect(await one.getConnectionAuditSummary('missing'))
      .toEqual({ createdBy: null, grantedScopes: null })
    expect(await two.getConnectionAuditSummary('conn_a'))
      .toEqual({ createdBy: 'foreign_actor', grantedScopes: 'foreign.read' })
  })


  it('honors optional selectors without mixing sources or workspaces, and keeps no-arg callers intact', async () => {
    const store = new MemoryTenantStore()
    for (const id of ['ws_1', 'ws_2']) {
      await store.createWorkspace({
        id, name: id, baseCurrency: 'RUB', timezone: 'UTC', locale: 'ru',
        isDemo: true, entitlements: { businessSources: 3 },
      } as unknown as Workspace)
    }
    const first = await store.forWorkspace('ws_1')
    const second = await store.forWorkspace('ws_2')
    const at = '2026-11-21T10:00:00.000Z'
    for (const targetId of ['conn_a', 'conn_b']) {
      await first.appendAudit({
        id: 'aud_' + targetId, actorId: 'usr_1', action: 'connection_created',
        targetType: 'connection', targetId, at, details: {},
      })
      await first.upsertDataQualityIssue({
        section: 'sync_failures', code: 'RESOURCE_UNAVAILABLE', severity: 'high',
        connectionId: targetId, affectedMetrics: [], messageKey: 'dq.sync',
        messageParams: {}, recommendedActionKey: 'dq.grant',
      }, at)
      await first.saveLinkRule({
        id: 'rule_' + targetId, workspaceId: 'ws_1', fromConnectionId: targetId,
        field: 'reference', toConnectionId: 'target', toProviderEntityType: 'order', method: 'exact',
      } as unknown as CrossConnectionLinkRule)
    }
    await second.appendAudit({
      id: 'foreign', actorId: 'usr_2', action: 'connection_created',
      targetType: 'connection', targetId: 'conn_a', at, details: {},
    })

    expect((await first.listAudit()).map((entry) => entry.id)).toEqual(['aud_conn_a', 'aud_conn_b'])
    expect((await first.listAudit({ targetType: 'connection', targetId: 'conn_a' })).map((entry) => entry.id)).toEqual(['aud_conn_a'])
    expect(await first.listAudit({ targetType: 'connection', targetId: 'missing' })).toEqual([])
    expect((await first.listDataQualityIssues()).length).toBe(2)
    expect((await first.listDataQualityIssues('conn_a')).map((issue) => issue.connectionId)).toEqual(['conn_a'])
    expect(await first.listDataQualityIssues('missing')).toEqual([])
    expect((await first.listLinkRules()).length).toBe(2)
    expect((await first.listLinkRules('conn_b')).map((rule) => rule.id)).toEqual(['rule_conn_b'])
    expect(await first.listLinkRules('missing')).toEqual([])
    expect((await second.listAudit({ targetType: 'connection', targetId: 'conn_a' })).map((entry) => entry.id)).toEqual(['foreign'])
    expect(await second.listLinkRules('conn_a')).toEqual([])
    expect(await second.listDataQualityIssues('conn_a')).toEqual([])
  })
})



describe('admin audit feed projection and DB paging', () => {
  it('filters approved action codes and selects no details column', () => {
    const db = read('packages/db/src/store.ts')
    const src = read('apps/api/src/sources.ts')
    const memory = read('packages/ingestion/src/repository.ts')
    expect(db).toContain('inArray(s.auditLog.action, [...actions])')
    expect(db).toContain('and(W(s.auditLog), inArray(s.auditLog.action, [...actions]))')
    expect(db).toContain('orderBy(desc(s.auditLog.at), desc(s.auditLog.id))')
    expect(db).toContain('.limit(limit).offset(offset)')
    expect(db).toContain('id: s.auditLog.id')
    expect(db).toContain('at: s.auditLog.at')
    const projected = db.slice(db.indexOf('async listAuditPage('), db.indexOf('async saveSyncJob(', db.indexOf('async listAuditPage(')))
    expect(projected).not.toContain('details: s.auditLog.details')
    expect(src).toContain('const page = await repo.listAuditPage(')
    expect(memory).toContain('listAuditPage: async (actions, limit, offset)')
  })
})
