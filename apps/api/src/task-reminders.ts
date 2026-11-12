import type { AeraDatabase } from '@aera/db'
import type { TenantStore } from '@aera/ingestion'
import { sql } from 'drizzle-orm'
import type { NotificationCenter } from './notifications'

/**
 * Task reminders, like Kommo, Pipedrive and HubSpot: when a task's reminder time comes, its owner
 * (or its author, when nobody owns it) gets a cabinet notice and a push. The notice runtime copies
 * it to MAX, e-mail and Telegram by the user's own switches. Each reminder goes out once: the
 * dedup key holds the due time and the offset, so moving the task arms it again.
 */

/** A reminder missed by more than this (the API was down) is dropped instead of sent late. */
export const TASK_REMINDER_WINDOW_MS = 30 * 60_000

export type DueTaskReminder = {
  workspaceId: string
  taskId: string
  title: string
  dueAt: string
  reminderMinutes: number
  userId: string
}

type Row = {
  workspace_id: string
  id: string
  title: string
  due_at: string
  reminder_minutes: number
  user_id: string
}

function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : ((result as { rows?: T[] }).rows ?? [])) as T[]
}

/** Open tasks whose reminder time fell in (at − window, at]. */
export async function dueTaskReminders(db: AeraDatabase, at: Date): Promise<DueTaskReminder[]> {
  const from = new Date(at.getTime() - TASK_REMINDER_WINDOW_MS).toISOString()
  const to = at.toISOString()
  const rows = rowsOf<Row>(
    await db.execute(sql`
      SELECT workspace_id, id, title, due_at, reminder_minutes,
             COALESCE(owner_id, created_by) AS user_id
      FROM work_tasks
      WHERE status = 'open'
        AND reminder_minutes IS NOT NULL
        AND due_at IS NOT NULL
        AND (due_at::timestamptz - make_interval(mins => reminder_minutes))
            > ${from}::timestamptz
        AND (due_at::timestamptz - make_interval(mins => reminder_minutes))
            <= ${to}::timestamptz
      ORDER BY due_at ASC
      LIMIT 500`),
  )
  return rows.map((row) => ({
    workspaceId: row.workspace_id,
    taskId: row.id,
    title: row.title,
    dueAt: new Date(row.due_at).toISOString(),
    reminderMinutes: Number(row.reminder_minutes),
    userId: row.user_id,
  }))
}

export const taskReminderKey = (
  item: Pick<DueTaskReminder, 'taskId' | 'dueAt' | 'reminderMinutes'>,
) => `task-reminder:${item.taskId}:${item.dueAt}:${item.reminderMinutes}`

function lead(minutes: number, ru: boolean): string {
  if (minutes === 0) return ru ? 'Срок — сейчас' : 'Due now'
  if (minutes % 1440 === 0) {
    const days = minutes / 1440
    return ru ? `Срок через ${days} дн.` : `Due in ${days} day${days === 1 ? '' : 's'}`
  }
  if (minutes % 60 === 0) {
    const hours = minutes / 60
    return ru ? `Срок через ${hours} ч` : `Due in ${hours} h`
  }
  return ru ? `Срок через ${minutes} мин` : `Due in ${minutes} min`
}

export function taskReminderText(
  item: Pick<DueTaskReminder, 'title' | 'dueAt' | 'reminderMinutes'>,
  locale: string,
  timeZone: string,
): { title: string; body: string } {
  const ru = !locale.toLowerCase().startsWith('en')
  let when: string
  try {
    when = new Intl.DateTimeFormat(ru ? 'ru-RU' : 'en-GB', {
      timeZone,
      day: 'numeric',
      month: 'long',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(item.dueAt))
  } catch {
    when = item.dueAt
  }
  return {
    title: ru ? `Напоминание: ${item.title}` : `Reminder: ${item.title}`,
    body: `${lead(item.reminderMinutes, ru)} · ${when}`,
  }
}

/** One pass: notify each due reminder's user, if they are still an active member. */
export async function runTaskReminderSweep(
  options: {
    db: AeraDatabase
    tenantStore: TenantStore
    center: NotificationCenter
    isFrozen?: (workspaceId: string) => Promise<boolean>
  },
  at: Date,
): Promise<number> {
  const due = await dueTaskReminders(options.db, at)
  const workspaces = new Map<string, { locale: string; timezone: string } | null>()
  let sent = 0
  for (const item of due) {
    try {
      if (!workspaces.has(item.workspaceId)) {
        const frozen = await options.isFrozen?.(item.workspaceId)
        const workspace = frozen
          ? null
          : await (await options.tenantStore.forWorkspace(item.workspaceId)).getWorkspace()
        workspaces.set(
          item.workspaceId,
          workspace && (workspace.status ?? 'active') === 'active'
            ? { locale: workspace.locale, timezone: workspace.timezone }
            : null,
        )
      }
      const workspace = workspaces.get(item.workspaceId)
      if (!workspace) continue
      const member = (await options.tenantStore.listMemberships(item.userId)).some(
        (entry) => entry.workspaceId === item.workspaceId && entry.status === 'active',
      )
      if (!member) continue
      const text = taskReminderText(item, workspace.locale, workspace.timezone)
      if (
        await options.center.notify({
          userId: item.userId,
          workspaceId: item.workspaceId,
          kind: 'task_reminder',
          title: text.title.slice(0, 300),
          body: text.body,
          link: `/work/tasks/${encodeURIComponent(item.taskId)}`,
          dedupKey: taskReminderKey(item),
          urgent: true,
        })
      )
        sent += 1
    } catch (error) {
      console.error(
        '[task-reminders] reminder failed:',
        error instanceof Error ? error.message : 'unknown',
      )
    }
  }
  return sent
}

export function startTaskReminderScheduler(
  options: Parameters<typeof runTaskReminderSweep>[0] & {
    now?: () => Date
    intervalMs?: number
  },
): () => void {
  const now = options.now ?? (() => new Date())
  let running = false
  const sweep = async () => {
    if (running) return
    running = true
    try {
      await runTaskReminderSweep(options, now())
    } catch (error) {
      console.error(
        '[task-reminders] sweep failed:',
        error instanceof Error ? error.message : 'unknown',
      )
    } finally {
      running = false
    }
  }
  const timer = setInterval(() => void sweep(), options.intervalMs ?? 60_000)
  timer.unref()
  const first = setTimeout(() => void sweep(), 15_000)
  first.unref()
  return () => {
    clearInterval(timer)
    clearTimeout(first)
  }
}
