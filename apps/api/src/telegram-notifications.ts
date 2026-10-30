import { createHash } from 'node:crypto'
import type { TelegramStore } from '@aera/db'
import type { Workspace, WorkspaceRole } from '@aera/domain'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import { analyzeWorkspace, resolveUserKpis } from '@aera/semantic-layer'
import type { TelegramRuntimeConfig } from './telegram'
import {
  BUSINESS_SIGNALS,
  signalAlertKey,
  composeDataProblemAlert,
  composeDigest,
  composeSignalAlert,
  comparisonLabel,
  windowFor,
  type Lang,
} from './telegram-text'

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
  /** True for a workspace frozen after its trial: it receives no digests or alerts. */
  isFrozen?: (workspaceId: string) => Promise<boolean>
  tenantStore: TenantStore
  telegramStore: TelegramStore
  deliveryStore?: TelegramDeliveryStore
  config: TelegramRuntimeConfig
  now?: () => Date
  intervalMs?: number
  /**
   * More critical alerts of the workspace, each item with a stable key. An item is sent once
   * while its key persists. Only called for accounts with critical alerts on.
   */
  extraAlerts?: (input: {
    repo: WorkspaceRepository
    workspace: Workspace
    userId: string
    role: WorkspaceRole
    lang: Lang
    at: Date
  }) => Promise<ReadonlyArray<ExtraAlert>>
}

/** A group of alert keys sent as one message; `compose` gets only the fresh keys. */
export type ExtraAlert = {
  keys: readonly string[]
  compose: (freshKeys: ReadonlySet<string>) => string
}

type ExtraAlertsHook = NonNullable<SchedulerOptions['extraAlerts']>

/** Runs several alert sources; a failing source is logged and the others are still sent. */
export function combineAlerts(...hooks: ExtraAlertsHook[]): ExtraAlertsHook {
  return async (input) => {
    const all: ExtraAlert[] = []
    for (const hook of hooks) {
      try {
        all.push(...(await hook(input)))
      } catch (error) {
        console.error(
          '[telegram] extra alert failed:',
          error instanceof Error ? error.message : 'unknown',
        )
      }
    }
    return all
  }
}

/** Alert keys must not keep personal data (phone numbers) in the delivery state. */
const WORKSPACE_TAG = '#'

/**
 * The delivered alert keys of one workspace, and the stored entries of the others. An entry
 * without a workspace tag predates the tags and belongs to the account's current workspace.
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

export function alertKeyHash(prefix: string, value: string): string {
  return `${prefix}:${createHash('sha256').update(value).digest('hex').slice(0, 16)}`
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
            // Business signals are keyed by type and local day: a persisting change is reported
            // once a day. Data and integration problems are reported once until they change.
            const signals = analysis.insights.filter(
              (insight) => insight.severity === 'critical' && BUSINESS_SIGNALS.has(insight.type),
            )
            const signalKey = (insight: (typeof signals)[number]) =>
              signalAlertKey(insight, local.date)
            const extras =
              (await options.extraAlerts?.({
                repo,
                workspace,
                userId: account.userId,
                role: membership.role,
                lang,
                at,
              })) ?? []
            const extraKeys = extras.flatMap((extra) => extra.keys)
            const current = [...dataKeys, ...signals.map(signalKey), ...extraKeys]
            // Keys are stored with their workspace, so switching to another workspace and back
            // neither forgets nor repeats what was already sent for this one.
            const stored = splitFingerprint(state.lastAlertFingerprint, workspace.id)
            const known = stored.mine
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
            let sentExtra = false
            for (const extra of extras) {
              const freshKeys = new Set(extra.keys.filter((key) => !known.has(key)))
              if (freshKeys.size === 0) continue
              await send(options.config, account.telegramUserId, extra.compose(freshKeys), lang)
              await remember([...freshKeys])
              sentExtra = true
            }
            // Resolved problems are forgotten, so a recurrence is reported again.
            const stale = [...known].some((key) => !current.includes(key))
            if (stale && fresh.length === 0 && newData.length === 0 && !sentExtra)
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
