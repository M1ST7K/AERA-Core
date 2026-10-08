import type { TelegramStore } from '@aera/db'
import type { TenantStore } from '@aera/ingestion'
import { analyzeWorkspace, defaultPeriods, selectHomeKpis } from '@aera/semantic-layer'
import type { TelegramRuntimeConfig } from './telegram'
import { composeDigest, composeSignalAlert, escapeHtml } from './telegram-text'

/** Daily digest and alert window: the last 7 days against the 7 days before. */
const WINDOW_DAYS = 7

export type TelegramDeliveryState = {
  lastAlertFingerprint: string | null
  lastDigestDate: string | null
}

export type TelegramDeliveryStore = {
  get(telegramUserId: string): Promise<TelegramDeliveryState | undefined>
  update(telegramUserId: string, patch: Partial<TelegramDeliveryState>, at: string): Promise<void>
}

type SchedulerOptions = {
  tenantStore: TenantStore
  telegramStore: TelegramStore
  deliveryStore?: TelegramDeliveryStore
  config: TelegramRuntimeConfig
  now?: () => Date
  intervalMs?: number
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

async function send(config: TelegramRuntimeConfig, chatId: string, text: string): Promise<void> {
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
              text: 'Разобрать в AERA',
              web_app: { url: `${config.publicBaseUrl}/v1/telegram/app?tab=insights` },
            },
          ],
        ],
      },
    }),
    signal: AbortSignal.timeout(10_000),
  })
  const body = (await response.json().catch(() => null)) as {
    ok?: boolean
    description?: string
  } | null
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

          const analysis = await analyzeWorkspace(repo, {
            ...defaultPeriods(at, Math.min(WINDOW_DAYS, workspace.entitlements.historyDays)),
            now: at,
          })

          if (account.criticalAlertsEnabled) {
            const issues = await repo.listDataQualityIssues()
            const severe = issues
              .filter((issue) => issue.severity === 'critical' || issue.severity === 'high')
              .map((issue) => issue.id)
            const broken = analysis.connections
              .filter((connection) =>
                ['action_required', 'rate_limited'].includes(connection.health.status),
              )
              .map((connection) => `${connection.id}:${connection.health.status}`)
            // Business signals are keyed by type and local day, so a persisting change is
            // reported once a day rather than on every sweep.
            const local = localDateHour(at, workspace.timezone)
            const signals = analysis.insights.filter((insight) => insight.severity === 'critical')
            const keys = [
              ...severe,
              ...broken,
              ...signals.map((insight) => `signal:${insight.type}:${local.date}`),
            ].sort()
            const fingerprint = keys.join('|') || null
            if (fingerprint && fingerprint !== state.lastAlertFingerprint) {
              const known = new Set(state.lastAlertFingerprint?.split('|') ?? [])
              const fresh = signals.filter(
                (insight) => !known.has(`signal:${insight.type}:${local.date}`),
              )
              const dataProblem =
                (severe.length > 0 || broken.length > 0) &&
                [...severe, ...broken].some((key) => !known.has(key))
              if (fresh.length > 0)
                await send(
                  options.config,
                  account.telegramUserId,
                  composeSignalAlert(workspace.name, fresh),
                )
              if (dataProblem)
                await send(
                  options.config,
                  account.telegramUserId,
                  `<b>⚠️ Проблема с данными · ${escapeHtml(workspace.name)}</b>\n\nКритичных и высоких проблем данных: <b>${severe.length}</b>\nИнтеграций, требующих внимания: <b>${broken.length}</b>\n\nПока проблема не устранена, затронутые показатели могут быть неполными.`,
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
              await send(
                options.config,
                account.telegramUserId,
                composeDigest(analysis, {
                  kpis: selectHomeKpis(analysis.connections),
                  periodLabel: 'Последние 7 дней по сравнению с предыдущими 7',
                }),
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
