import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import { sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { createPgliteDb } from './index'

const migration = () =>
  readFile(new URL('../migrations/0063_cac_channel_plans.sql', import.meta.url), 'utf8')

describe('0063_cac_channel_plans migration', () => {
  it('adds an object-only plan map, is idempotent and can be rolled back', async () => {
    const db = new PGlite()
    try {
      await db.exec('create table "workspaces" ("id" text primary key);')
      const migrationSql = (await migration()).replaceAll('--> statement-breakpoint', '')
      await db.exec(migrationSql)
      await db.exec(`insert into "workspaces" ("id") values ('ws_test');`)

      const initial = await db.query<{ cac_channel_plans: Record<string, number> }>(
        `select "cac_channel_plans" from "workspaces" where "id" = 'ws_test'`,
      )
      expect(initial.rows[0]?.cac_channel_plans).toEqual({})

      await db.exec(
        `update "workspaces" set "cac_channel_plans" = '{"google:paid":12000,"vk:cpc":9000}'::jsonb where "id" = 'ws_test';`,
      )
      await expect(
        db.exec(
          `update "workspaces" set "cac_channel_plans" = '[12000]'::jsonb where "id" = 'ws_test';`,
        ),
      ).rejects.toThrow()

      // A second deploy/migration pass must not erase the already stored plan map.
      await db.exec(migrationSql)
      const repeated = await db.query<{ cac_channel_plans: Record<string, number> }>(
        `select "cac_channel_plans" from "workspaces" where "id" = 'ws_test'`,
      )
      expect(repeated.rows[0]?.cac_channel_plans).toEqual({
        'google:paid': 12000,
        'vk:cpc': 9000,
      })

      await db.exec('alter table "workspaces" drop column if exists "cac_channel_plans";')
      const columns = await db.query<{ column_name: string }>(
        `select column_name from information_schema.columns where table_name = 'workspaces'`,
      )
      expect(columns.rows.map((row) => row.column_name)).not.toContain('cac_channel_plans')
    } finally {
      await db.close()
    }
  })

  it('is included in the standard Drizzle migration journal', async () => {
    const pg = await createPgliteDb()
    try {
      const result = await pg.db.execute(
        sql`select column_name from information_schema.columns where table_name = 'workspaces' and column_name = 'cac_channel_plans'`,
      )
      expect(result.rows).toHaveLength(1)
    } finally {
      await pg.close()
    }
  })
})
