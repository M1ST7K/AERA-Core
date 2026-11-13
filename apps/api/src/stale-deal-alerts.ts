import { randomUUID } from 'node:crypto'
import {
  inQuietHours,
  workspaceRoleHasPermission,
  type StaleDeal,
  type Workspace,
  type WorkspaceRole,
} from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import { loadStaleDeals } from './stale-deals'
import { loadSuppressionMatcher, staleDealEvent } from './signal-suppression'
import type { ExtraAlert } from './telegram-notifications'
import { escapeHtml, type Lang } from './telegram-text'

/**
 * R04 delivery: stale deals go only to the recipients the owner named in the policy (the head of
 * sales), in Telegram and MAX, outside quiet hours. Each delivered message leaves an audit receipt.
 */

const SHOWN = 5

export const staleDealAlertKey = (deal: Pick<StaleDeal, 'recordId' | 'stageId'>) =>
  `stale:${deal.recordId}:${deal.stageId}`

export function localHour(at: Date, timeZone: string): number {
  const hour = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    hourCycle: 'h23',
  }).format(at)
  return Number(hour)
}

function money(minor: number, currency: string, lang: Lang) {
  return new Intl.NumberFormat(lang === 'ru' ? 'ru-RU' : 'en-US', {
    style: 'currency',
    currency,
    maximumFractionDigits: 0,
  }).format(minor / 100)
}

export function staleDealAlertText(
  workspaceName: string,
  deals: readonly StaleDeal[],
  lang: Lang,
  html: boolean,
): string {
  const esc = (value: unknown) => (html ? escapeHtml(value) : String(value))
  const bold = (value: string) => (html ? `<b>${value}</b>` : value)
  const ru = lang === 'ru'
  const lines = deals.slice(0, SHOWN).map((deal) => {
    const name = esc(deal.label ?? (ru ? 'Сделка без названия' : 'Untitled deal'))
    const stage = deal.stageName ? `${esc(deal.stageName)}, ` : ''
    const days = ru
      ? `${deal.idleDays} дн. (норма ${deal.thresholdDays})`
      : `${deal.idleDays} d (limit ${deal.thresholdDays})`
    const amount =
      deal.expectedValueMinor !== null && deal.currency
        ? ` · ${esc(money(deal.expectedValueMinor, deal.currency, lang))}`
        : ''
    const fields =
      deal.missingFields.length > 0
        ? ru
          ? ` · не заполнено: ${esc(deal.missingFields.join(', '))}`
          : ` · missing: ${esc(deal.missingFields.join(', '))}`
        : ''
    const lower = deal.evidence === 'observed' ? (ru ? ' (не меньше)' : ' (at least)') : ''
    return `• ${name} — ${stage}${days}${lower}${amount}${fields}`
  })
  const more =
    deals.length > SHOWN
      ? [ru ? `…и ещё ${deals.length - SHOWN}` : `…and ${deals.length - SHOWN} more`]
      : []
  const title = ru
    ? `Сделки без движения · ${esc(workspaceName)}`
    : `Stale deals · ${esc(workspaceName)}`
  const lead = ru
    ? `${deals.length} ${deals.length === 1 ? 'сделка стоит' : 'сделок стоят'} на этапе дольше нормы:`
    : `${deals.length} deal${deals.length === 1 ? '' : 's'} stuck in a stage past the limit:`
  return [bold(title), lead, ...lines, ...more].join('\n')
}

export type StaleDealDelivery = {
  /** Current alert keys; empty when this user is not a recipient. */
  keys: string[]
  deals: StaleDeal[]
  /** Inside quiet hours: keys stay current, nothing is sent until the window ends. */
  hold: boolean
}

export async function staleDealDelivery(input: {
  repo: WorkspaceRepository
  workspace: Workspace
  userId: string
  role: WorkspaceRole
  at: Date
}): Promise<StaleDealDelivery> {
  const none = { keys: [], deals: [], hold: false }
  if (!workspaceRoleHasPermission(input.role, 'sales.read')) return none
  const stored = await input.repo.getStaleDealPolicy()
  // Opt-in: with no saved policy nobody is a recipient.
  if (!stored || !stored.policy.recipients.includes(input.userId)) return none
  const scan = await loadStaleDeals(input.repo, input.at)
  // Closed or excluded events and exclusion rules never reach Telegram/MAX again.
  const suppression = await loadSuppressionMatcher(input.repo, input.at)
  const deals = scan.deals.filter(
    (deal) => !suppression.isSuppressed(staleDealEvent(deal, staleDealAlertKey(deal))),
  )
  return {
    keys: deals.map(staleDealAlertKey),
    deals,
    hold: inQuietHours(stored.policy.quietHours, localHour(input.at, input.workspace.timezone)),
  }
}

export async function recordStaleDealReceipt(
  repo: WorkspaceRepository,
  input: { userId: string; channel: 'telegram' | 'max'; count: number; at: Date },
): Promise<void> {
  await repo.appendAudit({
    id: `audit_${randomUUID()}`,
    actorId: 'system',
    action: 'stale_deal_alert_delivered',
    targetType: 'user',
    targetId: input.userId,
    at: input.at.toISOString(),
    details: { channel: input.channel, count: String(input.count) },
  })
}

/** Telegram extra-alert source: one message with the fresh stale deals for a recipient. */
export function staleDealTelegramAlerts(now: () => Date = () => new Date()) {
  return async (input: {
    repo: WorkspaceRepository
    workspace: Workspace
    userId: string
    role: WorkspaceRole
    lang: Lang
  }): Promise<ExtraAlert[]> => {
    const at = now()
    const delivery = await staleDealDelivery({ ...input, at })
    if (delivery.keys.length === 0) return []
    const byKey = new Map(delivery.deals.map((deal) => [staleDealAlertKey(deal), deal]))
    return [
      {
        keys: delivery.keys,
        hold: delivery.hold,
        compose: (fresh) =>
          staleDealAlertText(
            input.workspace.name,
            [...fresh].flatMap((key) => byKey.get(key) ?? []),
            input.lang,
            true,
          ),
        onDelivered: (fresh) =>
          recordStaleDealReceipt(input.repo, {
            userId: input.userId,
            channel: 'telegram',
            count: fresh.size,
            at,
          }),
      },
    ]
  }
}
