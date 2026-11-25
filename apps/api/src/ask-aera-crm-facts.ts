import type { AccessPolicyStore, CrmDealPeriodTotal, CrmDealTotal, CrmStore } from '@aera/db'
import {
  canAccessCrmRecord,
  crmDisplayName,
  recordListFilter,
  type CrmDeal,
  type CrmObjectType,
  type CrmRecord,
  type CrmStage,
  type WorkspaceRole,
} from '@aera/domain'
import { askModelCrmRecord } from './ask-aera-model-pii'
import { loadAccessActor } from './record-access'

/**
 * Facts from Aera's own CRM (deals and clients created in the cabinet, from chats, bookings and
 * imports) for Ask AERA. Totals are counted in the database, so the answer covers every record
 * whether there are 100 deals or 100 000; only the few rows a question names are listed.
 * User decision 11.11.2026: deals, clients and sums may be sent to the model — only the records
 * the asking member may read in the CRM itself, with contact channels masked (ask-aera-model-pii).
 */

export type AskCrmReader = Pick<
  CrmStore,
  'dealTotals' | 'dealPeriodTotals' | 'listRecords' | 'listPipelines' | 'listStages'
>

declare const scopedForModel: unique symbol
/**
 * A CRM reader already limited to one actor's record scope and projected for the model. Only
 * `askModelCrmReader` makes one, so a fact builder cannot read the raw store by mistake.
 */
export type AskModelCrmReader = AskCrmReader & {
  readonly [scopedForModel]: true
  /** Whether the actor's deal scope is every deal, a subset, or none. */
  readonly dealVisibility: 'all' | 'limited' | 'none'
}

/** Owner ids a list may return; undefined = every owner, [] = none. */
type OwnerScope = readonly string[] | undefined

const narrow = (requested: OwnerScope, allowed: OwnerScope): OwnerScope =>
  allowed === undefined
    ? requested
    : requested === undefined
      ? allowed
      : requested.filter((id) => allowed.includes(id))

/**
 * The CRM as the actor sees it in the cabinet: the same role check and record-scope filter as
 * `GET /crm/:type` and the deal forecast (loadAccessActor + recordListFilter), applied before
 * totals and pages, and every record projected through `askModelCrmRecord`. Null when the role
 * cannot read CRM records at all.
 */
export async function askModelCrmReader(input: {
  reader: AskCrmReader
  policies: AccessPolicyStore
  workspaceId: string
  actorId: string
  role: WorkspaceRole
}): Promise<AskModelCrmReader | null> {
  const { reader, workspaceId } = input
  if (!canAccessCrmRecord(input.role, 'read')) return null
  const { actor, teams } = await loadAccessActor(
    input.policies.forWorkspace(workspaceId),
    input.actorId,
    input.role,
  )
  const scope = (type: CrmObjectType): OwnerScope => {
    const filter = recordListFilter(actor, type, teams, 'read')
    return filter.kind === 'all' ? undefined : filter.kind === 'none' ? [] : filter.ownerIds
  }
  const owners = { deal: scope('deal'), contact: scope('contact'), company: scope('company') }
  const withOwners = <T extends { ownerUserIds?: readonly string[] }>(
    options: T,
    allowed: OwnerScope,
  ): T => {
    const ownerUserIds = narrow(options.ownerUserIds, allowed)
    return ownerUserIds === undefined ? options : { ...options, ownerUserIds }
  }
  const bound = (ws: string) => {
    if (ws !== workspaceId) throw new Error('Ask CRM reader is bound to another workspace')
    return ws
  }
  const scoped: AskCrmReader = {
    listPipelines: async (ws) => reader.listPipelines(bound(ws)),
    listStages: async (ws, pipelineId) => reader.listStages(bound(ws), pipelineId),
    dealTotals: async (ws, options) =>
      reader.dealTotals(bound(ws), withOwners(options, owners.deal)),
    dealPeriodTotals: async (ws, options) =>
      reader.dealPeriodTotals(bound(ws), withOwners(options, owners.deal)),
    listRecords: async (ws, type, query) => {
      const page = await reader.listRecords(bound(ws), type, withOwners(query, owners[type]))
      return { ...page, items: page.items.map(askModelCrmRecord) }
    },
  }
  const dealVisibility =
    owners.deal === undefined ? 'all' : owners.deal.length === 0 ? 'none' : 'limited'
  return { ...scoped, dealVisibility } as AskModelCrmReader
}

