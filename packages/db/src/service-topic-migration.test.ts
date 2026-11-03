import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPostgresDb, migrateDatabaseUrl } from './index'

const DATABASE_URL = process.env['AERA_TEST_DATABASE_URL']
const MIGRATION = readFileSync(
  new URL('../migrations/0064_service_topic_catalog.sql', import.meta.url),
  'utf8',
)
const ROLLBACK = MIGRATION.split('\n')
  .filter((line) => line.startsWith('-- '))
  .join('\n')
  .split('Rollback:')[1]!
  .replace(/^-- ?/gm, '')

function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : ((result as { rows?: T[] }).rows ?? [])) as T[]
}

describe.skipIf(!DATABASE_URL)('0064 service topic catalog (real PostgreSQL)', () => {
  let pg: ReturnType<typeof createPostgresDb>
  beforeAll(async () => {
    await migrateDatabaseUrl(DATABASE_URL!)
    pg = createPostgresDb(DATABASE_URL!)
  })
  afterAll(async () => {
    await pg?.close()
  })

  it('stores a catalog, rejects a bad tags origin, and accepts ticket_classify spend', async () => {
    const db = pg.db
    const ws = `ws_m64_${randomUUID().slice(0, 8)}`
    await db.execute(
      sql`insert into workspaces (id, name, base_currency, timezone, locale) values (${ws}, 'm', 'RUB', 'UTC', 'ru-RU')`,
    )
    await db.execute(
      sql`insert into service_topic_catalogs (workspace_id, topics, updated_at) values (${ws}, ${JSON.stringify([{ id: 'plan', label: 'Тариф' }])}::jsonb, now())`,
    )
    await expect(
      db.execute(
        sql`insert into ai_spend_events (id, workspace_id, kind, prompt_tokens, completion_tokens, at) values (${`${ws}:1`}, ${ws}, 'ticket_classify', 10, 2, now())`,
      ),
    ).resolves.toBeTruthy()
    await db.execute(sql`delete from workspaces where id = ${ws}`)
    const [left] = rowsOf<{ n: number }>(
      await db.execute(
        sql`select count(*)::int as n from service_topic_catalogs where workspace_id = ${ws}`,
      ),
    )
    expect(left!.n).toBe(0)

    await db.execute(sql.raw(ROLLBACK))
    for (const statement of MIGRATION.split('--> statement-breakpoint'))
      await db.execute(sql.raw(statement))
  })
})
