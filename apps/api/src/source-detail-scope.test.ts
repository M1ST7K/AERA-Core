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
    expect(routes).toContain('repo.listAudit()')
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
