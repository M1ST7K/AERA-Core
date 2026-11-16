import { randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type { AeraDatabase, AppNotification, NotificationKind, NotificationStore } from '@aera/db'
import {
  formatReport,
  noticeDeliveryOutcome,
  unknownDelivery,
  type NoticeCopyChannel,
} from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import { sql } from 'drizzle-orm'
import type { Context, Hono } from 'hono'
import type { NoticeChannelAdapter } from './channels'
import { bearer, HttpError, jsonObject, type Env } from './http'
import type { NotificationCenter } from './notifications'

const KIND_SETTING: Record<
  NotificationKind,
  'digest' | 'signals' | 'dataProblems' | 'trial' | 'taskReminders' | 'mentions'
> = {
  digest: 'digest',
  signal: 'signals',
  data_problem: 'dataProblems',
  trial: 'trial',
  task_reminder: 'taskReminders',
  mention: 'mentions',
}
/** Telegram digests and signals have their own scheduler; only these kinds are copied there. */
const TELEGRAM_KINDS: ReadonlySet<NotificationKind> = new Set(['trial', 'task_reminder', 'mention'])
const CHANNEL_SETTING: Record<NoticeCopyChannel, 'channelMax' | 'channelEmail' | 'trial'> = {
  max: 'channelMax',
  email: 'channelEmail',
  telegram: 'trial',
}
/** Telegram copies of trial notices follow the trial switch; other kinds follow their own switch
 * and the bot's own notification setting, which the adapter checks. */
function channelOn(
  settings: Record<string, boolean>,
  channel: NoticeCopyChannel,
  kind: NotificationKind,
) {
  return channel === 'telegram' && kind !== 'trial' ? true : settings[CHANNEL_SETTING[channel]]
}
const LEASE_MS = 5 * 60_000
const OVERLAP_MS = 5 * 60_000

function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : ((result as { rows?: T[] }).rows ?? [])) as T[]
}

type NoticeRow = {
  id: string
  user_id: string
  workspace_id: string
  kind: NotificationKind
  title: string
  body: string
  link: string | null
  dedup_key: string
  created_at: string
  read_at: string | null
}

type SentReportRow = {
  id: string
  workspace_id: string
  slot: string
  sent_at: string
  name: string
  recipient_user_id: string
}

function notice(row: NoticeRow): AppNotification {
  return {
    id: row.id,
    userId: row.user_id,
    workspaceId: row.workspace_id,
    kind: row.kind,
    title: row.title,
    body: row.body,
    link: row.link,
    dedupKey: row.dedup_key,
    createdAt: new Date(row.created_at).toISOString(),
    readAt: row.read_at ? new Date(row.read_at).toISOString() : null,
  }
}

async function activeMember(tenants: TenantStore, userId: string, workspaceId: string) {
  return (await tenants.listMemberships(userId)).some(
    (item) => item.workspaceId === workspaceId && item.status === 'active',
  )
}

/**
 * Completes the shared delivery fan-out without replacing the existing Telegram or Web Push
 * schedulers. New cabinet notices are copied to MAX/email and trial-only Telegram; retry state lives in
 * notification_deliveries. Report Web Push is a short, deduplicated preview with an internal link.
 */
