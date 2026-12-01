import type { TelegramStore } from '@aera/db'
import { isDataAlertDue } from './data-alert-frequency'
import { workspaceRoleHasPermission, type Workspace, type WorkspaceRole } from '@aera/domain'
import { dealCycleDigest } from './deal-cycle'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import { analyzeWorkspace, resolveUserKpis } from '@aera/semantic-layer'
import type { TelegramRuntimeConfig } from './telegram'
import { loadSuppressionMatcher } from './signal-suppression'
import { nextStepDigest } from './followups'
import {
  BUSINESS_SIGNALS,
  signalAlertKey,
  composeDataProblemAlert,
  dataProblemSources,
  composeDigest,
  composeSignalAlert,
  comparisonLabel,
  escapeHtml,
  windowFor,
  type Lang,
} from './telegram-text'

/** Daily digest and alert window: the last 7 days against the 7 days before. */
const WINDOW_DAYS = 7
const WORKSPACE_TAG = '#'
const RESEND_DIGEST: Record<Lang, string> = {
  ru: 'Досылка: утренняя сводка не дошла в 9:00 из-за связи с Telegram.',
  en: 'Re-send: the 9:00 summary did not get through because Telegram was unreachable.',
}

export type TelegramDeliveryState = {
  lastAlertFingerprint: string | null
  lastDigestDate: string | null
  lastDataAlertAt?: string | null
}

export type TelegramDeliveryStore = {
  get(telegramUserId: string): Promise<TelegramDeliveryState | undefined>
  update(telegramUserId: string, patch: Partial<TelegramDeliveryState>, at: string): Promise<void>
}

/** Extra critical signals share the same durable fingerprint as built-in Telegram alerts. */
export type ExtraAlert = {
  keys: readonly string[]
  compose: (freshKeys: ReadonlySet<string>) => string
  /** Optional one-tap actions for the fresh items, shown above «Посмотреть в AERA». */
  actions?: (freshKeys: ReadonlySet<string>) => ReadonlyArray<AlertAction>
  /** True inside the recipient's quiet hours: keys stay current, nothing is sent now. */
  hold?: boolean
  /** Called after the message was sent, for a delivery receipt. */
  onDelivered?: (freshKeys: ReadonlySet<string>) => Promise<void>
}

export type AlertAction = { text: string; callback_data: string }

type ExtraAlertInput = {
  repo: WorkspaceRepository
  workspace: Workspace
  /** The AERA user the Telegram account belongs to (per-user visibility and opt-in). */
  userId: string
  role: WorkspaceRole
  lang: Lang
  at: Date
}
export type ExtraAlertProvider = (input: ExtraAlertInput) => Promise<ReadonlyArray<ExtraAlert>>

/**
 * Production composition can add one global source without starting another Telegram scheduler.
 * The normal per-scheduler source (calls/risk) remains intact and both share the same fingerprint.
 */
let configuredExtraAlerts: ExtraAlertProvider | undefined
export function configureTelegramExtraAlerts(provider: ExtraAlertProvider | undefined): void {
  configuredExtraAlerts = provider
}

