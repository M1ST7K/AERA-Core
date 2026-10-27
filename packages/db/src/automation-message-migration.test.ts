import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPostgresDb, migrateDatabaseUrl } from './index'

const DATABASE_URL = process.env['AERA_TEST_DATABASE_URL']
const MIGRATION = readFileSync(
  new URL('../migrations/0047_automation_message_unavailable.sql', import.meta.url),
  'utf8',
)
  .split('--> statement-breakpoint')
  .map((statement) => statement.trim())
  .filter(Boolean)

function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : ((result as { rows?: T[] }).rows ?? [])) as T[]
}

describe.skipIf(!DATABASE_URL)('0047 undeliverable message rows (real PostgreSQL)', () => {
  let pg: ReturnType<typeof createPostgresDb>
  beforeAll(async () => {
    await migrateDatabaseUrl(DATABASE_URL!)
    pg = createPostgresDb(DATABASE_URL!)
  })
  afterAll(async () => {
    await pg?.close()
  })

  it('fails pending message rows and finished runs, leaves waiting runs and other rows alone', async () => {
    const db = pg.db
    const ws = `ws_m47_${randomUUID().slice(0, 8)}`
    const at = '2026-10-20T10:00:00.000Z'
    await db.execute(
      sql`insert into workspaces (id, name, base_currency, timezone, locale) values (${ws}, 'm', 'RUB', 'UTC', 'ru-RU')`,
    )
    await db.execute(
      sql`insert into automation_workflows values (${`${ws}_wf`}, ${ws}, 'w', true, '{}'::jsonb, ${at}, ${at})`,
    )
    await db.execute(
      sql`insert into automation_enrollments values (${`${ws}_en`}, ${ws}, ${`${ws}_wf`}, 'lead', 'l1', 'enrolled', 'workflow', ${at}, ${at}, null)`,
    )
    for (const [run, status] of [
      ['done', 'succeeded'],
      ['wait', 'waiting'],
    ] as const) {
      await db.execute(
        sql`insert into automation_runs (id, workspace_id, workflow_id, enrollment_id, subject_type, subject_id, status, origin, confirm, started_at)
            values (${`${ws}_${run}`}, ${ws}, ${`${ws}_wf`}, ${`${ws}_en`}, 'lead', 'l1', ${status}, 'workflow', false, ${at})`,
      )
      await db.execute(
        sql`insert into automation_run_steps (id, workspace_id, run_id, position, action_id, action_type, status, failure_reason, retry_count)
            values (${`${ws}_${run}_s`}, ${ws}, ${`${ws}_${run}`}, 0, 'msg', 'send_message', 'outbox_pending', 'MAILBOX_TRANSPORT_ABSENT', 0)`,
      )
      await db.execute(
        sql`insert into automation_outbox (id, workspace_id, kind, status, target, body_hash, payload, signed, attempts, run_id, step_id, created_at, updated_at)
            values (${`${ws}_${run}_o`}, ${ws}, 'message', 'pending', 'message', 'h', '{}', false,
                    '[{"at":"2026-10-20T10:00:00.000Z","outcome":"not_sent","statusCode":null,"error":"MAILBOX_TRANSPORT_ABSENT"}]'::jsonb,
                    ${`${ws}_${run}`}, ${`${ws}_${run}_s`}, ${at}, ${at})`,
      )
    }
    await db.execute(
      sql`insert into automation_outbox (id, workspace_id, kind, status, target, body_hash, payload, signed, attempts, created_at, updated_at)
          values (${`${ws}_mail`}, ${ws}, 'email', 'pending', 'Тема', 'h', '{}', false, '[]'::jsonb, ${at}, ${at})`,
    )

    for (const statement of MIGRATION) await db.execute(sql.raw(statement))
    for (const statement of MIGRATION) await db.execute(sql.raw(statement))

    const outbox = rowsOf<{ id: string; status: string; attempts: Array<{ outcome: string }> }>(
      await db.execute(
        sql`select id, status, attempts from automation_outbox where workspace_id = ${ws} order by id`,
      ),
    )
    expect(outbox.map((row) => [row.id.slice(ws.length + 1), row.status])).toEqual([
      ['done_o', 'failed'],
      ['mail', 'pending'],
      ['wait_o', 'failed'],
    ])
    const message = outbox.find((row) => row.id.endsWith('done_o'))!
    expect(message.attempts.map((attempt) => attempt.outcome)).toEqual([
      'not_sent',
      'channel_unavailable',
    ])
    const runs = rowsOf<{ id: string; status: string; failure_reason: string | null }>(
      await db.execute(
        sql`select r.id, r.status, r.failure_reason, s.status as step from automation_runs r join automation_run_steps s on s.run_id = r.id where r.workspace_id = ${ws} order by r.id`,
      ),
    )
    expect(runs).toEqual([
      {
        id: `${ws}_done`,
        status: 'failed',
        failure_reason: 'MESSAGE_CHANNEL_UNAVAILABLE',
        step: 'failed',
      },
      { id: `${ws}_wait`, status: 'waiting', failure_reason: null, step: 'outbox_pending' },
    ])
  })
})
