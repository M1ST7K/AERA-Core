import type {
  AskAeraSourceDto,
  RevenueDriverDimension,
  RevenueDriverDto,
  RevenueInvestigationDto,
  RevenueInvestigationLimitation,
} from '@aera/contracts/ask-aera'
import type { CanonicalRecord } from '@aera/domain'
import type { MetricFact } from '@aera/metrics'
import { explainMetric, type WorkspaceAnalysis } from '@aera/semantic-layer'
import { escapeHtml, formatValue } from './telegram-text'

/**
 * «Почему упала выручка?»: where the change in verified paid revenue sits. Everything comes from
 * the same facts the canonical metric is summed from, so every slice reconciles to the total.
 * Slices are contributions, not causes; unknown amounts are left out of sums and reported.
 */

const METRIC = 'verified_paid_revenue' as const
/** Bounded cardinality: groups past this per dimension are merged and flagged. */
export const MAX_GROUPS_PER_DIMENSION = 50
/** Drivers shown per dimension, ranked by how much of the change they carry. */
export const DRIVERS_PER_DIMENSION = 3
/** Below this share of revenue with a known slice value, the slice is called out as thin. */
export const MIN_SLICE_COVERAGE = 0.6
const OTHER = '__other__'

type Slice = {
  key: string
  current: number
  comparison: number
  rows: number
  comparisonRows: number
}

const signed = (fact: MetricFact) => (fact.amountMinor === null ? 0 : fact.sign * fact.amountMinor)
const known = (fact: MetricFact) => fact.amountMinor !== null

function ownerOf(records: ReadonlyMap<string, CanonicalRecord>, fact: MetricFact): string | null {
  return records.get(fact.id)?.relations.staff?.providerEntityId ?? null
}

function group(
  current: readonly MetricFact[],
  comparison: readonly MetricFact[],
  keyOf: (fact: MetricFact) => string | null,
): { slices: Slice[]; truncated: boolean; coveredMinor: number } {
  const map = new Map<string, Slice>()
  const slot = (key: string) => {
    let slice = map.get(key)
    if (!slice) {
      slice = { key, current: 0, comparison: 0, rows: 0, comparisonRows: 0 }
      map.set(key, slice)
    }
    return slice
  }
  let coveredMinor = 0
  for (const fact of current) {
    const key = keyOf(fact)
    if (key === null || !known(fact)) continue
    const slice = slot(key)
    slice.current += signed(fact)
    slice.rows += 1
    coveredMinor += signed(fact)
  }
  for (const fact of comparison) {
    const key = keyOf(fact)
    if (key === null || !known(fact)) continue
    const slice = slot(key)
    slice.comparison += signed(fact)
    slice.comparisonRows += 1
  }
  const ranked = [...map.values()].sort(
    (a, b) =>
      Math.abs(b.current - b.comparison) - Math.abs(a.current - a.comparison) ||
      a.key.localeCompare(b.key),
  )
  if (ranked.length <= MAX_GROUPS_PER_DIMENSION)
    return { slices: ranked, truncated: false, coveredMinor }
  const kept = ranked.slice(0, MAX_GROUPS_PER_DIMENSION - 1)
  const other: Slice = { key: OTHER, current: 0, comparison: 0, rows: 0, comparisonRows: 0 }
  for (const slice of ranked.slice(MAX_GROUPS_PER_DIMENSION - 1)) {
    other.current += slice.current
    other.comparison += slice.comparison
    other.rows += slice.rows
    other.comparisonRows += slice.comparisonRows
  }
  return { slices: [...kept, other], truncated: true, coveredMinor }
}

const FILTER_PARAM: Record<RevenueDriverDimension, string> = {
  channel: 'channel',
  source: 'connectionId',
  owner: 'ownerId',
}