const DAY = 86_400_000
const STOP = new Set(
  (
    'какой какая какие каких сколько много есть меня мои мой моих наш наши сделка сделки сделок клиент ' +
    'клиенты клиентов клиента сделку заказ заказы неделю месяц месяца год году день покажи скажи список ' +
    'топ сейчас нужно надо что это для как где когда или про при было будет самый самые больше всего ' +
    'открытые открытых последние последних воронка воронке воронки этапе этап менеджер менеджера the and what how'
  ).split(' '),
)

function money(minor: number, currency: string): string {
  const text = (minor / 100)
    .toLocaleString('ru-RU', { maximumFractionDigits: 2 })
    .replace(/[  ]/g, ' ')
  return currency === 'RUB' ? `${text} ₽` : `${text} ${currency}`
}

function words(text: string): string[] {
  return [
    ...new Set(
      text
        .toLowerCase()
        .replace(/ё/g, 'е')
        .split(/[^\p{L}\p{N}@.+-]+/u)
        .filter((word) => word.length >= 3 && !STOP.has(word)),
    ),
  ].slice(0, 4)
}

export async function crmFactsText(input: {
  reader: AskModelCrmReader
  workspaceId: string
  currency: string
  question: string
  at: Date
  /** Display names of members, for «чьи сделки». */
  ownerName?: (userId: string) => Promise<string | null>
}): Promise<string> {
  const { reader, workspaceId, currency } = input
  const stages = new Map<string, CrmStage>()
  const pipelines = await reader.listPipelines(workspaceId)
  for (const stage of await reader.listStages(workspaceId)) stages.set(stage.id, stage)
  const pipelineName = new Map(pipelines.map((pipeline) => [pipeline.id, pipeline.name]))
  const kind = (stageId: string) => stages.get(stageId)?.kind ?? 'open'
  if (reader.dealVisibility === 'none')
    return "Aera CRM deals: not available with this member's record access."
  const totals = await reader.dealTotals(workspaceId, { currency })
  if (!totals.length) return 'Aera CRM deals: none yet.'

  const names = new Map<string, string>()
  const owner = async (id: string | null) => {
    if (!id) return 'без ответственного'
    if (!names.has(id)) names.set(id, (await input.ownerName?.(id)) ?? 'сотрудник')
    return names.get(id)!
  }

  const lines: string[] = [
    reader.dealVisibility === 'limited'
      ? "Aera CRM (deals and clients kept in the cabinet itself; only the records this member's access allows, totals cover only those):"
      : 'Aera CRM (deals and clients kept in the cabinet itself):',
  ]
  const open = totals.filter((row) => kind(row.stageId) === 'open')
  const sum = (rows: readonly CrmDealTotal[]) =>
    rows.reduce(
      (acc, row) => ({ count: acc.count + row.count, minor: acc.minor + row.amountMinor }),
      {
        count: 0,
        minor: 0,
      },
    )
  const openSum = sum(open)
  lines.push(
    `Open deals: ${openSum.count}, known amount ${money(openSum.minor, currency)} (deals without an amount are not counted as zero).`,
  )
  const byStage = new Map<string, { count: number; minor: number }>()
  for (const row of open) {
    const current = byStage.get(row.stageId) ?? { count: 0, minor: 0 }
    current.count += row.count
    current.minor += row.amountMinor
    byStage.set(row.stageId, current)
  }
  for (const [stageId, value] of [...byStage]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 12)) {
    const stage = stages.get(stageId)
    const where = stage
      ? `${pipelineName.get(stage.pipelineId) ?? 'воронка'} → ${stage.name}`
      : 'этап'
    lines.push(`- ${where}: ${value.count} deals, ${money(value.minor, currency)}`)
  }
  const byOwner = new Map<string | null, { count: number; minor: number }>()
  for (const row of open) {
    const current = byOwner.get(row.ownerUserId) ?? { count: 0, minor: 0 }
    current.count += row.count
    current.minor += row.amountMinor
    byOwner.set(row.ownerUserId, current)
  }
  if (byOwner.size > 1 || !byOwner.has(null)) {
    lines.push('Open deals by owner:')
    for (const [id, value] of [...byOwner].sort((a, b) => b[1].minor - a[1].minor).slice(0, 10))
      lines.push(`- ${await owner(id)}: ${value.count} deals, ${money(value.minor, currency)}`)
  }

  const window = async (days: number) =>
    reader.dealPeriodTotals(workspaceId, {
      from: new Date(input.at.getTime() - days * DAY).toISOString(),
      to: new Date(input.at.getTime() + 60_000).toISOString(),
      currency,
    })
  const summarise = (rows: readonly CrmDealPeriodTotal[]) => {
    let created = 0
    let won = 0
    let wonMinor = 0
    let wonUnknown = 0
    let lost = 0
    for (const row of rows) {
      created += row.created
      if (kind(row.stageId) === 'won') {
        won += row.closed
        wonMinor += row.closedAmountMinor
        wonUnknown += row.closedAmountUnknown
      } else if (kind(row.stageId) === 'lost') lost += row.closed
    }
    return `new ${created}, won ${won} for ${money(wonMinor, currency)}${wonUnknown ? ` (+${wonUnknown} won without an amount)` : ''}, lost ${lost}`
  }
  lines.push(`Last 7 days: ${summarise(await window(7))}.`)
  lines.push(`Last 30 days: ${summarise(await window(30))}.`)

  const describe = async (deal: CrmDeal) => {
    const stage = stages.get(deal.stageId)
    const amount =
      deal.amountMinor === null ? 'amount unknown' : money(deal.amountMinor, deal.currency)
    return `${deal.name} — ${amount}, ${stage?.name ?? 'этап'}${stage && stage.kind !== 'open' ? ` (${stage.kind})` : ''}, ${await owner(deal.ownerUserId)}, updated ${deal.updatedAt.slice(0, 10)}`
  }
  const biggest = await reader.listRecords(workspaceId, 'deal', {
    sort: 'amount',
    direction: 'desc',
    limit: 60,
  })
  const largest = biggest.items
    .filter(
      (record): record is CrmDeal =>
        record.objectType === 'deal' && kind(record.stageId) === 'open',
    )
    .slice(0, 10)
  if (largest.length) {
    lines.push('Largest open deals:')
    for (const deal of largest) lines.push(`- ${await describe(deal)}`)
  }

  // Deals and clients the question names (searched in the database, not in memory).
  const found = new Map<string, CrmRecord>()
  for (const word of words(input.question))
    for (const type of ['deal', 'contact', 'company'] as const) {
      const page = await reader.listRecords(workspaceId, type, {
        q: word,
        sort: 'updatedAt',
        direction: 'desc',
        limit: 8,
      })
      for (const record of page.items) found.set(`${type}:${record.id}`, record)
    }
  if (found.size) {
    lines.push('Records matching the question:')
    for (const record of [...found.values()].slice(0, 20)) {
      if (record.objectType === 'deal') lines.push(`- deal ${await describe(record)}`)
      else if (record.objectType === 'contact')
        lines.push(
          `- client ${crmDisplayName(record)}${record.email ? `, ${record.email}` : ''}${record.phone ? `, ${record.phone}` : ''}, owner ${await owner(record.ownerUserId)}`,
        )
      else
        lines.push(`- company ${crmDisplayName(record)}, owner ${await owner(record.ownerUserId)}`)
    }
  }
  return lines.join('\n')
}

