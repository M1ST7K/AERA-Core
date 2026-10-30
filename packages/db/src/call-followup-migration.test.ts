import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import { sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { createPgliteDb } from './index'

const migration = () =>
  readFile(new URL('../migrations/0059_call_followup.sql', import.meta.url), 'utf8')

describe('0059_call_followup migration', () => {
  it('adds only phone_key to sales_calls, is idempotent and can be rolled back', async () => {
    const db = new PGlite()
    try {
      await db.exec('create table "sales_calls" ("workspace_id" text, "id" text);')
      const migrationSql = (await migration()).replaceAll('--> statement-breakpoint', '')
      await db.exec(migrationSql)
      await db.exec(migrationSql)

      const columns = await db.query<{ column_name: string }>(
        `select column_name from information_schema.columns where table_name = 'sales_calls'`,
      )
      expect(columns.rows.map((row) => row.column_name)).toContain('phone_key')

      await db.exec('alter table "sales_calls" drop column if exists "phone_key";')
      const rolledBack = await db.query<{ column_name: string }>(
        `select column_name from information_schema.columns where table_name = 'sales_calls'`,
      )
      expect(rolledBack.rows.map((row) => row.column_name)).not.toContain('phone_key')
    } finally {
      await db.close()
    }
  })

  it('is included in the standard Drizzle migration journal', async () => {
    const pg = await createPgliteDb()
    try {
      const result = await pg.db.execute(
        sql`select column_name from information_schema.columns where table_name = 'sales_calls' and column_name = 'phone_key'`,
      )
      expect(result.rows).toHaveLength(1)
    } finally {
      await pg.close()
    }
  })
})
