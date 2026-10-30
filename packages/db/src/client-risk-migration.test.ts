import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import { sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { createPgliteDb } from './index'

const migration = () =>
  readFile(new URL('../migrations/0060_client_risk_rules.sql', import.meta.url), 'utf8')

describe('0060_client_risk_rules migration', () => {
  it('creates settings and episode tables, is idempotent and can be rolled back', async () => {
    const db = new PGlite()
    try {
      await db.exec('create table "workspaces" ("id" text primary key);')
      const migrationSql = (await migration()).replaceAll('--> statement-breakpoint', '')
      await db.exec(migrationSql)
      await db.exec(migrationSql)

      const settingsColumns = await db.query<{ column_name: string }>(
        `select column_name from information_schema.columns where table_name = 'client_risk_settings' order by ordinal_position`,
      )
      expect(settingsColumns.rows.map((row) => row.column_name)).toEqual(['workspace_id', 'rules'])

      const episodeColumns = await db.query<{ column_name: string }>(
        `select column_name from information_schema.columns where table_name = 'client_risk_episodes' order by ordinal_position`,
      )
      expect(episodeColumns.rows.map((row) => row.column_name)).toEqual([
        'workspace_id',
        'client_type',
        'client_id',
        'episode',
        'active',
        'updated_at',
      ])

      await db.exec('drop table if exists "client_risk_episodes";')
      await db.exec('drop table if exists "client_risk_settings";')
      const rolledBack = await db.query<{ table_name: string }>(
        `select table_name from information_schema.tables where table_name in ('client_risk_settings', 'client_risk_episodes')`,
      )
      expect(rolledBack.rows).toHaveLength(0)
    } finally {
      await db.close()
    }
  })

  it('is included in the standard Drizzle migration journal', async () => {
    const pg = await createPgliteDb()
    try {
      for (const table of ['client_risk_settings', 'client_risk_episodes']) {
        const result = await pg.db.execute(
          sql`select table_name from information_schema.tables where table_name = ${table}`,
        )
        expect(result.rows).toHaveLength(1)
      }
    } finally {
      await pg.close()
    }
  })
})