export function startNoticeChannelRuntime(options: {
  db: AeraDatabase
  store: NotificationStore
  tenants: TenantStore
  adapters: readonly NoticeChannelAdapter[]
  webPush?: NotificationCenter
  now?: () => Date
  intervalMs?: number
  /** Override startup delay for deterministic tests without affecting production defaults. */
  initialDelayMs?: number
}): { stop: () => Promise<void>; runOnce: () => Promise<void> } {
  const now = options.now ?? (() => new Date())
  const startedAt = now()
  let running: Promise<void> | null = null
  let stopped = false
  // Keep cursor across sweeps: a fixed LIMIT 250 would permanently starve later
  // registration-trial notices when the backlog contains 250 older events.
  let nextCopyCursor: { createdAt: string; id: string } | null = null
  // A channel that was off when AERA first saw a notice never gets that notice later: turning
  // e-mail on must not resend the backlog the sweep re-reads after its cursor resets.
  const declined = new Set<string>()

  const send = async (adapter: NoticeChannelAdapter, item: AppNotification, attempts: number) => {
    let result
    try {
      result = await adapter.send(item.userId, item.workspaceId, {
        title: item.title,
        body: item.body,
        link: item.link,
      })
    } catch {
      result = unknownDelivery('ADAPTER_ERROR')
    }
    if (!result) {
      await options.store.saveDelivery({
        notificationId: item.id,
        workspaceId: item.workspaceId,
        channel: adapter.channel,
        status: 'failed',
        attempts,
        code: 'DESTINATION_GONE',
        providerMessageId: null,
        nextAttemptAt: null,
        updatedAt: now().toISOString(),
      })
      return
    }
    const at = now()
    const outcome = noticeDeliveryOutcome(result, attempts + 1, at)
    await options.store.saveDelivery({
      notificationId: item.id,
      workspaceId: item.workspaceId,
      channel: adapter.channel,
      attempts: attempts + 1,
      ...outcome,
      updatedAt: at.toISOString(),
    })
  }

  const seedCopies = async () => {
    const since = new Date(startedAt.getTime() - OVERLAP_MS).toISOString()
    const after = nextCopyCursor
    const rows = rowsOf<NoticeRow>(
      await options.db.execute(sql`
        SELECT id, user_id, workspace_id, kind, title, body, link, dedup_key, created_at, read_at
        FROM user_notifications
        WHERE created_at >= ${since}
          AND dedup_key NOT LIKE 'report:web-push:%'
          ${
            after
              ? sql`AND (created_at, id) > (${after.createdAt}::timestamptz, ${after.id})`
              : sql``
          }
        ORDER BY created_at ASC, id ASC
        LIMIT 250`),
    )
    for (const row of rows) {
      const item = notice(row)
      const settings = await options.store.getSettings(item.userId)
      if (!settings[KIND_SETTING[item.kind]]) continue
      if (!(await activeMember(options.tenants, item.userId, item.workspaceId))) continue
      for (const adapter of options.adapters) {
        // Telegram digest/signal delivery has its own scheduler. Only trial notices and task
        // reminders belong here.
        if (adapter.channel === 'telegram' && !TELEGRAM_KINDS.has(item.kind)) continue
        // MAX data warnings are generated from current issues on each recipient's schedule.
        // Never copy ten-minute cabinet snapshots to MAX as well.
        if (adapter.channel === 'max' && item.kind === 'data_problem') continue
        const decision = `${item.id}|${adapter.channel}`
        if (declined.has(decision)) continue
        if (!channelOn(settings, adapter.channel, item.kind)) {
          declined.add(decision)
          continue
        }
        const at = now()
        const leaseUntil = new Date(at.getTime() + LEASE_MS).toISOString()
        const claimed = rowsOf<{ notification_id: string }>(
          await options.db.execute(sql`
            INSERT INTO notification_deliveries
              (notification_id, workspace_id, channel, status, attempts, code,
               provider_message_id, next_attempt_at, updated_at)
            VALUES
              (${item.id}, ${item.workspaceId}, ${adapter.channel}, 'sending', 0, NULL,
               NULL, ${leaseUntil}, ${at.toISOString()})
            ON CONFLICT (notification_id, channel) DO NOTHING
            RETURNING notification_id`),
        )
        if (claimed.length) await send(adapter, item, 0)
      }
    }
    // A full page means more notices may remain. Continue from this exact
    // (timestamp, id) on the next sweep, including events sharing timestamps.
    // Reset when exhausted to handle changes in channel consent.
    const last = rows[rows.length - 1]
    nextCopyCursor =
      rows.length === 250 && last
        ? { createdAt: new Date(last.created_at).toISOString(), id: last.id }
        : null
  }

  const retryCopies = async () => {
    const at = now()
    await options.store.abandonUnknownDeliveries(at.toISOString())
    const due = await options.store.claimDeliveries(
      at.toISOString(),
      new Date(at.getTime() + LEASE_MS).toISOString(),
      50,
    )
    for (const { delivery, notification } of due) {
      const adapter = options.adapters.find((item) => item.channel === delivery.channel)
      const settings = await options.store.getSettings(notification.userId)
      if (
        !adapter ||
        (delivery.channel === 'telegram' && !TELEGRAM_KINDS.has(notification.kind)) ||
        (delivery.channel === 'max' && notification.kind === 'data_problem') ||
        !channelOn(settings, delivery.channel, notification.kind) ||
        !settings[KIND_SETTING[notification.kind]] ||
        !(await activeMember(options.tenants, notification.userId, notification.workspaceId))
      ) {
        await options.store.saveDelivery({
          ...delivery,
          status: 'failed',
          code: adapter ? 'CHANNEL_OFF_OR_ACCESS_REVOKED' : 'CHANNEL_UNAVAILABLE',
          nextAttemptAt: null,
          updatedAt: now().toISOString(),
        })
        continue
      }
      if (
        !(await options.store.markDeliverySending(
          delivery.notificationId,
          delivery.workspaceId,
          delivery.channel,
          now().toISOString(),
        ))
      )
        continue
      await send(adapter, notification, delivery.attempts)
    }
  }

  const pushReportPreviews = async () => {
    if (!options.webPush) return
    const since = new Date(startedAt.getTime() - OVERLAP_MS).toISOString()
    const reports = rowsOf<SentReportRow>(
      await options.db.execute(sql`
        SELECT d.id, d.workspace_id, d.slot, d.sent_at, s.name, s.recipient_user_id
        FROM report_deliveries d
        INNER JOIN report_subscriptions s ON s.id = d.subscription_id
        WHERE d.status = 'sent' AND d.sent_at >= ${since}
        ORDER BY d.sent_at ASC
        LIMIT 100`),
    )
    for (const report of reports) {
      if (!(await activeMember(options.tenants, report.recipient_user_id, report.workspace_id)))
        continue
      if (!(await options.store.listSubscriptions(report.recipient_user_id)).length) continue
      const formatted = formatReport(
        'web_push',
        `${report.name}\nОтчёт за ${new Date(report.slot).toLocaleString('ru-RU', { timeZone: 'UTC' })} готов. Откройте AERA, чтобы посмотреть данные и источники.`,
        report.name,
      )
      const marker: AppNotification = {
        id: `ntf_${randomUUID()}`,
        userId: report.recipient_user_id,
        workspaceId: report.workspace_id,
        kind: 'digest',
        title: `AERA — ${report.name}`,
        body: formatted.text,
        link: '/reports',
        dedupKey: `report:web-push:${report.id}`,
        createdAt: now().toISOString(),
        readAt: null,
      }
      if (!(await options.store.insertNotification(marker))) continue
      await options.webPush.pushToUser(report.recipient_user_id, {
        title: marker.title,
        body: marker.body,
        url: marker.link!,
        tag: marker.dedupKey,
      })
    }
  }

  const sweep = async () => {
    await seedCopies()
    await retryCopies()
    await pushReportPreviews()
  }
  const tick = () => {
    if (stopped || running) return
    running = sweep()
      .catch((error: unknown) =>
        console.error(
          '[delivery-channels] sweep failed:',
          error instanceof Error ? error.message : 'unknown',
        ),
      )
      .finally(() => {
        running = null
      })
  }
  const first = setTimeout(tick, options.initialDelayMs ?? 5_000)
  first.unref()
  const timer = setInterval(tick, options.intervalMs ?? 60_000)
  timer.unref()
  return {
    /** Deterministic one-off sweep for acceptance tests; normal scheduler is unchanged. */
    runOnce: async () => {
      if (stopped) return
      if (running) return running
      await sweep()
    },
    stop: async () => {
      stopped = true
      clearTimeout(first)
      clearInterval(timer)
      if (running) await running
    },
  }
}