/**
 * Clients the asker may write to (ADR-025 step 8): the same record scope as `GET /crm/contacts`
 * (loadAccessActor + recordListFilter), checked for every recipient. Unknown or out-of-scope
 * contacts are left out; without the policy store or the records reader nothing is allowed.
 */
export async function scopedRecipientContacts(input: {
  policies: AccessPolicyStore | undefined
  crm: Partial<Pick<CrmStore, 'getRecords'>> | undefined
  workspaceId: string
  actorId: string
  role: WorkspaceRole
  contactIds: readonly string[]
  /** Clients are contacts by default; an invoice may be linked to a company instead. */
  objectType?: 'contact' | 'company' | 'deal'
}): Promise<{ allowed: Set<string>; scope: 'all' | 'owned' | 'none' }> {
  const objectType = input.objectType ?? 'contact'
  const ids = [...new Set(input.contactIds)]
  if (!input.policies) return { allowed: new Set(), scope: 'none' }
  const { actor, teams } = await loadAccessActor(
    input.policies.forWorkspace(input.workspaceId),
    input.actorId,
    input.role,
  )
  const filter = recordListFilter(actor, objectType, teams, 'read')
  if (filter.kind === 'none') return { allowed: new Set(), scope: 'none' }
  if (!input.crm?.getRecords) return { allowed: new Set(), scope: 'none' }
  const records = ids.length ? await input.crm.getRecords(input.workspaceId, objectType, ids) : []
  const live = records.filter((record) => !record.deletedAt)
  if (filter.kind === 'all')
    return { allowed: new Set(live.map((record) => record.id)), scope: 'all' }
  const owners = new Set(filter.ownerIds)
  return {
    allowed: new Set(
      live
        .filter((record) => record.ownerUserId && owners.has(record.ownerUserId))
        .map((record) => record.id),
    ),
    scope: 'owned',
  }
}
