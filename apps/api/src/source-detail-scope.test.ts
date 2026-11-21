import { MemoryTenantStore } from '@aera/ingestion'
import type { Workspace, CrossConnectionLinkRule } from '@aera/domain'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (path: string) => readFileSync(path, 'utf8')

describe('tenant-bound source detail metadata queries', () => {
  it('requests only the selected connection audit, DQ, and outbound rules', () => {
    const routes = read('apps/api/src/sources.ts')
    expect(routes).toContain("repo.listAudit({ targetType: 'connection', targetId: connection.id })")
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
    expect(schema).toContain('t.workspaceId, t.targetType, t.targetId, t.at')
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

describe('memory and SQL scoped-read parity', () => {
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
