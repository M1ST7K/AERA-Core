import type { TelegramStore } from '@aera/db'
import type { TenantStore } from '@aera/ingestion'
import { analyzeWorkspace, defaultPeriods, selectHomeKpis } from '@aera/semantic-layer'
import type { TelegramRuntimeConfig } from './telegram'

export type TelegramDeliveryState = {
  lastAlertFingerprint: string | null
  lastDigestDate: string | null
}

export type TelegramDeliveryStore = {
  get(telegramUserId: string): Promise<TelegramDeliveryState | undefined>
  update(
    telegramUserId: string,
    patch: Partial<TelegramDeliveryState>,
    at: string,
  ): Promise<void>
}

type SchedulerOptions = {
  tenantStore: TenantStore
  telegramStore: TelegramStore
  deliveryStore?: TelegramDeliveryStore
  config: TelegramRuntimeConfig
  now?: () => Date
  intervalMs?: number
}

const escapeHtml = (value: unknown) =>
  String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')

const metricName: Record<string, string> = {
  verified_paid_revenue: 'Подтверждённая выручка',
  expected_revenue: 'Ожидаемая выручка',
  completed_outcomes: 'Завершено',
  lead_to_completed_rate: 'Конверсия',
  revenue_attribution_coverage: 'Атрибуция выручки',
  avg_verified_revenue_per_completed: 'Средний чек',
  cancellation_rate: 'Отмены',
  new_intents: 'Новые обращения',
}

function formatMetric(metric: { key: string; value: number | null; unit: string; currency?: string }) {
  if (metric.value === null) return '—'
  if (metric.unit === 'money')
    return new Intl.NumberFormat('ru-RU', {
      style: 'currency',
      currency: metric.currency ?? 'RUB',
      maximumFractionDigits: 0,
    }).format(metric.value)
  if (metric.unit === 'ratio') return `${Math.round(metric.value * 100)}%`
  return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format(metric.value)
}

function localDateHour(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? ''
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    hour: Number(get('hour')),
  }
}

async function send(
  config: TelegramRuntimeConfig,
  chatId: string,
  text: string,
): Promise<void> {
  const response = await fetch(`https://api.telegram.org/bot${config.botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: 'Открыть AERA',
              web_app: { url: `${config.publicBaseUrl}/v1/telegram/app` },
            },
          ],
        ],
      },
    }),
    signal: AbortSignal.timeout(10_000),
  })
  const body = (await response.json().catch(() => null)) as { ok?: boolean; description?: string } | null
  if (!response.ok || !body?.ok)
    throw new Error(`Telegram notification failed: ${body?.description ?? response.status}`)
}

export function startTelegramNotificationScheduler(options: SchedulerOptions): () => void {
  const now = options.now ?? (() => new Date())
  const intervalMs = options.intervalMs ?? 5 * 60_000
  const memory = new Map<string, TelegramDeliveryState>()
  let running = false

  const getState = async (telegramUserId: string) =>
    (await options.deliveryStore?.get(telegramUserId)) ??
    memory.get(telegramUserId) ?? { lastAlertFingerprint: null, lastDigestDate: null }

  const setState = async (
    telegramUserId: string,
    patch: Partial<TelegramDeliveryState>,
    at: string,
  ) => {
    if (options.deliveryStore) await options.deliveryStore.update(telegramUserId, patch, at)
    const current = memory.get(telegramUserId) ?? {
      lastAlertFingerprint: null,
      lastDigestDate: null,
    }
    memory.set(telegramUserId, { ...current, ...patch })
  }

  const sweep = async () => {
    if (running) return
    running = true
    try {
      const at = now()
      const accounts = await options.telegramStore.listAccounts()
      for (const account of accounts) {
        if (!account.notificationsEnabled) continue
        try {
          const repo = await options.tenantStore.forWorkspace(account.workspaceId)
          const workspace = await repo.getWorkspace()
          const state = await getState(account.telegramUserId)

          if (account.criticalAlertsEnabled) {
            const [issues, connections] = await Promise.all([
              repo.listDataQualityIssues(),
              repo.listConnections(),
            ])
            const severe = issues
              .filter((issue) => issue.severity === 'critical' || issue.severity === 'high')
              .map((issue) => issue.issueKey)
            const broken = connections
              .filter((connection) =>
                ['action_required', 'rate_limited'].includes(connection.health.status),
              )
              .map((connection) => `${connection.id}:${connection.health.status}`)
            const fingerprint = [...severe, ...broken].sort().join('|') || null
            if (fingerprint && fingerprint !== state.lastAlertFingerprint) {
              await send(
                options.config,
                account.telegramUserId,
                `<b>⚠️ AERA обнаружила проблему</b>\n\nWorkspace: ${escapeHtml(workspace.name)}\nКритичных/высоких проблем данных: <b>${severe.length}</b>\nИнтеграций, требующих внимания: <b>${broken.length}</b>\n\nОткройте AERA, чтобы посмотреть детали.`,
              )
              await setState(
                account.telegramUserId,
                { lastAlertFingerprint: fingerprint },
                at.toISOString(),
              )
            } else if (!fingerprint && state.lastAlertFingerprint) {
              await setState(
                account.telegramUserId,
                { lastAlertFingerprint: null },
                at.toISOString(),
              )
            }
          }

          if (account.digestEnabled) {
            const local = localDateHour(at, workspace.timezone)
            if (local.hour === 9 && state.lastDigestDate !== local.date) {
              const analysis = await analyzeWorkspace(repo, {
                ...defaultPeriods(at, 30),
                now: at,
              })
              const lines = selectHomeKpis(analysis.connections).map((key) => {
                const metric = analysis.current.metrics[key]
                return `• <b>${escapeHtml(metricName[key] ?? key)}</b>: ${escapeHtml(formatMetric(metric))}`
              })
              await send(
                options.config,
                account.telegramUserId,
                `<b>Доброе утро · ${escapeHtml(workspace.name)}</b>\n\n${lines.join('\n') || 'Пока недостаточно данных для сводки.'}\n\n<i>Сводка AERA за последние 30 дней.</i>`,
              )
              await setState(
                account.telegramUserId,
                { lastDigestDate: local.date },
                at.toISOString(),
              )
            }
          }
        } catch (error) {
          console.error(
            '[telegram] notification account failed:',
            error instanceof Error ? error.message : 'unknown',
          )
        }
      }
    } finally {
      running = false
    }
  }

  const timer = setInterval(() => void sweep(), intervalMs)
  timer.unref()
  const initial = setTimeout(() => void sweep(), 15_000)
  initial.unref()
  return () => {
    clearInterval(timer)
    clearTimeout(initial)
  }
}
