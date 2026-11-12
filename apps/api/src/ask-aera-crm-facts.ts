import type { CrmDealPeriodTotal, CrmDealTotal, CrmStore } from '@aera/db'
import { crmDisplayName, type CrmDeal, type CrmRecord, type CrmStage } from '@aera/domain'

/**
 * Facts from Aera's own CRM (deals and clients created in the cabinet, from chats, bookings and
 * imports) for Ask AERA. Totals are counted in the database, so the answer covers every record
 * whether there are 100 deals or 100 000; only the few rows a question names are listed.
 * User decision 11.11.2026: deals, clients and sums may be sent to the model.
 */

export type AskCrmReader = Pick<
  CrmStore,
  'dealTotals' | 'dealPeriodTotals' | 'listRecords' | 'listPipelines' | 'listStages'
>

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
  reader: AskCrmReader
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
  const totals = await reader.dealTotals(workspaceId, { currency })
  if (!totals.length) return 'Aera CRM deals: none yet.'

  const names = new Map<string, string>()
  const owner = async (id: string | null) => {
    if (!id) return 'без ответственного'
    if (!names.has(id)) names.set(id, (await input.ownerName?.(id)) ?? 'сотрудник')
    return names.get(id)!
  }

  const lines: string[] = ['Aera CRM (deals and clients kept in the cabinet itself):']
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