function drilldownPath(
  workspaceId: string,
  period: { from: string; to: string },
  dimension: RevenueDriverDimension,
  key: string,
): string {
  const query = new URLSearchParams({ from: period.from, to: period.to })
  if (key !== OTHER) query.set(FILTER_PARAM[dimension], key)
  query.set(
    'groupBy',
    dimension === 'channel' ? 'channel' : dimension === 'source' ? 'connection' : 'day',
  )
  return `/v1/workspaces/${encodeURIComponent(workspaceId)}/analytics/metrics/${METRIC}/records?${query}`
}

function share(part: number, whole: number): number | null {
  return whole === 0 ? null : part / whole
}

export function investigateRevenue(
  analysis: WorkspaceAnalysis,
  options: { sources: AskAeraSourceDto[] },
): RevenueInvestigationDto {
  const workspace = analysis.workspace
  const current = analysis.current.metrics[METRIC]
  const previous = analysis.comparison.metrics[METRIC]
  const limitations = new Set<RevenueInvestigationLimitation>()

  const totalCurrent = current.value
  const totalComparison = previous.value
  if (totalCurrent === null) limitations.add('REVENUE_UNAVAILABLE')
  if (totalComparison === null) limitations.add('COMPARISON_UNAVAILABLE')
  if (current.trust === 'DEGRADED' || previous.trust === 'DEGRADED')
    limitations.add('DEGRADED_REVENUE')
  const deltaTotal =
    totalCurrent !== null && totalComparison !== null ? totalCurrent - totalComparison : null
  const direction: RevenueInvestigationDto['direction'] =
    deltaTotal === null ? 'unknown' : deltaTotal < 0 ? 'down' : deltaTotal > 0 ? 'up' : 'flat'

  // Revenue = completed × average check. ΔR = ΔN·A₀ + N₁·ΔA (+ residual when the metric's own
  // average is not exactly revenue / completed, e.g. payments without a completed outcome).
  const completed = {
    current: analysis.current.metrics.completed_outcomes.value,
    comparison: analysis.comparison.metrics.completed_outcomes.value,
  }
  const check = {
    current: analysis.current.metrics.avg_verified_revenue_per_completed.value,
    comparison: analysis.comparison.metrics.avg_verified_revenue_per_completed.value,
  }
  const decomposable =
    deltaTotal !== null &&
    completed.current !== null &&
    completed.comparison !== null &&
    check.current !== null &&
    check.comparison !== null
  const volumeEffect = decomposable
    ? Math.round((completed.current! - completed.comparison!) * check.comparison!)
    : null
  const checkEffect = decomposable
    ? Math.round(completed.current! * (check.current! - check.comparison!))
    : null
  const residual =
    decomposable && volumeEffect !== null && checkEffect !== null
      ? deltaTotal! - volumeEffect - checkEffect
      : null
  if (!decomposable && deltaTotal !== null) limitations.add('DECOMPOSITION_UNAVAILABLE')

  const drivers: RevenueDriverDto[] = []
  const hypotheses: RevenueInvestigationDto['hypotheses'] = []
  const nextActions: RevenueInvestigationDto['nextActions'] = []
  let coverage: RevenueInvestigationDto['coverage'] = {
    channel: null,
    owner: null,
    unknownAmountRows: 0,
  }

  if (deltaTotal !== null) {
    const now = explainMetric(METRIC, analysis.current, analysis.input)
    const before = explainMetric(METRIC, analysis.comparison, analysis.input)
    const unknownRows = now.facts.filter((fact) => !known(fact)).length
    if (unknownRows > 0) limitations.add('UNKNOWN_AMOUNTS')
    const records = new Map(analysis.input.records.map((record) => [record.id, record]))
    const labels = new Map(
      analysis.connections.map((connection) => [connection.id, connection.displayName]),
    )
    const knownCurrent = now.facts.filter(known).reduce((sum, fact) => sum + signed(fact), 0)

    const dimensions: Array<[RevenueDriverDimension, (fact: MetricFact) => string | null]> = [
      ['channel', (fact) => fact.channel],
      ['source', (fact) => fact.connectionId],
      ['owner', (fact) => ownerOf(records, fact)],
    ]
    for (const [dimension, keyOf] of dimensions) {
      const { slices, truncated, coveredMinor } = group(now.facts, before.facts, keyOf)
      if (truncated) limitations.add('GROUPS_TRUNCATED')
      if (dimension === 'channel') {
        const attributed = slices
          .filter((slice) => slice.key !== 'unattributed')
          .reduce((sum, slice) => sum + slice.current, 0)
        coverage = { ...coverage, channel: share(attributed, knownCurrent) }
      }
      if (dimension === 'owner')
        coverage = { ...coverage, owner: share(coveredMinor, knownCurrent) }
      // Only slices moving the same way as the total explain it; the rest are offsets.
      const moving = slices.filter((slice) => {
        const delta = slice.current - slice.comparison
        return delta !== 0 && Math.sign(delta) === Math.sign(deltaTotal)
      })
      for (const slice of moving.slice(0, DRIVERS_PER_DIMENSION)) {
        const deltaMinor = slice.current - slice.comparison
        drivers.push({
          dimension,
          key: slice.key,
          label: dimension === 'source' ? (labels.get(slice.key) ?? null) : null,
          currentMinor: slice.current,
          comparisonMinor: slice.comparison,
          deltaMinor,
          shareOfChange: share(deltaMinor, deltaTotal),
          rows: slice.rows,
          comparisonRows: slice.comparisonRows,
          drilldownPath: drilldownPath(workspace.id, analysis.current.period, dimension, slice.key),
        })
      }
    }
    coverage = { ...coverage, unknownAmountRows: unknownRows }
    if (coverage.channel !== null && coverage.channel < MIN_SLICE_COVERAGE)
      limitations.add('LOW_CHANNEL_COVERAGE')
    if (coverage.owner !== null && coverage.owner < MIN_SLICE_COVERAGE)
      limitations.add('LOW_OWNER_COVERAGE')
  }
  // Canonical revenue facts carry no CRM pipeline, so that slice is not offered.
  limitations.add('PIPELINE_DIMENSION_ABSENT')

  if (deltaTotal !== null && deltaTotal !== 0) {
    const down = deltaTotal < 0
    const effects: Array<['VOLUME' | 'AVERAGE_CHECK', number | null]> = [
      ['VOLUME', volumeEffect],
      ['AVERAGE_CHECK', checkEffect],
    ]
    for (const [name, effect] of effects) {
      if (effect === null || effect === 0 || Math.sign(effect) !== Math.sign(deltaTotal)) continue
      hypotheses.push({
        code: `${name}_${down ? 'DECLINE' : 'GROWTH'}`,
        claim: 'contribution',
        dimension: 'decomposition',
        key: null,
        deltaMinor: effect,
      })
    }
    const prefix: Record<RevenueDriverDimension, 'CHANNEL' | 'SOURCE' | 'OWNER'> = {
      channel: 'CHANNEL',
      source: 'SOURCE',
      owner: 'OWNER',
    }
    for (const dimension of ['channel', 'source', 'owner'] as const) {
      const top = drivers.find((driver) => driver.dimension === dimension && driver.key !== OTHER)
      if (!top) continue
      hypotheses.push({
        code: `${prefix[dimension]}_${down ? 'DECLINE' : 'GROWTH'}`,
        claim: 'contribution',
        dimension,
        key: top.key,
        deltaMinor: top.deltaMinor,
      })
    }
    hypotheses.sort((a, b) => Math.abs(b.deltaMinor) - Math.abs(a.deltaMinor))

    if (down) {
      for (const hypothesis of hypotheses) {
        const action =
          hypothesis.code === 'VOLUME_DECLINE'
            ? 'REVIEW_FUNNEL'
            : hypothesis.code === 'AVERAGE_CHECK_DECLINE'
              ? 'REVIEW_AVERAGE_CHECK'
              : hypothesis.code === 'CHANNEL_DECLINE'
                ? 'REVIEW_CHANNEL'
                : hypothesis.code === 'SOURCE_DECLINE'
                  ? 'REVIEW_SOURCE_SYNC'
                  : 'REVIEW_OWNER'
        if (nextActions.some((item) => item.code === action)) continue
        nextActions.push({
          code: action,
          dimension: hypothesis.dimension === 'decomposition' ? null : hypothesis.dimension,
          key: hypothesis.key,
        })
        if (nextActions.length === 3) break
      }
    }
  }
  if (limitations.has('LOW_CHANNEL_COVERAGE'))
    nextActions.push({ code: 'CHECK_ATTRIBUTION', dimension: 'channel', key: null })
  if (limitations.has('REVENUE_UNAVAILABLE'))
    nextActions.push({ code: 'CONNECT_PAYMENTS', dimension: null, key: null })

  return {
    version: 1,
    metricKey: METRIC,
    causality: 'not_established',
    currency: workspace.baseCurrency,
    timeZone: workspace.timezone,
    period: analysis.current.period,
    comparisonPeriod: analysis.comparison.period,
    total: {
      currentMinor: totalCurrent,
      comparisonMinor: totalComparison,
      deltaMinor: deltaTotal,
      trust: current.trust,
    },
    direction,
    decomposition: {
      completed,
      averageCheckMinor: check,
      volumeEffectMinor: volumeEffect,
      checkEffectMinor: checkEffect,
      residualMinor: residual,
    },
    drivers,
    coverage,
    hypotheses,
    nextActions,
    limitations: [...limitations],
    sources: options.sources,
  }
}

