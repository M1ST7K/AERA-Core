import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPostgresDb, migrateDatabaseUrl } from './index'

const DATABASE_URL = process.env['AERA_TEST_DATABASE_URL']
const MIGRATION = readFileSync(
  new URL('../migrations/0058_call_followup.sql', import.meta.url),
  'utf8',
)
/** The rollback written in the migration's header comment. */
const ROLLBACK = MIGRATION.split('\n')
  .filter((line) => line.startsWith('-- '))
  .join('\n')
  .split('Rollback:')[1]!
  .replace(/^-- ?/gm, '')

function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : ((result as { rows?: T[] }).rows ?? [])) as T[]
}

describe.skipIf(!DATABASE_URL)('0058 call follow-up (real PostgreSQL)', () => {
  let pg: ReturnType<typeof createPostgresDb>
  beforeAll(async () => {
    await migrateDatabaseUrl(DATABASE_URL!)
    pg = createPostgresDb(DATABASE_URL!)
  })
  afterAll(async () => {
    await pg?.close()
  })

  it('adds nullable columns, checks the hours, and rolls back and reapplies cleanly', async () => {
    const db = pg.db
    const ws = `ws_m58_${randomUUID().slice(0, 8)}`
    await db.execute(
      sql`insert into workspaces (id, name, base_currency, timezone, locale) values (${ws}, 'm', 'RUB', 'UTC', 'ru-RU')`,
    )
    const [row] = rowsOf<{ hours: number | null; phones: unknown }>(
      await db.execute(
        sql`select call_followup_hours as hours, call_followup_excluded_phones as phones from workspaces where id = ${ws}`,
      ),
    )
    expect(row).toEqual({ hours: null, phones: null })
    await db.execute(sql`update workspaces set call_followup_hours = 48 where id = ${ws}`)
    await expect(
      db.execute(sql`update workspaces set call_followup_hours = 0 where id = ${ws}`),
    ).rejects.toThrow()

    await db.execute(sql.raw(ROLLBACK))
    const gone = rowsOf<{ name: string }>(
      await db.execute(
        sql`select column_name as name from information_schema.columns where (table_name = 'workspaces' and column_name like 'call_followup%') or (table_name = 'sales_calls' and column_name = 'phone_key')`,
      ),
    )
    expect(gone).toEqual([])

    // Reapplying (and applying twice) is safe.
    await db.execute(sql.raw(MIGRATION))
    await db.execute(sql.raw(MIGRATION))
    const back = rowsOf<{ name: string }>(
      await db.execute(
        sql`select column_name as name from information_schema.columns where (table_name = 'workspaces' and column_name like 'call_followup%') or (table_name = 'sales_calls' and column_name = 'phone_key') order by 1`,
      ),
    )
    expect(back.map((r) => r.name)).toEqual([
      'call_followup_excluded_phones',
      'call_followup_hours',
      'phone_key',
    ])
  })
})
