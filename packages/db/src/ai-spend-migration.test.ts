import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPostgresDb, DrizzleAiSpendStore, migrateDatabaseUrl } from './index'

const DATABASE_URL = process.env['AERA_TEST_DATABASE_URL']
const MIGRATION = readFileSync(
  new URL('../migrations/0061_ai_spend_events.sql', import.meta.url),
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

describe.skipIf(!DATABASE_URL)('0061 AI spend events (real PostgreSQL)', () => {
  let pg: ReturnType<typeof createPostgresDb>
  beforeAll(async () => {
    await migrateDatabaseUrl(DATABASE_URL!)
    pg = createPostgresDb(DATABASE_URL!)
  })
  afterAll(async () => {
    await pg?.close()
  })

  it('keeps volumes only, rejects bad rows, and rolls back and reapplies cleanly', async () => {
    const db = pg.db
    const ws = `ws_m61_${randomUUID().slice(0, 8)}`
    await db.execute(
      sql`insert into workspaces (id, name, base_currency, timezone, locale) values (${ws}, 'm', 'RUB', 'UTC', 'ru-RU')`,
    )
    await db.execute(
      sql`insert into ai_spend_events (id, workspace_id, kind, prompt_tokens, completion_tokens, at) values (${`${ws}:1`}, ${ws}, 'ask', 10, 5, now())`,
    )
    await expect(
      db.execute(
        sql`insert into ai_spend_events (id, workspace_id, kind, at) values (${`${ws}:2`}, ${ws}, 'image', now())`,
      ),
    ).rejects.toThrow()
    await expect(
      db.execute(
        sql`insert into ai_spend_events (id, workspace_id, kind, audio_ms, at) values (${`${ws}:3`}, ${ws}, 'call_transcription', -1, now())`,
      ),
    ).rejects.toThrow()

    // Deleting the workspace deletes its ledger.
    await db.execute(sql`delete from workspaces where id = ${ws}`)
    const [left] = rowsOf<{ n: number }>(
      await db.execute(
        sql`select count(*)::int as n from ai_spend_events where workspace_id = ${ws}`,
      ),
    )
    expect(left!.n).toBe(0)

    await db.execute(sql.raw(ROLLBACK))
    const gone = rowsOf<{ name: string }>(
      await db.execute(
        sql`select table_name as name from information_schema.tables where table_name = 'ai_spend_events'`,
      ),
    )
    expect(gone).toEqual([])

    // Reapplying (and applying twice) is safe.
    for (const statement of MIGRATION.split('--> statement-breakpoint'))
      await db.execute(sql.raw(statement))
    for (const statement of MIGRATION.split('--> statement-breakpoint'))
      await db.execute(sql.raw(statement))
  })

  it('sums token volumes past the 32-bit range', async () => {
    const db = pg.db
    const ws = `ws_m61_${randomUUID().slice(0, 8)}`
    await db.execute(
      sql`insert into workspaces (id, name, base_currency, timezone, locale) values (${ws}, 'm', 'RUB', 'UTC', 'ru-RU')`,
    )
    for (const n of [1, 2])
      await db.execute(
        sql`insert into ai_spend_events (id, workspace_id, kind, prompt_tokens, completion_tokens, at) values (${`${ws}:${n}`}, ${ws}, 'ask', 2000000000, 1500000000, now())`,
      )
    const totals = await new DrizzleAiSpendStore(db).totals(
      ws,
      new Date(Date.now() - 86_400_000),
      new Date(Date.now() + 86_400_000),
    )
    expect(totals).toEqual([
      expect.objectContaining({
        kind: 'ask',
        promptTokens: 4_000_000_000,
        completionTokens: 3_000_000_000,
      }),
    ])
    await db.execute(sql`delete from workspaces where id = ${ws}`)
  })
})
