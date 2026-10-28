import type {
  AnalyticsRecordsBucketDto,
  AnalyticsRecordsGroupBy,
  AnalyticsRecordsSort,
} from '@aera/contracts'
import type { ExplainedRecord } from '@aera/domain'
import { aggregateFacts, type FactAggregation, type MetricFact } from '@aera/metrics'
import { HttpError } from './http'

const GROUPS: readonly AnalyticsRecordsGroupBy[] = ['day', 'week', 'month', 'channel', 'connection']
const SORTS: readonly AnalyticsRecordsSort[] = ['-occurredAt', 'occurredAt', '-amount', 'amount']
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200
/** A spreadsheet-sized ceiling; a larger export is refused rather than silently cut. */
export const EXPORT_MAX_ROWS = 50_000
const DAY_MS = 86_400_000

export type RecordsQuery = {
  groupBy: AnalyticsRecordsGroupBy
  sort: AnalyticsRecordsSort
  timeZone: string
  offset: number
  limit: number
}

const invalid = (field: string) =>
  new HttpError(400, 'INVALID_QUERY', 'errors.invalidQuery', { [field]: 'INVALID' })

function decodeCursor(cursor: string | undefined): number {
  if (!cursor) return 0
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { o?: unknown }
    if (typeof parsed.o === 'number' && Number.isInteger(parsed.o) && parsed.o >= 0) return parsed.o
  } catch {
    // fall through to the 400 below
  }
  throw invalid('cursor')
}

export function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset })).toString('base64url')
}

export function parseRecordsQuery(query: Record<string, string | undefined>): RecordsQuery {
  const groupBy = (query.groupBy || 'day') as AnalyticsRecordsGroupBy
  if (!GROUPS.includes(groupBy)) throw invalid('groupBy')
  const sort = (query.sort || '-occurredAt') as AnalyticsRecordsSort
  if (!SORTS.includes(sort)) throw invalid('sort')
  const timeZone = query.tz || 'UTC'
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone })
  } catch {
    throw invalid('tz')
  }
  let limit = DEFAULT_LIMIT
  if (query.limit !== undefined) {
    limit = Number(query.limit)
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw invalid('limit')
  }
  return { groupBy, sort, timeZone, offset: decodeCursor(query.cursor), limit }
}

export function sortFacts(facts: MetricFact[], sort: AnalyticsRecordsSort): MetricFact[] {
  const signed = (f: MetricFact) => (f.amountMinor === null ? null : f.sign * f.amountMinor)
  return [...facts].sort((a, b) => {
    if (sort === 'amount' || sort === '-amount') {
      const av = signed(a)
      const bv = signed(b)
      // Unknown amounts always sort last, in both directions.
      if (av !== bv) {
        if (av === null) return 1
        if (bv === null) return -1
        return sort === 'amount' ? av - bv : bv - av
      }
    }
    const byTime = a.occurredAt.localeCompare(b.occurredAt)
    return (sort === 'occurredAt' ? byTime : -byTime) || a.id.localeCompare(b.id)
  })
}

type TimeGroup = 'day' | 'week' | 'month'

const dayFormat = (timeZone: string) =>
  new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })

/** Calendar bucket of an instant in the company time zone: day, ISO week start, or month. */
function bucketOf(iso: string, groupBy: TimeGroup, format: Intl.DateTimeFormat) {
  const day = format.format(new Date(iso))
  if (groupBy === 'day') return day
  if (groupBy === 'month') return day.slice(0, 7)
  const date = new Date(`${day}T00:00:00Z`)
  const weekday = (date.getUTCDay() + 6) % 7
  return new Date(date.getTime() - weekday * DAY_MS).toISOString().slice(0, 10)
}

/** Every calendar bucket of the period, so an empty day reads as a real zero rather than a gap. */
function periodBuckets(
  period: { from: string; to: string },
  groupBy: TimeGroup,
  f: Intl.DateTimeFormat,
) {
  const keys = new Set<string>()
  const end = Date.parse(period.to) - 1
  for (let t = Date.parse(period.from); t <= end; t += DAY_MS / 2)
    keys.add(bucketOf(new Date(t).toISOString(), groupBy, f))
  keys.add(bucketOf(new Date(end).toISOString(), groupBy, f))
  return [...keys].sort()
}

