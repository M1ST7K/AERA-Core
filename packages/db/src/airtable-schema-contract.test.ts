import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core'
import { airtablePendingSelections, airtableRequestBudgets } from './schema'

describe('Airtable migration 0086/0087 schema contract', () => {
  it('keeps the consent hash constraint independent from the global budget declaration', () => {
    const selection = getTableConfig(airtablePendingSelections)
    const budget = getTableConfig(airtableRequestBudgets)
    expect(selection.name).toBe('airtable_pending_selections')
    expect(budget.name).toBe('airtable_request_budgets')
    expect(budget.columns.map((column) => column.name)).toEqual([
      'base_id',
      'next_at',
      'blocked_until',
      'last_started_at',
    ])

    const hash = selection.checks.find((item) => item.name === 'airtable_pending_selections_hash')
    expect(hash).toBeDefined()
    const hashSql = new PgDialect().sqlToQuery(hash!.value).sql
    expect(hashSql).toContain("'^[a-f0-9]{64}$'")
    expect(hashSql).not.toContain('export const')
    expect(hashSql).not.toContain('airtable_request_budgets')
    expect(selection.checks.map((item) => item.name)).toContain(
      'airtable_pending_selections_lease_pair',
    )
  })

  it('provides a separate Drizzle migration statement for the table and the index', () => {
    const migration = readFileSync(
      new URL('../migrations/0087_airtable_oauth_selection.sql', import.meta.url),
      'utf8',
    )
    const statements = migration.split(/^--> statement-breakpoint\s*$/m)
    expect(statements).toHaveLength(2)
    expect(statements[0]).toMatch(/CREATE TABLE "airtable_pending_selections"/)
    expect(statements[1]).toMatch(/CREATE INDEX "airtable_pending_selections_expires_idx"/)
    expect(statements[0]).toContain('^[a-f0-9]{64}$')
  })
})
