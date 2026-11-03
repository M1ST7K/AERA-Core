import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPostgresDb, migrateDatabaseUrl } from './index'

const DATABASE_URL = process.env['AERA_TEST_DATABASE_URL']
const MIGRATION = readFileSync(
  new URL('../migrations/0066_empty_call_jobs.sql', import.meta.url),
  'utf8',
)
const ROLLBACK = MIGRATION.split('\n')
  .filter((line) => line.startsWith('--   '))
  .map((line) => line.slice(5))
  .join('\n')

function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : ((result as { rows?: T[] }).rows ?? [])) as T[]
}

describe.skipIf(!DATABASE_URL)('0066 empty call jobs (real PostgreSQL)', () => {
  let pg: ReturnType<typeof createPostgresDb>
  beforeAll(async () => {
    await migrateDatabaseUrl(DATABASE_URL!)
    pg = createPostgresDb(DATABASE_URL!)
  })
  afterAll(async () => {
    await pg?.close()
  })

  it('accepts empty jobs without a recording and rejects a made-up empty reason', async () => {
    const db = pg.db
    const ws = `ws_m66_${randomUUID().slice(0, 8)}`
    const user = `user_m66_${randomUUID().slice(0, 8)}`
    await db.execute(
      sql`insert into workspaces (id, name, base_currency, timezone, locale) values (${ws}, 'm', 'RUB', 'UTC', 'ru-RU')`,
    )
    await db.execute(
      sql`insert into users (id, email, display_name, created_at) values (${user}, ${`${user}@aera.invalid`}, 'u', now())`,
    )
    await db.execute(
      sql`insert into call_analysis_jobs (id, workspace_id, owner_user_id, external_call_id, file_name, mime_type, state, legal_basis, notice_confirmed_at, retention_days, delete_after, empty_reason, reported_duration_ms, telephony_outcome, completed_at) values (${`${ws}_empty`}, ${ws}, ${user}, 'empty-1', 'r', 'application/octet-stream', 'empty', 'consent', now(), 30, now() + interval '30 days', 'voicemail', 12000, 'voicemail', now())`,
    )
    await expect(
      db.execute(
        sql`insert into call_analysis_jobs (id, workspace_id, owner_user_id, external_call_id, file_name, mime_type, state, legal_basis, notice_confirmed_at, retention_days, delete_after, empty_reason) values (${`${ws}_bad`}, ${ws}, ${user}, 'empty-bad', 'r', 'application/octet-stream', 'empty', 'consent', now(), 30, now() + interval '30 days', 'silence')`,
      ),
    ).rejects.toThrow()

    await db.execute(sql.raw(ROLLBACK))
    const columns = sql`select column_name from information_schema.columns where table_name = 'call_analysis_jobs' and column_name in ('empty_reason', 'reported_duration_ms', 'telephony_outcome')`
    expect(rowsOf(await db.execute(columns))).toEqual([])

    await db.execute(sql.raw(MIGRATION))
    await db.execute(sql.raw(MIGRATION))
    expect(rowsOf(await db.execute(columns))).toHaveLength(3)
  })
})