type Lang = 'ru' | 'en'

const money = (valueMinor: number, currency: string, lang: Lang) =>
  formatValue({ value: valueMinor, unit: 'money', currency }, lang)
const signedMoney = (valueMinor: number, currency: string, lang: Lang) =>
  `${valueMinor > 0 ? '+' : valueMinor < 0 ? '−' : ''}${money(Math.abs(valueMinor), currency, lang)}`

const DIMENSION_LABEL: Record<RevenueDriverDimension, [string, string]> = {
  channel: ['Канал', 'Channel'],
  source: ['Источник', 'Source'],
  owner: ['Менеджер', 'Manager'],
}

const LIMITATION_TEXT: Partial<Record<RevenueInvestigationLimitation, [string, string]>> = {
  REVENUE_UNAVAILABLE: [
    'Оплаченной выручки нет в данных: подключите оплаты или кассу.',
    'No paid revenue in the data: connect payments or a till.',
  ],
  COMPARISON_UNAVAILABLE: [
    'За прошлый период данных нет, сравнить не с чем.',
    'There is no data for the previous period to compare with.',
  ],
  DEGRADED_REVENUE: [
    'Выручка помечена как неполная из-за проблем с данными.',
    'Revenue is marked incomplete because of data issues.',
  ],
  UNKNOWN_AMOUNTS: [
    'Часть оплат без суммы: в расчёт они не вошли.',
    'Some payments have no amount and are left out.',
  ],
  LOW_CHANNEL_COVERAGE: [
    'У большой части выручки канал неизвестен.',
    'The channel is unknown for a large part of revenue.',
  ],
  LOW_OWNER_COVERAGE: [
    'У большой части выручки менеджер неизвестен.',
    'The manager is unknown for a large part of revenue.',
  ],
}

