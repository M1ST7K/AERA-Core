import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPostgresDb, migrateDatabaseUrl } from './index'

const DATABASE_URL = process.env['AERA_TEST_DATABASE_URL']
const MIGRATION = readFileSync(
  new URL('../migrations/0059_client_risk_rules.sql', import.meta.url),
  'utf8',
)
const ROLLBACK = MIGRATION.split('Rollback:')[1]!.split('\n')[0]!

function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : ((result as { rows?: T[] }).rows ?? [])) as T[]
}

describe.skipIf(!DATABASE_URL)('0059 client risk rules (real PostgreSQL)', () => {
  let pg: ReturnType<typeof createPostgresDb>
  beforeAll(async () => {
    await migrateDatabaseUrl(DATABASE_URL!)
    pg = createPostgresDb(DATABASE_URL!)
  })
  afterAll(async () => {
    await pg?.close()
  })

  it('keeps the rules as JSON, rolls back and reapplies cleanly', async () => {
    const db = pg.db
    const ws = `ws_m59_${randomUUID().slice(0, 8)}`
    await db.execute(
      sql`insert into workspaces (id, name, base_currency, timezone, locale) values (${ws}, 'm', 'RUB', 'UTC', 'ru-RU')`,
    )
    await db.execute(
      sql`update workspaces set client_risk_rules = ${JSON.stringify({ silenceDays: 30, npsAtMost: null })}::jsonb where id = ${ws}`,
    )
    const [row] = rowsOf<{ rules: unknown }>(
      await db.execute(sql`select client_risk_rules as rules from workspaces where id = ${ws}`),
    )
    expect(row!.rules).toEqual({ silenceDays: 30, npsAtMost: null })

    await db.execute(sql.raw(ROLLBACK))
    const column = sql`select column_name from information_schema.columns where table_name = 'workspaces' and column_name = 'client_risk_rules'`
    expect(rowsOf(await db.execute(column))).toEqual([])
    await db.execute(sql.raw(MIGRATION))
    await db.execute(sql.raw(MIGRATION))
    expect(rowsOf(await db.execute(column))).toHaveLength(1)
  })
})
