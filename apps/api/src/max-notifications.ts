import type { MaxStore } from '@aera/db'
import type { DeliveryResult } from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import { analyzeWorkspace } from '@aera/semantic-layer'
import { isDataAlertDue } from './data-alert-frequency'
import { plainText } from './notifications'
import { loadSuppressionMatcher } from './signal-suppression'
import { composeDataProblemAlert, dataProblemSources, windowFor } from './telegram-text'

export type MaxDataAlertSchedulerOptions = {
  tenantStore: TenantStore
  maxStore: MaxStore
  send: (chatId: string, text: string) => Promise<DeliveryResult>
  isUserActive?: (userId: string) => Promise<boolean>
  isFrozen?: (workspaceId: string) => Promise<boolean>
  /** Existing cabinet controls for MAX as a channel and data problems as a kind. */
  shouldNotify?: (userId: string) => Promise<boolean>
  now?: () => Date
  intervalMs?: number
  initialDelayMs?: number
}

/**
 * MAX owns current data-quality warnings; cabinet notification copies must NOT also forward
 * data_problem events to MAX. Every recipient gets at most one summary per selected interval.
 * This scans live issues, not a backlog of ten-minute notification snapshots.
 */
export function startMaxDataAlertScheduler(options: MaxDataAlertSchedulerOptions): () => void {
  const now = options.now ?? (() => new Date())
  let running = false
  let stopped = false

  const sweep = async () => {
    if (running || stopped) return
    running = true
    try {
      const at = now()
      for (const account of await options.maxStore.listAccounts()) {
        if (account.stoppedAt || !account.notificationsEnabled || !account.criticalAlertsEnabled)
          continue
        try {
          if (options.isUserActive && !(await options.isUserActive(account.userId))) continue
          if (options.shouldNotify && !(await options.shouldNotify(account.userId))) continue
          const membership = (await options.tenantStore.listMemberships(account.userId)).find(
            (item) => item.workspaceId === account.workspaceId && item.status === 'active',
          )
          if (!membership || (await options.isFrozen?.(account.workspaceId))) continue

          const repo = await options.tenantStore.forWorkspace(account.workspaceId)
          const workspace = await repo.getWorkspace()
          if ((workspace.status ?? 'active') !== 'active') continue

          const window = windowFor(at, 7, workspace.entitlements.historyDays)
          const analysis = await analyzeWorkspace(repo, {
            period: window.period,
            comparison: window.comparison,
            now: at,
          })
          const suppression = await loadSuppressionMatcher(repo, at)
          const liveIds = new Set(analysis.connections.map((source) => source.id))
          const issues = (await repo.listDataQualityIssues()).filter(
            (issue) =>
              (issue.severity === 'critical' || issue.severity === 'high') &&
              (!issue.connectionId || liveIds.has(issue.connectionId)) &&
              !suppression.isKeySuppressed(`issue:${issue.id}`),
          )
          const broken = analysis.connections.filter(
            (connection) =>
              ['action_required', 'rate_limited'].includes(connection.health.status) &&
              !suppression.isKeySuppressed(
                `connection:${connection.id}:${connection.health.status}`,
              ),
          )

          if (issues.length + broken.length === 0) {
            // Clear the clock only when the currently observable problem set has resolved.
            if (account.lastDataAlertAt)
              await options.maxStore.updateDeliveryState(
                account.maxUserId,
                { lastDataAlertAt: null },
                at.toISOString(),
              )
            continue
          }
          if (!isDataAlertDue(account.lastDataAlertAt, account.dataAlertIntervalMinutes, at))
            continue

          const message = plainText(
            composeDataProblemAlert(
              workspace.name,
              issues.length,
              broken.length,
              account.language,
              dataProblemSources(analysis.connections, issues, broken),
              workspace.timezone,
            ),
          )
          const result = await options.send(account.chatId, message)
          // An unknown outcome may already be delivered. Do not blindly retry before the next
          // chosen interval; an explicit rate limit is safe to retry on a later sweep.
          if (result.kind !== 'retryable')
            await options.maxStore.updateDeliveryState(
              account.maxUserId,
              { lastDataAlertAt: at.toISOString() },
              at.toISOString(),
            )
        } catch (error) {
          console.error(
            '[max] data warning account failed:',
            error instanceof Error ? error.message : 'unknown',
          )
        }
      }
    } finally {
      running = false
    }
  }

  const timer = setInterval(() => void sweep(), options.intervalMs ?? 5 * 60_000)
  timer.unref()
  const initial = setTimeout(() => void sweep(), options.initialDelayMs ?? 20_000)
  initial.unref()
  return () => {
    stopped = true
    clearInterval(timer)
    clearTimeout(initial)
  }
}