const ACTION_TEXT: Record<
  RevenueInvestigationDto['nextActions'][number]['code'],
  [string, string]
> = {
  REVIEW_CHANNEL: [
    'Проверьте канал с наибольшим падением: бюджет, объявления, заявки.',
    'Check the channel with the largest drop: budget, ads, leads.',
  ],
  REVIEW_SOURCE_SYNC: [
    'Проверьте источник: синхронизация и полнота данных.',
    'Check the source: sync status and data completeness.',
  ],
  REVIEW_OWNER: [
    'Разберите сделки менеджера с наибольшим падением.',
    'Review the deals of the manager with the largest drop.',
  ],
  REVIEW_AVERAGE_CHECK: [
    'Сравните средний чек: скидки, состав заказов, цены.',
    'Compare the average check: discounts, order mix, prices.',
  ],
  REVIEW_FUNNEL: [
    'Посмотрите воронку: где стало меньше закрытых сделок.',
    'Look at the funnel: where fewer deals closed.',
  ],
  CONNECT_PAYMENTS: [
    'Подключите оплаты, чтобы считать выручку.',
    'Connect payments to measure revenue.',
  ],
  CHECK_ATTRIBUTION: [
    'Проверьте метки рекламы: без них канал не определить.',
    'Check ad tags: without them the channel is unknown.',
  ],
}

