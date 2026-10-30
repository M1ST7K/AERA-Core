import type { CrmStore, MaxStore } from '@aera/db'
import { workspaceRoleHasPermission } from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import { loadCallsWithoutDeal } from './call-followup'
import type { MaxClient } from './max'
import { alertKeyHash } from './telegram-notifications'

const DEFAULT_INTERVAL_MS = 5 * 60_000

export type MaxCallFollowupSchedulerOptions = {
  tenantStore: TenantStore
  maxStore: MaxStore
  crm: CrmStore
  client: Pick<MaxClient, 'sendText'>
  isFrozen?: (workspaceId: string) => Promise<boolean>
  now?: () => Date
  intervalMs?: number
}

function message(
  workspace: string,
  hours: number,
  items: ReadonlyArray<{ masked: string; calls: number; missed: number }>,
  lang: 'ru' | 'en',
): string {
  if (lang === 'en') {
    const rows = items.map(
      (item) =>
        `• ${item.masked} — ${item.calls} call${item.calls === 1 ? '' : 's'}${item.missed ? `, ${item.missed} missed` : ''}`,
    )
    return [
      `AERA · ${workspace}`,
      `Incoming call, but no lead or deal after ${hours}h`,
      ...rows,
      'Open AERA to assign the follow-up. Numbers are masked in messenger notifications.',
    ].join('\n')
  }
  const rows = items.map(
    (item) =>
      `• ${item.masked} — звонков: ${item.calls}${item.missed ? `, пропущено: ${item.missed}` : ''}`,
  )
  return [
    `AERA · ${workspace}`,
    `Входящий звонок, но лида или сделки нет спустя ${hours} ч`,
    ...rows,
    'Откройте AERA, чтобы назначить действие. В мессенджере номера показываются только маской.',
  ].join('\n')
}

/** One deterministic MAX sweep, exported so delivery/dedupe is covered without timer sleeps. */
export async function runMaxCallFollowupSweep(
  options: MaxCallFollowupSchedulerOptions,
  at = (options.now ?? (() => new Date()))(),
): Promise<void> {
  const accounts = await options.maxStore.listAccounts()
  for (const account of accounts) {
    if (!account.notificationsEnabled || !account.criticalAlertsEnabled || account.stoppedAt) continue
    try {
      const membership = (await options.tenantStore.listMemberships(account.userId)).find(
        (item) => item.workspaceId === account.workspaceId && item.status === 'active',
      )
      if (!membership || !workspaceRoleHasPermission(membership.role, 'sales.read')) continue
      if (await options.isFrozen?.(account.workspaceId)) continue
      const repo = await options.tenantStore.forWorkspace(account.workspaceId)
      const workspace = await repo.getWorkspace()
      if ((workspace.status ?? 'active') !== 'active') continue

      const { hours, items } = await loadCallsWithoutDeal(repo, options.crm, workspace, at)
      const keyed = items.map((item) => ({ key: alertKeyHash('call', item.phoneKey), item }))
      const previous = new Set(account.lastAlertFingerprint?.split('|').filter(Boolean) ?? [])
      const fresh = keyed.filter(({ key }) => !previous.has(key))
      if (fresh.length > 0) {
        const delivery = await options.client.sendText(
          account.chatId,
          message(
            workspace.name,
            hours,
            fresh.map(({ item }) => item),
            account.language,
          ),
        )
        if (delivery.status !== 'accepted')
          throw new Error(`MAX call follow-up delivery ${delivery.status}`)
      }

      const retained = [...previous].filter((key) => !key.startsWith('call:'))
      const current = [...new Set([...retained, ...keyed.map(({ key }) => key)])].sort()
      const fingerprint = current.join('|') || null
      if (fingerprint !== account.lastAlertFingerprint)
        await options.maxStore.updateDeliveryState(
          account.maxUserId,
          { lastAlertFingerprint: fingerprint },
          at.toISOString(),
        )
    } catch (error) {
      console.error(
        '[max] call follow-up account failed:',
        error instanceof Error ? error.message : 'unknown',
      )
    }
  }
}

/**
 * MAX counterpart of the Telegram extra-alert hook for ТЗ 6. It intentionally keeps only hashed
 * phone keys in delivery state. Existing non-call alert keys are preserved so later common-channel
 * delivery (ТЗ 12) can share the same state safely.
 */
export function startMaxCallFollowupScheduler(options: MaxCallFollowupSchedulerOptions): () => void {
  const now = options.now ?? (() => new Date())
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS
  let running = false
  const sweep = async () => {
    if (running) return
    running = true
    try {
      await runMaxCallFollowupSweep(options, now())
    } finally {
      running = false
    }
  }
  const timer = setInterval(() => void sweep(), intervalMs)
  timer.unref()
  const initial = setTimeout(() => void sweep(), 20_000)
  initial.unref()
  return () => {
    clearInterval(timer)
    clearTimeout(initial)
  }
}
