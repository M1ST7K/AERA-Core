import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPostgresDb, migrateDatabaseUrl } from './index'

const DATABASE_URL = process.env['AERA_TEST_DATABASE_URL']
const MIGRATION = readFileSync(
  new URL('../migrations/0062_notice_channels.sql', import.meta.url),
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

describe.skipIf(!DATABASE_URL)('0062 notice channels (real PostgreSQL)', () => {
  let pg: ReturnType<typeof createPostgresDb>
  beforeAll(async () => {
    await migrateDatabaseUrl(DATABASE_URL!)
    pg = createPostgresDb(DATABASE_URL!)
  })
  afterAll(async () => {
    await pg?.close()
  })

  it('defaults channels safely, checks statuses, and rolls back and reapplies cleanly', async () => {
    const db = pg.db
    const id = randomUUID().slice(0, 8)
    const ws = `ws_m62_${id}`
    const user = `user_m62_${id}`
    const notice = `ntf_m62_${id}`
    await db.execute(
      sql`insert into workspaces (id, name, base_currency, timezone, locale) values (${ws}, 'm', 'RUB', 'UTC', 'ru-RU')`,
    )
    await db.execute(
      sql`insert into users (id, email, display_name, created_at) values (${user}, ${`${id}@aera.invalid`}, 'U', now())`,
    )
    await db.execute(
      sql`insert into user_notification_settings (user_id, updated_at) values (${user}, now())`,
    )
    const [settings] = rowsOf<{ max: boolean; email: boolean }>(
      await db.execute(
        sql`select channel_max as max, channel_email as email from user_notification_settings where user_id = ${user}`,
      ),
    )
    expect(settings).toEqual({ max: true, email: false })

    await db.execute(
      sql`insert into user_notifications (id, user_id, workspace_id, kind, title, body, dedup_key, created_at) values (${notice}, ${user}, ${ws}, 'signal', 't', 'b', 'k', now())`,
    )
    await db.execute(
      sql`insert into notification_deliveries (notification_id, workspace_id, channel, status, attempts, updated_at) values (${notice}, ${ws}, 'max', 'sent', 1, now())`,
    )
    // The retry queue persists the irreversible in-flight boundary before calling the provider.
    await db.execute(
      sql`update notification_deliveries set status = 'sending', next_attempt_at = now() where notification_id = ${notice} and channel = 'max'`,
    )
    const [sending] = rowsOf<{ status: string }>(
      await db.execute(
        sql`select status from notification_deliveries where notification_id = ${notice} and channel = 'max'`,
      ),
    )
    expect(sending?.status).toBe('sending')
    await db.execute(
      sql`update notification_deliveries set status = 'sent', next_attempt_at = null where notification_id = ${notice} and channel = 'max'`,
    )

    await expect(
      db.execute(
        sql`insert into notification_deliveries (notification_id, workspace_id, channel, status, updated_at) values (${notice}, ${ws}, 'sms', 'sent', now())`,
      ),
    ).rejects.toThrow()
    await expect(
      db.execute(
        sql`insert into notification_deliveries (notification_id, workspace_id, channel, status, updated_at) values (${notice}, ${ws}, 'email', 'lost', now())`,
      ),
    ).rejects.toThrow()

    // Every delivery record belongs to a workspace.
    await expect(
      db.execute(
        sql`insert into notification_deliveries (notification_id, channel, status, updated_at) values (${notice}, 'email', 'sent', now())`,
      ),
    ).rejects.toThrow()

    // Deleting the notice deletes its delivery status.
    await db.execute(sql`delete from user_notifications where id = ${notice}`)
    const [left] = rowsOf<{ n: number }>(
      await db.execute(
        sql`select count(*)::int as n from notification_deliveries where notification_id = ${notice}`,
      ),
    )
    expect(left!.n).toBe(0)

    await db.execute(sql.raw(ROLLBACK))
    const gone = rowsOf<{ name: string }>(
      await db.execute(
        sql`select column_name as name from information_schema.columns where table_name = 'user_notification_settings' and column_name like 'channel_%' union all select table_name from information_schema.tables where table_name = 'notification_deliveries'`,
      ),
    )
    expect(gone).toEqual([])

    // Reapplying (and applying twice) is safe.
    for (const statement of MIGRATION.split('--> statement-breakpoint'))
      await db.execute(sql.raw(statement))
    for (const statement of MIGRATION.split('--> statement-breakpoint'))
      await db.execute(sql.raw(statement))
  })
})