/** Plain Telegram-HTML summary of the investigation. Every number is from the DTO. */
export function investigationText(dto: RevenueInvestigationDto, days: number, lang: Lang): string {
  const t = (pair: [string, string]) => (lang === 'en' ? pair[1] : pair[0])
  const { total, currency } = dto
  const lines: string[] = []
  const current = total.currentMinor === null ? '—' : money(total.currentMinor, currency, lang)
  lines.push(`<b>${t([`Выручка за ${days} дн.`, `Revenue for ${days} days`])}: ${current}</b>`)
  if (total.comparisonMinor !== null && total.deltaMinor !== null)
    lines.push(
      t([
        `Было ${money(total.comparisonMinor, currency, 'ru')}, изменение ${signedMoney(total.deltaMinor, currency, 'ru')}.`,
        `Was ${money(total.comparisonMinor, currency, 'en')}, change ${signedMoney(total.deltaMinor, currency, 'en')}.`,
      ]),
    )
  if (dto.direction === 'flat') lines.push(t(['Выручка не изменилась.', 'Revenue did not change.']))
  const d = dto.decomposition
  if (d.volumeEffectMinor !== null && d.checkEffectMinor !== null) {
    lines.push('')
    lines.push(
      t([
        `Сделки × средний чек: число сделок ${signedMoney(d.volumeEffectMinor, currency, 'ru')}, средний чек ${signedMoney(d.checkEffectMinor, currency, 'ru')}.`,
        `Deals × average check: deal count ${signedMoney(d.volumeEffectMinor, currency, 'en')}, average check ${signedMoney(d.checkEffectMinor, currency, 'en')}.`,
      ]),
    )
  }
  if (dto.drivers.length > 0) {
    lines.push('', `<b>${t(['Где изменение', 'Where the change is'])}</b>`)
    for (const driver of dto.drivers) {
      const name = driver.key === OTHER ? t(['остальные', 'others']) : (driver.label ?? driver.key)
      const part =
        driver.shareOfChange === null ? '' : ` (${Math.round(driver.shareOfChange * 100)}%)`
      lines.push(
        `• ${t(DIMENSION_LABEL[driver.dimension])} «${escapeHtml(name)}»: ${signedMoney(driver.deltaMinor, currency, lang)}${part}`,
      )
    }
  }
  if (dto.nextActions.length > 0) {
    lines.push('', `<b>${t(['Что проверить', 'What to check'])}</b>`)
    for (const action of dto.nextActions) lines.push(`• ${t(ACTION_TEXT[action.code])}`)
  }
  const notes = dto.limitations
    .map((code) => LIMITATION_TEXT[code])
    .filter((pair): pair is [string, string] => pair !== undefined)
  if (notes.length > 0) {
    lines.push('')
    for (const note of notes) lines.push(`<i>${t(note)}</i>`)
  }
  lines.push(
    '',
    `<i>${t(['Это вклад срезов в изменение, а не доказанная причина.', 'These are contributions to the change, not proven causes.'])}</i>`,
  )
  return lines.join('\n')
}
