import type { AuthSessionDto } from '@aera/contracts'
import { createPgliteDb, DrizzleNotificationStore, type PgliteDb } from '@aera/db'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootstrapProductionApi, type ProductionApiConfig } from './bootstrap'
import { NotificationCenter } from './notifications'
import { runTaskReminderSweep, taskReminderText } from './task-reminders'

const KEY = Buffer.alloc(32, 7).toString('base64')
const CONFIG: ProductionApiConfig = {
  databaseUrl: 'postgres://unused',
  credentialsKeyBase64: KEY,
  corsOrigins: [],
  auth: { provider: 'password', registrationOpen: true },
  restEgress: { allowlist: [] },
}
const NOW = new Date('2026-11-12T09:00:00.000Z')
let pg: { db: PgliteDb; close: () => Promise<void> }
let api: Awaited<ReturnType<typeof bootstrapProductionApi>>
let userId: string

async function task(
  id: string,
  values: { dueAt: string | null; reminder: number | null; status?: string; owner?: string },
) {
  const at = NOW.toISOString()
  await pg.db.execute(sql`
    INSERT INTO work_tasks (id, workspace_id, title, body, type, status, due_at, reminder_minutes,
      owner_id, origin, version, created_at, updated_at, created_by)
    VALUES (${id}, 'ws_tr', ${`Позвонить ${id}`}, NULL, 'call', ${values.status ?? 'open'},
      ${values.dueAt}, ${values.reminder}, ${values.owner ?? null}, 'manual', 1, ${at}, ${at},
      ${userId})`)
}

beforeAll(async () => {
  pg = await createPgliteDb()
  api = await bootstrapProductionApi(CONFIG, {
    database: pg,
    scrypt: { N: 2 ** 10, r: 8, p: 1 },
    now: () => NOW,
  })
  await api.app.request('/v1/auth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'tr@example.com',
      password: 'long enough password',
      displayName: 'T',
    }),
  })
  const login = await api.app.request('/v1/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'tr@example.com', password: 'long enough password' }),
  })
  userId = ((await login.json()) as AuthSessionDto).user.id
  await api.runtime.store.createOwnedWorkspace(
    {
      id: 'ws_tr',
      name: 'TR',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
    } as never,
    userId,
  )
})

afterAll(async () => {
  await api.close()
})

describe('task reminders', () => {
  it('reminds the owner once when the reminder time comes, and skips the rest', async () => {
    // Due at 09:15, reminder 15 min before: due now.
    await task('t_due', { dueAt: '2026-11-12T09:15:00.000Z', reminder: 15 })
    // Reminder time is still ahead.
    await task('t_later', { dueAt: '2026-11-12T11:00:00.000Z', reminder: 30 })
    // Missed long ago (API was down): not sent late.
    await task('t_stale', { dueAt: '2026-11-12T07:00:00.000Z', reminder: 10 })
    // Done tasks and tasks without a reminder are silent.
    await task('t_done', { dueAt: '2026-11-12T09:05:00.000Z', reminder: 5, status: 'completed' })
    await task('t_none', { dueAt: '2026-11-12T09:00:00.000Z', reminder: null })
    // Owned by someone who is not a member: never notified.
    await task('t_stranger', { dueAt: '2026-11-12T09:00:00.000Z', reminder: 0, owner: 'usr_x' })

    const store = new DrizzleNotificationStore(pg.db as never)
    const center = new NotificationCenter(
      store,
      KEY,
      () => NOW,
      async () => 'sent',
    )
    const options = { db: pg.db as never, tenantStore: api.runtime.store, center }

    expect(await runTaskReminderSweep(options, NOW)).toBe(1)
    const feed = (await store.listNotifications(userId, 10)).items
    expect(feed.map((item) => [item.kind, item.title, item.link])).toEqual([
      ['task_reminder', 'Напоминание: Позвонить t_due', '/work/tasks/t_due'],
    ])
    expect(feed[0]?.body).toBe('Срок через 15 мин · 12 ноября в 12:15')

    // A second pass a minute later sends nothing new.
    expect(await runTaskReminderSweep(options, new Date(NOW.getTime() + 60_000))).toBe(0)

    // Moving the task arms the reminder again.
    await pg.db.execute(
      sql`UPDATE work_tasks SET due_at = '2026-11-12T10:00:00.000Z' WHERE id = 't_due'`,
    )
    expect(await runTaskReminderSweep(options, new Date('2026-11-12T09:45:30.000Z'))).toBe(1)

    // The user's switch turns them off.
    await store.updateSettings(userId, { taskReminders: false }, NOW.toISOString())
    await task('t_off', { dueAt: '2026-11-12T11:30:00.000Z', reminder: 60 })
    expect(await runTaskReminderSweep(options, new Date('2026-11-12T10:30:00.000Z'))).toBe(0)
  })

  it('words the lead time in days, hours or minutes', () => {
    const at = { title: 'X', dueAt: '2026-11-13T07:00:00.000Z' }
    expect(taskReminderText({ ...at, reminderMinutes: 1440 }, 'ru-RU', 'Europe/Moscow').body).toBe(
      'Срок через 1 дн. · 13 ноября в 10:00',
    )
    expect(taskReminderText({ ...at, reminderMinutes: 120 }, 'en-US', 'UTC')).toEqual({
      title: 'Reminder: X',
      body: 'Due in 2 h · 13 November at 07:00',
    })
    expect(taskReminderText({ ...at, reminderMinutes: 0 }, 'ru', 'Europe/Moscow').body).toMatch(
      /^Срок — сейчас/,
    )
  })
})
