import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPostgresDb, migrateDatabaseUrl } from './index'

const DATABASE_URL = process.env['AERA_TEST_DATABASE_URL']
const MIGRATION = readFileSync(
  new URL('../migrations/0061_call_analysis_telephony.sql', import.meta.url),
  'utf8',
)
/** The rollback statements written in the migration's header. */
const ROLLBACK = MIGRATION.split('\n')
  .filter((line) => line.startsWith('--   '))
  .map((line) => line.slice(5))
  .join('\n')

function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : ((result as { rows?: T[] }).rows ?? [])) as T[]
}

describe.skipIf(!DATABASE_URL)('0061 call analysis from telephony (real PostgreSQL)', () => {
  let pg: ReturnType<typeof createPostgresDb>
  beforeAll(async () => {
    await migrateDatabaseUrl(DATABASE_URL!)
    pg = createPostgresDb(DATABASE_URL!)
  })
  afterAll(async () => {
    await pg?.close()
  })

  it('accepts pending links only with a URL, and rolls back and reapplies cleanly', async () => {
    const db = pg.db
    const ws = `ws_m61_${randomUUID().slice(0, 8)}`
    const user = `user_m61_${randomUUID().slice(0, 8)}`
    await db.execute(
      sql`insert into workspaces (id, name, base_currency, timezone, locale) values (${ws}, 'm', 'RUB', 'UTC', 'ru-RU')`,
    )
    await db.execute(
      sql`insert into users (id, email, display_name, created_at) values (${user}, ${`${user}@aera.invalid`}, 'u', now())`,
    )
    const pending = (id: string, url: string | null) =>
      db.execute(
        sql`insert into call_analysis_jobs (id, workspace_id, owner_user_id, external_call_id, recording_url, file_name, mime_type, state, legal_basis, notice_confirmed_at, retention_days, delete_after) values (${id}, ${ws}, ${user}, ${id}, ${url}, 'r', 'application/octet-stream', 'recording_pending', 'consent', now(), 30, now() + interval '30 days')`,
      )
    await pending(`${ws}_ok`, 'https://pbx.example/r.mp3')
    await expect(pending(`${ws}_no_url`, null)).rejects.toThrow()
    await expect(
      db.execute(
        sql`insert into call_analysis_jobs (id, workspace_id, owner_user_id, external_call_id, file_name, mime_type, state, legal_basis, notice_confirmed_at, retention_days, delete_after) values (${`${ws}_bad`}, ${ws}, ${user}, 'bad', 'r', 'audio/mpeg', 'recording_available', 'consent', now(), 30, now())`,
      ),
    ).rejects.toThrow()

    await db.execute(sql.raw(ROLLBACK))
    const columns = sql`select column_name from information_schema.columns where (table_name = 'call_analysis_jobs' and column_name in ('recording_url', 'deal_id')) or (table_name = 'sales_telephony_configs' and column_name = 'recording_analysis')`
    expect(rowsOf(await db.execute(columns))).toEqual([])
    const left = rowsOf<{ n: string | number }>(
      await db.execute(
        sql`select count(*) as n from call_analysis_jobs where workspace_id = ${ws}`,
      ),
    )
    expect(Number(left[0]!.n)).toBe(0)

    await db.execute(sql.raw(MIGRATION))
    await db.execute(sql.raw(MIGRATION))
    expect(rowsOf(await db.execute(columns))).toHaveLength(3)
  })
})
