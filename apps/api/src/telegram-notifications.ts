import type { TelegramStore } from '@aera/db'
import type { TenantStore } from '@aera/ingestion'
import { analyzeWorkspace, resolveUserKpis, type WorkspaceAnalysis } from '@aera/semantic-layer'
import type { TelegramRuntimeConfig } from './telegram'
import {
  BUSINESS_SIGNALS,
  signalAlertKey,
  composeDataProblemAlert,
  composeDigest,
  composeSignalAlert,
  comparisonLabel,
  escapeHtml,
  windowFor,
  type Lang,
} from './telegram-text'

/** Daily digest and alert window: the last 7 days against the 7 days before. */
const WINDOW_DAYS = 7

type Insight = WorkspaceAnalysis['insights'][number]

export type TelegramDeliveryState = {
  lastAlertFingerprint: string | null
  lastDigestDate: string | null
}

export type TelegramDeliveryStore = {
  get(telegramUserId: string): Promise<TelegramDeliveryState | undefined>
  update(telegramUserId: string, patch: Partial<TelegramDeliveryState>, at: string): Promise<void>
}

type SchedulerOptions = {
  /** True for a workspace frozen after its trial: it receives no digests or alerts. */
  isFrozen?: (workspaceId: string) => Promise<boolean>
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

const VIEW_BUTTON: Record<Lang, string> = { ru: 'Посмотреть в AERA', en: 'View in AERA' }

/** CAC plan alerts are scoped to a mature business period, not to the scheduler's local day. */
function cacPlanAlertKey(insight: Insight): string {
  return `signal:${insight.id}`
}

function cacPlanAlertText(workspaceName: string, insight: Insight, lang: Lang): string {
  const p = insight.params
  const locale = lang === 'en' ? 'en-GB' : 'ru-RU'
  const currency = String(p['currency'] ?? 'RUB')
  const money = (minor: number) =>
    new Intl.NumberFormat(locale, { style: 'currency', currency, maximumFractionDigits: 0 }).format(
      minor / 100,
    )
  const percent = Number(p['percent'] ?? 0).toLocaleString(locale, { maximumFractionDigits: 1 })
  const threshold = Number(p['threshold'] ?? 0).toLocaleString(locale, {
    maximumFractionDigits: 1,
  })
  const channel = escapeHtml(String(p['channel'] ?? ''))
  const actual = escapeHtml(money(Number(p['actualMinor'] ?? 0)))
  const target = escapeHtml(money(Number(p['targetMinor'] ?? 0)))
  const from = escapeHtml(String(p['periodFrom'] ?? ''))
  const to = escapeHtml(String(p['periodTo'] ?? ''))
  const extra = Math.max(0, Number(p['exceededCount'] ?? 1) - 1)

  if (lang === 'en')
    return [
      `<b>🔴 CAC is above plan · ${escapeHtml(workspaceName)}</b>`,
      '',
      `Channel <b>${channel}</b>: <b>${actual}</b> vs plan ${target} (+${escapeHtml(percent)}%, threshold ${escapeHtml(threshold)}%).`,
      `Period: ${from}–${to}.${extra ? ` ${extra} more channel${extra === 1 ? '' : 's'} above plan.` : ''}`,
      '',
      '<i>Calculated from a completed mature business period and sent once for that period. Details in AERA.</i>',
    ].join('\n')

  return [
    `<b>🔴 CAC выше плана · ${escapeHtml(workspaceName)}</b>`,
    '',
    `Канал <b>${channel}</b>: <b>${actual}</b> при плане ${target} (+${escapeHtml(percent)}%, порог ${escapeHtml(threshold)}%).`,
    `Период: ${from}–${to}.${extra ? ` Ещё каналов выше плана: ${extra}.` : ''}`,
    '',
    '<i>Расчёт по завершённому зрелому бизнес-периоду; сигнал отправляется один раз за этот период. Подробности в AERA.</i>',
  ].join('\n')
}

async function send(
  config: TelegramRuntimeConfig,
  chatId: string,
  text: string,
  lang: Lang,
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
              text: VIEW_BUTTON[lang],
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
          // Telegram delivery is workspace access: suspended/removed users must stop receiving
          // business data immediately, even if their linked Telegram account remains enabled.
          const membership = (await options.tenantStore.listMemberships(account.userId)).find(
            (item) => item.workspaceId === account.workspaceId,
          )
          if (!membership || membership.status !== 'active') continue
          // A frozen workspace (trial over, no payment) gets no business data in Telegram.
          if (await options.isFrozen?.(account.workspaceId)) continue

          const repo = await options.tenantStore.forWorkspace(account.workspaceId)
          const workspace = await repo.getWorkspace()
          const state = await getState(account.telegramUserId)
          const lang = account.language

          const local = localDateHour(at, workspace.timezone)
          const digestDue =
            account.digestEnabled && local.hour === 9 && state.lastDigestDate !== local.date
          // The analysis is the expensive part of a sweep: run it only when something may be sent.
          if (!account.criticalAlertsEnabled && !digestDue) continue
          const window = windowFor(at, WINDOW_DAYS, workspace.entitlements.historyDays)
          const analysis = await analyzeWorkspace(repo, {
            period: window.period,
            comparison: window.comparison,
            now: at,
          })

          if (account.criticalAlertsEnabled) {
            const issues = await repo.listDataQualityIssues()
            const dataKeys = [
              ...issues
                .filter((issue) => issue.severity === 'critical' || issue.severity === 'high')
                .map((issue) => `issue:${issue.id}`),
              ...analysis.connections
                .filter((connection) =>
                  ['action_required', 'rate_limited'].includes(connection.health.status),
                )
                .map((connection) => `connection:${connection.id}:${connection.health.status}`),
            ]
            const signals = analysis.insights.filter(
              (insight) => insight.severity === 'critical' && BUSINESS_SIGNALS.has(insight.type),
            )
            const cacSignals = analysis.insights.filter(
              (insight) => insight.severity === 'critical' && insight.type === 'CAC_PLAN_EXCEEDED',
            )
            const signalKey = (insight: (typeof signals)[number]) =>
              signalAlertKey(insight, local.date)
            const current = [
              ...dataKeys,
              ...signals.map(signalKey),
              ...cacSignals.map(cacPlanAlertKey),
            ]
            const known = new Set(state.lastAlertFingerprint?.split('|') ?? [])
            // Delivered keys are remembered after every successful send, so a failure of a
            // later message never makes an earlier one repeat.
            const delivered = new Set(current.filter((key) => known.has(key)))
            const remember = (keys: string[]) =>
              setState(
                account.telegramUserId,
                {
                  lastAlertFingerprint:
                    [...new Set([...delivered, ...keys])].sort().join('|') || null,
                },
                at.toISOString(),
              ).then(() => keys.forEach((key) => delivered.add(key)))

            const fresh = signals.filter((s) => !known.has(signalKey(s)))
            if (fresh.length > 0) {
              await send(
                options.config,
                account.telegramUserId,
                composeSignalAlert(workspace.name, fresh, lang),
                lang,
              )
              await remember(fresh.map(signalKey))
            }
            const freshCac = cacSignals.filter((signal) => !known.has(cacPlanAlertKey(signal)))
            for (const signal of freshCac) {
              await send(
                options.config,
                account.telegramUserId,
                cacPlanAlertText(workspace.name, signal, lang),
                lang,
              )
              await remember([cacPlanAlertKey(signal)])
            }
            const newData = dataKeys.filter((key) => !known.has(key))
            if (newData.length > 0) {
              const issueCount = dataKeys.filter((key) => key.startsWith('issue:')).length
              const brokenCount = dataKeys.length - issueCount
              await send(
                options.config,
                account.telegramUserId,
                composeDataProblemAlert(workspace.name, issueCount, brokenCount, lang),
                lang,
              )
              await remember(newData)
            }
            // Resolved problems are forgotten, so a recurrence is reported again.
            const stale = [...known].some((key) => !current.includes(key))
            if (stale && fresh.length === 0 && freshCac.length === 0 && newData.length === 0)
              await remember([])
          }

          if (digestDue) {
            await send(
              options.config,
              account.telegramUserId,
              composeDigest(
                analysis,
                {
                  kpis: (await resolveUserKpis(repo, account.userId, analysis)).keys,
                  periodLabel: comparisonLabel(window.days, lang),
                },
                lang,
              ),
              lang,
            )
            await setState(account.telegramUserId, { lastDigestDate: local.date }, at.toISOString())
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