/** Explicit per-user channel consent. Email is off by default; linked MAX is on by default. */
export function registerNoticeChannelRoutes(
  app: Hono<Env>,
  options: { auth: AuthService; store: NotificationStore; now?: () => Date },
): void {
  const now = options.now ?? (() => new Date())
  const user = async (c: Context<Env>) =>
    (await options.auth.resolveAccess(bearer(c.req.header('authorization')))).userId

  app.get('/me/notification-channels', async (c) => {
    const settings = await options.store.getSettings(await user(c))
    return c.json({ max: settings.channelMax, email: settings.channelEmail, webPush: true })
  })

  app.patch('/me/notification-channels', async (c) => {
    const userId = await user(c)
    const body = await jsonObject(c)
    const patch: { channelMax?: boolean; channelEmail?: boolean } = {}
    if (body['max'] !== undefined) {
      if (typeof body['max'] !== 'boolean')
        throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { max: 'INVALID' })
      patch.channelMax = body['max']
    }
    if (body['email'] !== undefined) {
      if (typeof body['email'] !== 'boolean')
        throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { email: 'INVALID' })
      patch.channelEmail = body['email']
    }
    const settings = await options.store.updateSettings(userId, patch, now().toISOString())
    return c.json({ max: settings.channelMax, email: settings.channelEmail, webPush: true })
  })
}