type SchedulerOptions = {
  /** Identity authority check: disabled/deleted AERA users must receive no bot messages. */
  isUserActive?: (userId: string) => Promise<boolean>
  /** True for a workspace frozen after its trial: it receives no digests or alerts. */
  isFrozen?: (workspaceId: string) => Promise<boolean>
  tenantStore: TenantStore
  telegramStore: TelegramStore
  deliveryStore?: TelegramDeliveryStore
  config: TelegramRuntimeConfig
  now?: () => Date
  intervalMs?: number
  extraAlerts?: ExtraAlertProvider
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

async function send(
  config: TelegramRuntimeConfig,
  chatId: string,
  text: string,
  lang: Lang,
  actions: ReadonlyArray<AlertAction> = [],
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
          ...actions.map((action) => [{ text: action.text, callback_data: action.callback_data }]),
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

/**
 * Separate delivered keys by workspace. Legacy untagged keys belong to the current workspace so
 * an upgrade never immediately repeats everything. Keys for other workspaces are preserved.
 */
export function splitFingerprint(
  fingerprint: string | null | undefined,
  workspaceId: string,
): { mine: Set<string>; others: string[] } {
  const mine = new Set<string>()
  const others: string[] = []
  for (const entry of fingerprint?.split('|') ?? []) {
    if (!entry) continue
    const tag = entry.indexOf(WORKSPACE_TAG)
    if (tag < 0) mine.add(entry)
    else if (entry.slice(0, tag) === workspaceId) mine.add(entry.slice(tag + 1))
    else others.push(entry)
  }
  return { mine, others }
}

export function startTelegramNotificationScheduler(options: SchedulerOptions): () => void {
  const now = options.now ?? (() => new Date())
  const intervalMs = options.intervalMs ?? 5 * 60_000
  const memory = new Map<string, TelegramDeliveryState>()
  let running = false

  const getState = async (telegramUserId: string) =>
    (await options.deliveryStore?.get(telegramUserId)) ??
    memory.get(telegramUserId) ?? {
      lastAlertFingerprint: null,
      lastDigestDate: null,
      lastDataAlertAt: null,
    }

  const setState = async (
    telegramUserId: string,
    patch: Partial<TelegramDeliveryState>,
    at: string,
  ) => {
    if (options.deliveryStore) await options.deliveryStore.update(telegramUserId, patch, at)
    const current = memory.get(telegramUserId) ?? {
      lastAlertFingerprint: null,
      lastDigestDate: null,
      lastDataAlertAt: null,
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
          // Bot delivery must honor the AERA identity authority, not just membership.
          if (options.isUserActive && !(await options.isUserActive(account.userId))) continue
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
          if ((workspace.status ?? 'active') !== 'active') continue
          const state = await getState(account.telegramUserId)
          const lang = account.language

          const local = localDateHour(at, workspace.timezone)
          // The summary goes out at 9:00. If Telegram was unreachable then, it is sent later the
          // same day (until 21:00) with a re-send note; a newly linked account waits for 9:00.
          const digestCatchUp = local.hour > 9 && local.hour < 21 && state.lastDigestDate !== null
          const digestDue =
            account.digestEnabled &&
            (local.hour === 9 || digestCatchUp) &&
            state.lastDigestDate !== local.date
          // The analysis is the expensive part of a sweep: run it only when something may be sent.
          if (!account.criticalAlertsEnabled && !digestDue) continue
          const window = windowFor(at, WINDOW_DAYS, workspace.entitlements.historyDays)
          const analysis = await analyzeWorkspace(repo, {
            period: window.period,
            comparison: window.comparison,
            now: at,
          })

          if (account.criticalAlertsEnabled) {
            const suppression = await loadSuppressionMatcher(repo, at)
            const issues = await repo.listDataQualityIssues()
            const liveConnectionIds = new Set(analysis.connections.map((source) => source.id))
            const allDataKeys = [
              ...issues
                .filter(
                  (issue) =>
                    (issue.severity === 'critical' || issue.severity === 'high') &&
                    (!issue.connectionId || liveConnectionIds.has(issue.connectionId)),
                )
                .map((issue) => `issue:${issue.id}`),
              ...analysis.connections
                .filter((connection) =>
                  ['action_required', 'rate_limited'].includes(connection.health.status),
                )
                .map((connection) => `connection:${connection.id}:${connection.health.status}`),
            ]
            const dataKeys = allDataKeys.filter((key) => !suppression.isKeySuppressed(key))
            // Rolling-window signals are keyed by local day; mature-period reconciliation and
            // CAC-plan signals use stable period-scoped ids through signalAlertKey().
            const signalKey = (insight: (typeof analysis.insights)[number]) =>
              signalAlertKey(insight, local.date)
            const signals = analysis.insights.filter(
              (insight) =>
                insight.severity === 'critical' &&
                BUSINESS_SIGNALS.has(insight.type) &&
                !suppression.isKeySuppressed(signalKey(insight)),
            )
            const input = {
              repo,
              workspace,
              userId: account.userId,
              role: membership.role,
              lang,
              at,
            }
            const extras = [
              ...((await options.extraAlerts?.(input)) ?? []),
              ...((await configuredExtraAlerts?.(input)) ?? []),
            ]
              .map((extra) => ({
                ...extra,
                keys: extra.keys.filter((key) => !suppression.isKeySuppressed(key)),
              }))
              .filter((extra) => extra.keys.length > 0)
            const extraKeys = extras.flatMap((extra) => extra.keys)
            const stored = splitFingerprint(state.lastAlertFingerprint, workspace.id)
            const known = stored.mine
            // Keep a delivered CAC key while the same mature business period remains current,
            // even if a late correction temporarily removes the breach. If it returns in that
            // period, "once per period" still means once. A newer mature period prunes the key.
            const activeCacPeriodKey = analysis.cacPlan
              ? `signal:CAC_PLAN_EXCEEDED:${analysis.cacPlan.period.from}`
              : null
            const current = [
              ...dataKeys,
              ...signals.map(signalKey),
              ...extraKeys,
              ...(activeCacPeriodKey ? [activeCacPeriodKey] : []),
            ]
            // Delivered keys are remembered after every successful send, so a failure of a
            // later message never makes an earlier one repeat.
            const delivered = new Set(current.filter((key) => known.has(key)))
            const remember = (keys: string[]) =>
              setState(
                account.telegramUserId,
                {
                  lastAlertFingerprint:
                    [
                      ...stored.others,
                      ...[...new Set([...delivered, ...keys])].map(
                        (key) => `${workspace.id}${WORKSPACE_TAG}${key}`,
                      ),
                    ]
                      .sort()
                      .join('|') || null,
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
            // Report the CURRENT set of problems once per customer-selected interval.
            // Newly discovered issues are batched until due; never acknowledge them early.
            const sendData =
              dataKeys.length > 0 &&
              isDataAlertDue(state.lastDataAlertAt, account.dataAlertIntervalMinutes, at)
            if (sendData) {
              const issueCount = dataKeys.filter((key) => key.startsWith('issue:')).length
              const brokenCount = dataKeys.length - issueCount
              const alertedIssues = issues.filter((issue) => dataKeys.includes(`issue:${issue.id}`))
              const alertedBroken = analysis.connections.filter((connection) =>
                dataKeys.includes(`connection:${connection.id}:${connection.health.status}`),
              )
              await send(
                options.config,
                account.telegramUserId,
                composeDataProblemAlert(
                  workspace.name,
                  issueCount,
                  brokenCount,
                  lang,
                  dataProblemSources(analysis.connections, alertedIssues, alertedBroken),
                  workspace.timezone,
                ),
                lang,
              )
              await remember(dataKeys)
              await setState(
                account.telegramUserId,
                { lastDataAlertAt: at.toISOString() },
                at.toISOString(),
              )
            } else if (dataKeys.length === 0 && state.lastDataAlertAt) {
              // Resolution resets the clock; a later independent problem can alert immediately.
              await setState(account.telegramUserId, { lastDataAlertAt: null }, at.toISOString())
            }
            let sentExtra = false
            for (const extra of extras) {
              const freshKeys = new Set(extra.keys.filter((key) => !known.has(key)))
              if (freshKeys.size === 0 || extra.hold) continue
              await send(
                options.config,
                account.telegramUserId,
                extra.compose(freshKeys),
                lang,
                extra.actions?.(freshKeys) ?? [],
              )
              await remember([...freshKeys])
              sentExtra = true
              await extra.onDelivered?.(freshKeys).catch(() => undefined)
            }
            // Resolved problems are forgotten, so a recurrence is reported again. The active
            // mature CAC-period key above is deliberately retained until a newer period takes over.
            const stale = [...known].some((key) => !current.includes(key))
            if (stale && fresh.length === 0 && !sendData && !sentExtra) await remember([])
          }

          if (digestDue) {
            const salesRead = workspaceRoleHasPermission(membership.role, 'sales.read')
            const digest = composeDigest(
              analysis,
              {
                kpis: (await resolveUserKpis(repo, account.userId, analysis)).keys,
                periodLabel: comparisonLabel(window.days, lang),
                extraLines: salesRead
                  ? [
                      await dealCycleDigest(repo, at, lang),
                      ...(await nextStepDigest(repo, account.userId, workspace.timezone, at, lang)),
                    ]
                  : [],
              },
              lang,
            )
            await send(
              options.config,
              account.telegramUserId,
              local.hour > 9 ? `<i>${escapeHtml(RESEND_DIGEST[lang])}</i>\n\n${digest}` : digest,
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