export function breakdown(input: {
  period: { from: string; to: string }
  current: readonly MetricFact[]
  comparison: readonly MetricFact[]
  aggregation: FactAggregation
  groupBy: AnalyticsRecordsGroupBy
  timeZone: string
}): AnalyticsRecordsBucketDto[] {
  const { groupBy, aggregation } = input
  const format = dayFormat(input.timeZone)
  const timeGroup = groupBy === 'channel' || groupBy === 'connection' ? null : groupBy
  const keyOf = (f: MetricFact) =>
    timeGroup
      ? bucketOf(f.occurredAt, timeGroup, format)
      : groupBy === 'channel'
        ? f.channel
        : f.connectionId
  const groups = new Map<string, MetricFact[]>()
  if (timeGroup)
    for (const key of periodBuckets(input.period, timeGroup, format)) groups.set(key, [])
  for (const f of input.current) {
    const key = keyOf(f)
    if (key !== null) groups.set(key, [...(groups.get(key) ?? []), f])
  }
  const previous = new Map<string, MetricFact[]>()
  if (!timeGroup)
    for (const f of input.comparison) {
      const key = keyOf(f)
      if (key === null) continue
      previous.set(key, [...(previous.get(key) ?? []), f])
      if (!groups.has(key)) groups.set(key, [])
    }
  const buckets = [...groups].map(([key, facts]) => ({
    key,
    value: aggregateFacts(facts, aggregation),
    comparisonValue: timeGroup ? null : aggregateFacts(previous.get(key) ?? [], aggregation),
    rows: facts.length,
  }))
  return timeGroup
    ? buckets.sort((a, b) => a.key.localeCompare(b.key))
    : buckets.sort((a, b) => b.value - a.value || a.key.localeCompare(b.key))
}

const CSV_HEADERS = {
  ru: [
    'Дата',
    'Тип',
    'Название',
    'Статус',
    'Сумма',
    'Валюта',
    'Учтено',
    'Причина',
    'Канал',
    'Источник',
    'ID в источнике',
    'ID в AERA',
  ],
  en: [
    'Date',
    'Type',
    'Label',
    'Status',
    'Amount',
    'Currency',
    'Counted',
    'Reason',
    'Channel',
    'Source',
    'Source record ID',
    'AERA ID',
  ],
} as const

/** Formula-looking cells are prefixed so a spreadsheet never executes record text. */
export function csvCell(value: string | number | null): string {
  if (value === null) return ''
  let text = String(value)
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`
  return /[;"\n\r,]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

function majorUnits(minor: number): string {
  const sign = minor < 0 ? '-' : ''
  const abs = Math.abs(minor)
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`
}

/** One metric's records as a spreadsheet: a summary line, a header, then one line per record. */
export function metricRecordsCsv(input: {
  metricKey: string
  period: { from: string; to: string }
  filters: Record<string, string | null>
  total: number | null
  records: readonly ExplainedRecord[]
  connectionNames: ReadonlyMap<string, string>
  locale: 'ru' | 'en'
}): string {
  // Filter values come from the query string; strip anything that could break the summary line.
  const plain = (v: string) => v.replace(/[;"\r\n]/g, ' ').replace(/^[=+\-@\t]/, "'")
  const head = [
    `# ${input.metricKey}; ${input.period.from}..${input.period.to}` +
      Object.entries(input.filters)
        .filter((e): e is [string, string] => e[1] !== null)
        .map(([k, v]) => `; ${k}=${plain(v)}`)
        .join('') +
      (input.total === null ? '' : `; total=${input.total}`),
    CSV_HEADERS[input.locale].join(';'),
  ]
  const body = input.records.map((r) =>
    [
      r.occurredAt,
      r.canonicalType,
      r.label,
      r.state,
      r.amountMinor === null ? null : majorUnits(r.sign * r.amountMinor),
      r.currency,
      r.contribution,
      r.exclusionReason,
      r.channel,
      input.connectionNames.get(r.connectionId) ?? r.connectionId,
      r.source.providerEntityId,
      r.id,
    ]
      .map(csvCell)
      .join(';'),
  )
  // BOM so spreadsheet apps read UTF-8 Cyrillic correctly.
  return `\uFEFF${[...head, ...body].join('\r\n')}\r\n`
}
