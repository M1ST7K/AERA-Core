import type {
  CanonicalRecord,
  CanonicalType,
  Connection,
  CrmStage,
  MetricResult,
  Period,
  TrustClass,
  Workspace,
} from '@aera/domain'
import { lastDataAt } from '@aera/domain'
import type { WorkspaceAnalysis } from '@aera/semantic-layer'
import type { CrmStore } from '@aera/db'
import type { AskCrmReader } from './ask-aera-crm-facts'
import type { ProductFacts } from './ask-aera-product-facts'

/**
 * One catalog of every number the cabinet can show (visual strategy V1). Each entry is a measure
 * the workspace really has: analysis metrics, numeric fields that arrived from a connected source,
 * native CRM totals and product facts. The cabinet widgets, reports, exports and Ask AERA read
 * the same stores, so a number is the same everywhere for the same period.
 *
 * Unknown stays `null` (never 0). Money stays in integer minor units with its currency and is
 * never summed across currencies or revenue types.
 */

export const METRIC_GROUPS = [
  'sales',
  'money',
  'marketing',
  'site',
  'products',
  'communication',
  'data',
] as const
export type MetricGroup = (typeof METRIC_GROUPS)[number]

export type CatalogUnit = 'count' | 'money' | 'ratio' | 'units' | 'days'
export type CatalogAvailability = 'ready' | 'stale' | 'partial' | 'no_data' | 'unavailable'
export type CatalogFamily = 'analysis' | 'source' | 'crm' | 'products'

export type CatalogMetric = {
  /** Stable id: the same measure of the same source keeps it across syncs and sessions. */
  id: string
  family: CatalogFamily
  /** Label key the cabinet translates, e.g. `web_session.sessions` or `crm.open_deals`. */
  measure: string
  group: MetricGroup
  unit: CatalogUnit
  currency: string | null
  aggregation: 'sum' | 'count' | 'current' | 'rate' | 'average'
  /** True when the value depends on the chosen period; false for a current state (stock). */
  periodic: boolean
  connectionId: string | null
  sourceName: string | null
  providerKey: string | null
  /** A daily series exists for charts. */
  series: boolean
  /** The rows behind the number can be listed and exported. */
  rows: boolean
  availability: CatalogAvailability
  reason: string | null
  lastSyncAt: string | null
  trust: TrustClass
  /** A CRM number narrowed to one pipeline and/or one owner; the id then carries `@pipeline=…;owner=…`. */
  filter?: CatalogFilter | null
}

export type CatalogFilter = { pipelineId?: string; ownerUserId?: string }

const FILTER_VALUE = /^[A-Za-z0-9_-]{1,80}$/

/**
 * `crm.won_amount@pipeline=pl_1;owner=usr_2` → the base id and its filter. Filters exist only for
 * CRM numbers: deals carry a pipeline and an owner, other sources do not.
 */
export function parseMetricRef(
  id: string,
): { baseId: string; filter: CatalogFilter | null } | null {
  const at = id.indexOf('@')
  if (at < 0) return { baseId: id, filter: null }
  const baseId = id.slice(0, at)
  if (!baseId.startsWith('crm.')) return null
  const filter: CatalogFilter = {}
  for (const part of id.slice(at + 1).split(';')) {
    const [key, value, extra] = part.split('=')
    if (extra !== undefined || !value || !FILTER_VALUE.test(value)) return null
    if (key === 'pipeline' && !filter.pipelineId) filter.pipelineId = value
    else if (key === 'owner' && !filter.ownerUserId) filter.ownerUserId = value
    else return null
  }
  return { baseId, filter: Object.keys(filter).length ? filter : null }
}

/** Canonical id of a filtered metric, so the same filter always gives the same id. */
export function filteredMetricId(baseId: string, filter: CatalogFilter | null | undefined): string {
  const parts = [
    filter?.pipelineId ? `pipeline=${filter.pipelineId}` : null,
    filter?.ownerUserId ? `owner=${filter.ownerUserId}` : null,
  ].filter(Boolean)
  return parts.length ? `${baseId}@${parts.join(';')}` : baseId
}

/** Resolve requested ids against the catalog; filtered CRM ids become copies with `filter` set. */
export function resolveMetrics(catalog: CatalogMetric[], ids: string[]) {
  const byId = new Map(catalog.map((metric) => [metric.id, metric]))
  const found: CatalogMetric[] = []
  const missing: string[] = []
  for (const id of ids) {
    const ref = parseMetricRef(id)
    const base = ref ? byId.get(ref.baseId) : undefined
    if (!ref || !base) {
      missing.push(id)
      continue
    }
    found.push(
      ref.filter
        ? { ...base, id: filteredMetricId(ref.baseId, ref.filter), filter: ref.filter }
        : base,
    )
  }
  return { found, missing }
}

export type MetricPoint = { date: string; value: number }

export type MetricValue = {
  id: string
  value: number | null
  comparison: number | null
  availability: CatalogAvailability
  reason: string | null
  currency: string | null
  series: MetricPoint[] | null
  /** How many source rows the number is made of; null when the source only gives totals. */
  basis: number | null
  formula: string
  asOf: string
}

export type MetricRow = {
  /** Business date of the row (local day) or null for a current-state row. */
  date: string | null
  label: string
  value: number | null
  extra?: Record<string, number | string | null>
}

/** Numeric canonical fields a source may bring, by entity type. */
const SOURCE_FIELDS: Partial<
  Record<CanonicalType, ReadonlyArray<{ field: string; unit: CatalogUnit; group: MetricGroup }>>
> = {
  web_session: [
    { field: 'sessions', unit: 'count', group: 'site' },
    { field: 'activeUsers', unit: 'count', group: 'site' },
    { field: 'engagedSessions', unit: 'count', group: 'site' },
    { field: 'views', unit: 'count', group: 'site' },
    { field: 'addToCarts', unit: 'count', group: 'site' },
    { field: 'checkouts', unit: 'count', group: 'site' },
    { field: 'transactions', unit: 'count', group: 'site' },
    { field: 'eventCount', unit: 'count', group: 'site' },
  ],
  marketing_performance: [
    { field: 'impressions', unit: 'count', group: 'marketing' },
    { field: 'clicks', unit: 'count', group: 'marketing' },
    { field: 'spend', unit: 'money', group: 'marketing' },
    { field: 'conversions', unit: 'count', group: 'marketing' },
    { field: 'conversionValue', unit: 'money', group: 'marketing' },
    { field: 'sessions', unit: 'count', group: 'marketing' },
    { field: 'activeUsers', unit: 'count', group: 'marketing' },
  ],
  payment: [
    { field: 'amount.incoming', unit: 'money', group: 'money' },
    { field: 'amount.refund', unit: 'money', group: 'money' },
  ],
  opportunity: [{ field: 'expectedValue', unit: 'money', group: 'sales' }],
  order: [{ field: 'expectedValue', unit: 'money', group: 'sales' }],
  booking: [{ field: 'expectedValue', unit: 'money', group: 'sales' }],
  communication: [{ field: 'eventCount', unit: 'count', group: 'communication' }],
}

const COUNT_GROUP: Record<CanonicalType, MetricGroup> = {
  customer: 'sales',
  lead: 'sales',
  opportunity: 'sales',
  booking: 'sales',
  order: 'sales',
  payment: 'money',
  product_or_service: 'products',
  external_task: 'sales',
  staff_member: 'data',
  location: 'data',
  web_session: 'site',
  marketing_performance: 'marketing',
  communication: 'communication',
}

/** Analysis metrics shown as catalog entries, with their group. */
const ANALYSIS_GROUPS: Record<string, MetricGroup> = {
  sessions: 'site',
  new_intents: 'sales',
  leads: 'sales',
  qualified_leads: 'sales',
  committed_outcomes: 'sales',
  completed_outcomes: 'sales',
  cancelled_outcomes: 'sales',
  lost_outcomes: 'sales',
  verified_paid_revenue: 'money',
  refunded_revenue: 'money',
  net_verified_revenue: 'money',
  expected_revenue: 'money',
  committed_revenue: 'money',
  attributed_verified_revenue: 'money',
  repeat_customer_rate: 'sales',
  customers: 'sales',
  avg_verified_revenue_per_completed: 'money',
  lead_to_committed_rate: 'sales',
  committed_to_completed_rate: 'sales',
  lead_to_completed_rate: 'sales',
  cancellation_rate: 'sales',
  outcome_attribution_coverage: 'data',
  revenue_attribution_coverage: 'data',
  ad_spend: 'marketing',
  cost_per_lead: 'marketing',
  cac: 'marketing',
  romi: 'marketing',
  weighted_pipeline_revenue: 'money',
  projected_month_revenue: 'money',
}

const CRM_MEASURES: ReadonlyArray<{
  measure: string
  unit: CatalogUnit
  group: MetricGroup
  periodic: boolean
  aggregation: CatalogMetric['aggregation']
}> = [
  { measure: 'open_deals', unit: 'count', group: 'sales', periodic: false, aggregation: 'current' },
  {
    measure: 'open_amount',
    unit: 'money',
    group: 'sales',
    periodic: false,
    aggregation: 'current',
  },
  { measure: 'new_deals', unit: 'count', group: 'sales', periodic: true, aggregation: 'count' },
  { measure: 'won_deals', unit: 'count', group: 'sales', periodic: true, aggregation: 'count' },
  { measure: 'won_amount', unit: 'money', group: 'sales', periodic: true, aggregation: 'sum' },
  { measure: 'lost_deals', unit: 'count', group: 'sales', periodic: true, aggregation: 'count' },
  { measure: 'win_rate', unit: 'ratio', group: 'sales', periodic: true, aggregation: 'rate' },
  {
    measure: 'avg_won_amount',
    unit: 'money',
    group: 'sales',
    periodic: true,
    aggregation: 'average',
  },
  {
    measure: 'avg_cycle_days',
    unit: 'days',
    group: 'sales',
    periodic: true,
    aggregation: 'average',
  },
]

const PRODUCT_MEASURES: ReadonlyArray<{
  measure: string
  unit: CatalogUnit
  periodic: boolean
  aggregation: CatalogMetric['aggregation']
  needs: 'cards' | 'stock' | 'lines'
}> = [
  { measure: 'sku_total', unit: 'count', periodic: false, aggregation: 'current', needs: 'cards' },
  { measure: 'sku_active', unit: 'count', periodic: false, aggregation: 'current', needs: 'cards' },
  {
    measure: 'stock_units',
    unit: 'units',
    periodic: false,
    aggregation: 'current',
    needs: 'stock',
  },
  {
    measure: 'stock_value',
    unit: 'money',
    periodic: false,
    aggregation: 'current',
    needs: 'stock',
  },
  {
    measure: 'out_of_stock',
    unit: 'count',
    periodic: false,
    aggregation: 'current',
    needs: 'stock',
  },
  {
    measure: 'reserved_units',
    unit: 'units',
    periodic: false,
    aggregation: 'current',
    needs: 'stock',
  },
  { measure: 'sold_units', unit: 'units', periodic: true, aggregation: 'sum', needs: 'lines' },
  { measure: 'sales_revenue', unit: 'money', periodic: true, aggregation: 'sum', needs: 'lines' },
  { measure: 'returned_units', unit: 'units', periodic: true, aggregation: 'sum', needs: 'lines' },
  { measure: 'returns_amount', unit: 'money', periodic: true, aggregation: 'sum', needs: 'lines' },
]

/** Sale and return evidence are separate; an unread provider collection means
 * a missing line is UNKNOWN rather than a verified zero. Orders aren't paid sales.
 */
const PRODUCT_SALE_DOCUMENTS = ['demand', 'retaildemand'] as const
const PRODUCT_RETURN_DOCUMENTS = ['salesreturn', 'retailsalesreturn'] as const

function productLineKind(measure: string): 'sale' | 'return' | null {
  if (measure === 'sold_units' || measure === 'sales_revenue') return 'sale'
  if (measure === 'returned_units' || measure === 'returns_amount') return 'return'
  return null
}

function missingProductDocuments(facts: ProductFacts, kind: 'sale' | 'return'): boolean {
  const collections = kind === 'sale' ? PRODUCT_SALE_DOCUMENTS : PRODUCT_RETURN_DOCUMENTS
  return collections.some((collection) => facts.missing.includes(collection))
}

/** A source whose last data is older than this is shown as stale (most sources sync daily). */
export const CATALOG_STALE_AFTER_MS = 26 * 3_600_000
/** Product sales lines are read for this many days back (same window Ask AERA uses). */
const PRODUCT_LINE_WINDOW_DAYS = 90

export type CatalogInput = {
  workspace: Workspace
  connections: Connection[]
  records: CanonicalRecord[]
  analysis: WorkspaceAnalysis | null
  crm: { stages: CrmStage[]; hasDeals: boolean } | null
  products: ProductFacts[]
  now: Date
}

function connectionState(
  connection: Connection,
  now: Date,
): { availability: CatalogAvailability; reason: string | null; lastSyncAt: string | null } {
  const lastSyncAt = lastDataAt(connection.health)
  if (connection.health.status === 'disconnected')
    return { availability: 'unavailable', reason: 'SOURCE_DISCONNECTED', lastSyncAt }
  if (!lastSyncAt) return { availability: 'unavailable', reason: 'AWAITING_FIRST_SYNC', lastSyncAt }
  if (now.getTime() - Date.parse(lastSyncAt) > CATALOG_STALE_AFTER_MS)
    return { availability: 'stale', reason: 'SOURCE_STALE', lastSyncAt }
  if (['degraded', 'action_required', 'rate_limited'].includes(connection.health.status))
    return { availability: 'partial', reason: 'SOURCE_ERRORS', lastSyncAt }
  return { availability: 'ready', reason: null, lastSyncAt }
}

/** The business time a record counts on: a reporting day for aggregates, else its occurrence. */
export function recordTime(record: CanonicalRecord): string {
  return record.attributes.periodStart ?? record.occurredAt
}

type FieldRead = { value: number; currency: string | null } | null

function readField(record: CanonicalRecord, field: string): FieldRead {
  const a = record.attributes as Record<string, unknown>
  if (field === 'amount.incoming' || field === 'amount.refund') {
    const direction = field === 'amount.incoming' ? 'incoming' : 'refund'
    if (a['direction'] !== direction) return null
    const money = record.attributes.amount
    return money && Number.isFinite(money.amountMinor)
      ? { value: money.amountMinor, currency: money.currency }
      : null
  }
  const raw = a[field]
  if (typeof raw === 'number') return Number.isFinite(raw) ? { value: raw, currency: null } : null
  if (raw && typeof raw === 'object' && 'amountMinor' in raw && 'currency' in raw) {
    const money = raw as { amountMinor: unknown; currency: unknown }
    return typeof money.amountMinor === 'number' &&
      Number.isFinite(money.amountMinor) &&
      typeof money.currency === 'string'
      ? { value: money.amountMinor, currency: money.currency }
      : null
  }
  return null
}

const ID_SAFE = /[^A-Za-z0-9_-]/g
const idPart = (value: string) => value.replace(ID_SAFE, '_').slice(0, 80)

export function sourceMetricId(
  connectionId: string,
  type: CanonicalType,
  field: string,
  currency: string | null,
  base: string,
): string {
  const tail = currency && currency !== base ? `.${idPart(currency)}` : ''
  return `s.${idPart(connectionId)}.${type}.${field === 'count' ? 'count' : idPart(field.replace('.', '_'))}${tail}`
}

/** Builds the workspace catalog from what really arrived; nothing is listed for absent data. */
export function buildCatalog(input: CatalogInput): CatalogMetric[] {
  const { workspace, now } = input
  const base = workspace.baseCurrency
  const out: CatalogMetric[] = []

  // 1. Analysis metrics: always listed; unavailable ones say why.
  if (input.analysis) {
    const metrics = input.analysis.current.metrics as Record<string, MetricResult>
    for (const [key, group] of Object.entries(ANALYSIS_GROUPS)) {
      const metric = metrics[key]
      if (!metric) continue
      out.push({
        id: `a.${key}`,
        family: 'analysis',
        measure: key,
        group,
        unit: metric.unit,
        currency: metric.unit === 'money' ? (metric.currency ?? base) : null,
        aggregation: metric.unit === 'ratio' ? 'rate' : 'sum',
        periodic: true,
        connectionId: null,
        sourceName: null,
        providerKey: null,
        series: false,
        rows: true,
        availability:
          metric.availability === 'available'
            ? 'ready'
            : metric.availability === 'degraded'
              ? 'partial'
              : 'unavailable',
        reason:
          metric.unavailableReason ?? (metric.availability === 'degraded' ? 'DEGRADED' : null),
        lastSyncAt: null,
        trust: metric.trust,
      })
    }
  }

  // 2. Native CRM: part of every workspace, it does not take a source slot.
  if (input.crm) {
    for (const def of CRM_MEASURES) {
      out.push({
        id: `crm.${def.measure}`,
        family: 'crm',
        measure: `crm.${def.measure}`,
        group: def.group,
        unit: def.unit,
        currency: def.unit === 'money' ? base : null,
        aggregation: def.aggregation,
        periodic: def.periodic,
        connectionId: null,
        sourceName: null,
        providerKey: null,
        series: false,
        rows: true,
        availability: input.crm.hasDeals ? 'ready' : 'no_data',
        reason: input.crm.hasDeals ? null : 'NO_DEALS_YET',
        lastSyncAt: null,
        trust: 'VERIFIED',
      })
    }
  }

  // 3. Source fields: every numeric field that really arrived, per source and currency.
  const byConnection = new Map<string, CanonicalRecord[]>()
  for (const record of input.records) {
    if (record.deleted) continue
    const list = byConnection.get(record.connectionId)
    if (list) list.push(record)
    else byConnection.set(record.connectionId, [record])
  }
  for (const connection of input.connections) {
    const records = byConnection.get(connection.id) ?? []
    if (!records.length) continue
    const state = connectionState(connection, now)
    const seen = new Map<string, CatalogMetric>()
    const add = (
      type: CanonicalType,
      field: string,
      unit: CatalogUnit,
      group: MetricGroup,
      currency: string | null,
    ) => {
      const id = sourceMetricId(connection.id, type, field, currency, base)
      if (seen.has(id)) return
      seen.set(id, {
        id,
        family: 'source',
        measure: field === 'count' ? `records.${type}` : `${type}.${field}`,
        group,
        unit,
        currency,
        aggregation: field === 'count' ? 'count' : 'sum',
        periodic: true,
        connectionId: connection.id,
        sourceName: connection.displayName,
        providerKey: connection.providerKey,
        series: true,
        rows: true,
        ...state,
        trust: state.availability === 'ready' ? 'OBSERVED' : 'DEGRADED',
      })
    }
    for (const record of records) {
      const type = record.canonicalType
      add(type, 'count', 'count', COUNT_GROUP[type], null)
      for (const def of SOURCE_FIELDS[type] ?? []) {
        const read = readField(record, def.field)
        if (!read) continue
        add(
          type,
          def.field,
          def.unit,
          def.group,
          def.unit === 'money' ? (read.currency ?? base) : null,
        )
      }
    }
    out.push(...seen.values())
  }

  // 4. Products: catalog, stock and sales of each product source.
  const connectionsById = new Map(input.connections.map((connection) => [connection.id, connection]))
  for (const facts of input.products) {
    const connection = connectionsById.get(facts.connectionId)
    if (!connection) continue
    const state = connectionState(connection, now)
    // Another kind of line does not prove this measure's document scope exists.
    const hasSaleLines = facts.lines.some((line) => line.kind === 'sale')
    const hasReturnLines = facts.lines.some((line) => line.kind === 'return')
    for (const def of PRODUCT_MEASURES) {
      const lineKind = productLineKind(def.measure)
      const missingLineEvidence = lineKind !== null &&
        missingProductDocuments(facts, lineKind) &&
        !(lineKind === 'sale' ? hasSaleLines : hasReturnLines)
      const missing =
        (def.needs === 'cards' && facts.cards.length === 0) ||
        (def.needs === 'stock' && facts.stock === null) ||
        (def.needs === 'lines' && missingLineEvidence)
      out.push({
        id: `p.${idPart(connection.id)}.${def.measure}`,
        family: 'products',
        measure: `products.${def.measure}`,
        group: 'products',
        unit: def.unit,
        currency: def.unit === 'money' ? base : null,
        aggregation: def.aggregation,
        periodic: def.periodic,
        connectionId: connection.id,
        sourceName: connection.displayName,
        providerKey: connection.providerKey,
        series: def.needs === 'lines',
        rows: true,
        availability: missing ? 'unavailable' : state.availability,
        reason: missing ? 'NOT_IN_ARCHIVE' : state.reason,
        lastSyncAt: state.lastSyncAt,
        trust: missing ? 'UNAVAILABLE' : 'OBSERVED',
      })
    }
  }
  return out
}

// DateTimeFormat construction dominates source-series and 2000-row export formatting.
// Cache only timezone -> formatter (never tenant/customer data), with a fixed upper bound.
const LOCAL_DAY_FORMATTER_LIMIT = 32
const localDayFormatters = new Map<string, Intl.DateTimeFormat>()

/** Local calendar day (YYYY-MM-DD) of an ISO time in the workspace time zone. */
export function localDay(iso: string, timeZone: string): string {
  try {
    let formatter = localDayFormatters.get(timeZone)
    if (!formatter) {
      formatter = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      })
      if (localDayFormatters.size >= LOCAL_DAY_FORMATTER_LIMIT) {
        const firstKey = localDayFormatters.keys().next().value
        if (firstKey !== undefined) localDayFormatters.delete(firstKey)
      }
      localDayFormatters.set(timeZone, formatter)
    }
    return formatter.format(new Date(iso))
  } catch {
    return iso.slice(0, 10)
  }
}

function inPeriod(iso: string, period: Period): boolean {
  return iso >= period.from && iso < period.to
}

function seriesOf(points: Map<string, number>): MetricPoint[] {
  return [...points.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, value]) => ({ date, value }))
}

export type ValueContext = {
  workspace: Workspace
  records: CanonicalRecord[]
  analysis: WorkspaceAnalysis | null
  crm: AskCrmReader | null
  products: ProductFacts[]
  period: Period
  comparison: Period
  now: Date
  /** Source grouping lives in this request only. Row-only drill-down does not allocate it. */
  sourceIndex?: SourceRecordIndex
}

const FORMULAS: Record<CatalogFamily, string> = {
  analysis: 'analysis',
  source: 'source_sum',
  crm: 'crm_totals',
  products: 'product_archive',
}

type SourceSelection = { metric: CatalogMetric; type: CanonicalType; field: string }

function sourceSelection(metric: CatalogMetric): SourceSelection | null {
  if (metric.family !== 'source') return null
  const [type, ...rest] = metric.measure.startsWith('records.')
    ? [metric.measure.slice('records.'.length), 'count']
    : metric.measure.split('.')
  if (!type) return null
  return { metric, type: type as CanonicalType, field: rest.join('.') }
}

type SourceRecordIndex = Map<string, Map<CanonicalType, CanonicalRecord[]>>

/** Build once per values request; never share canonical rows between workspaces or requests. */
function indexSourceRecords(records: readonly CanonicalRecord[]): SourceRecordIndex {
  const index: SourceRecordIndex = new Map()
  for (const record of records) {
    if (record.deleted) continue
    let types = index.get(record.connectionId)
    if (!types) {
      types = new Map()
      index.set(record.connectionId, types)
    }
    const rows = types.get(record.canonicalType)
    if (rows) rows.push(record)
    else types.set(record.canonicalType, [record])
  }
  return index
}

function sourceRecords(
  ctx: ValueContext,
  selection: SourceSelection,
  index?: SourceRecordIndex,
): CanonicalRecord[] {
  // The drill-down path may read one metric; values requests pass a shared index.
  if (index) return index.get(selection.metric.connectionId ?? '')?.get(selection.type) ?? []
  return ctx.records.filter(
    (record) =>
      !record.deleted &&
      record.connectionId === selection.metric.connectionId &&
      record.canonicalType === selection.type,
  )
}

function matchesCurrency(read: FieldRead, metric: CatalogMetric, base: string): boolean {
  if (!read) return false
  if (metric.unit !== 'money') return true
  return (read.currency ?? base) === metric.currency
}

function sourceValue(ctx: ValueContext, selection: SourceSelection, withSeries: boolean, index: SourceRecordIndex) {
  const { metric, field } = selection
  const base = ctx.workspace.baseCurrency
  const records = sourceRecords(ctx, selection, index)
  let firstObservedAt: string | null = null
  let currentTotal = 0
  let currentBasis = 0
  let previousTotal = 0
  let previousBasis = 0
  const points = withSeries ? new Map<string, number>() : null

  // A source can have USD payments long before its first RUB payment (or have
  // payments but no refunds). The first *matching* field/currency, never the
  // first generic source record, determines whether an empty period means 0.
  // One pass also computes both periods and the optional daily series.
  for (const record of records) {
    const read = field === 'count' ? { value: 1, currency: null } : readField(record, field)
    if (!read || (field !== 'count' && !matchesCurrency(read, metric, base))) continue
    const at = recordTime(record)
    if (firstObservedAt === null || at < firstObservedAt) firstObservedAt = at
    if (inPeriod(at, ctx.period)) {
      currentTotal += read.value
      currentBasis += 1
      if (points) {
        const day = localDay(at, ctx.workspace.timezone)
        points.set(day, (points.get(day) ?? 0) + read.value)
      }
    }
    if (inPeriod(at, ctx.comparison)) {
      previousTotal += read.value
      previousBasis += 1
    }
  }

  const observed = firstObservedAt
  const current = currentBasis > 0 || (observed !== null && observed <= ctx.period.from)
    ? currentTotal : null
  const previous = previousBasis > 0 || (observed !== null && observed <= ctx.comparison.from)
    ? previousTotal : null
  return {
    value: current,
    comparison: previous,
    basis: currentBasis,
    series: points ? seriesOf(points) : null,
  }
}

type CrmQueryCache = {
  stages: Promise<Map<string, CrmStage>> | null
  totals: Map<string, ReturnType<AskCrmReader['dealTotals']>>
  periods: Map<string, ReturnType<AskCrmReader['dealPeriodTotals']>>
}

/** Reuse identical aggregate queries only inside one metricValues request/actor scope. */
function newCrmQueryCache(): CrmQueryCache {
  return { stages: null, totals: new Map(), periods: new Map() }
}

async function crmValue(ctx: ValueContext, metric: CatalogMetric, cache: CrmQueryCache) {
  const reader = ctx.crm
  if (!reader) return { value: null, comparison: null, basis: null }
  const workspaceId = ctx.workspace.id
  const currency = ctx.workspace.baseCurrency
  cache.stages ??= reader.listStages(workspaceId).then((items) => new Map(items.map((stage) => [stage.id, stage])))
  const stages = await cache.stages
  const kind = (stageId: string) => stages.get(stageId)?.kind ?? 'open'
  const measure = metric.measure.slice('crm.'.length)
  const owners = metric.filter?.ownerUserId ? [metric.filter.ownerUserId] : undefined
  const ownerKey = metric.filter?.ownerUserId ?? null
  const inPipeline = (stageId: string) =>
    !metric.filter?.pipelineId || stages.get(stageId)?.pipelineId === metric.filter.pipelineId
  if (measure === 'open_deals' || measure === 'open_amount') {
    const key = JSON.stringify([workspaceId, currency, ownerKey])
    let query = cache.totals.get(key)
    if (!query) {
      query = reader.dealTotals(workspaceId, {
        currency,
        ...(owners ? { ownerUserIds: owners } : {}),
      })
      cache.totals.set(key, query)
    }
    const totals = (await query).filter((row) => inPipeline(row.stageId))
    let count = 0
    let amount = 0
    for (const row of totals) {
      if (kind(row.stageId) !== 'open') continue
      count += row.count
      amount += row.amountMinor
    }
    return { value: measure === 'open_deals' ? count : amount, comparison: null, basis: count }
  }
  const periodValue = async (period: Period) => {
    const key = JSON.stringify([workspaceId, currency, ownerKey, period.from, period.to])
    let query = cache.periods.get(key)
    if (!query) {
      query = reader.dealPeriodTotals(workspaceId, {
        ...period,
        currency,
        ...(owners ? { ownerUserIds: owners } : {}),
      })
      cache.periods.set(key, query)
    }
    return crmPeriodMeasure((await query).filter((row) => inPipeline(row.stageId)), kind, measure)
  }
  const current = await periodValue(ctx.period)
  const previous = await periodValue(ctx.comparison)
  return { value: current.value, comparison: previous.value, basis: current.basis }
}

type CrmPeriodRow = Awaited<ReturnType<AskCrmReader['dealPeriodTotals']>>[number]

/** One CRM measure over deal rows of a period; the same arithmetic for the total and every group. */
function crmPeriodMeasure(
  rows: readonly CrmPeriodRow[],
  kind: (stageId: string) => string,
  measure: string,
): { value: number | null; basis: number | null } {
  let created = 0
  let won = 0
  let lost = 0
  let wonAmount = 0
  let wonAmountUnknown = 0
  let cycleSum = 0
  let cycleCount = 0
  for (const row of rows) {
    created += row.created
    const k = kind(row.stageId)
    if (k === 'won') {
      won += row.closed
      wonAmount += row.closedAmountMinor
      wonAmountUnknown += row.closedAmountUnknown
    }
    if (k === 'lost') lost += row.closed
    if (k !== 'open') {
      cycleSum += row.cycleDaysSum
      cycleCount += row.cycleCount
    }
  }
  switch (measure) {
    case 'new_deals':
      return { value: created, basis: created }
    case 'won_deals':
      return { value: won, basis: won }
    case 'lost_deals':
      return { value: lost, basis: lost }
    case 'won_amount':
      return { value: won === 0 || won > wonAmountUnknown ? wonAmount : null, basis: won }
    case 'win_rate':
      return { value: won + lost > 0 ? won / (won + lost) : null, basis: won + lost }
    case 'avg_won_amount': {
      const known = won - wonAmountUnknown
      return { value: known > 0 ? Math.round(wonAmount / known) : null, basis: known }
    }
    case 'avg_cycle_days':
      return {
        value: cycleCount > 0 ? Math.round((cycleSum / cycleCount) * 10) / 10 : null,
        basis: cycleCount,
      }
    default:
      return { value: null, basis: null }
  }
}

function productValue(ctx: ValueContext, metric: CatalogMetric, withSeries: boolean) {
  const facts = ctx.products.find((item) => item.connectionId === metric.connectionId)
  const empty = { value: null, comparison: null, basis: null, series: null, partial: false }
  if (!facts) return empty
  const measure = metric.measure.slice('products.'.length)
  const active = facts.cards.filter((card) => !card.archived)
  const stockById = new Map((facts.stock ?? []).map((row) => [row.id, row]))
  switch (measure) {
    case 'sku_total':
      return {
        ...empty,
        value: facts.cards.length,
        basis: facts.cards.length,
        partial: facts.cardsTruncated,
      }
    case 'sku_active':
      return { ...empty, value: active.length, basis: active.length, partial: facts.cardsTruncated }
    case 'stock_units':
    case 'reserved_units':
    case 'stock_value':
    case 'out_of_stock': {
      if (facts.stock === null) return empty
      let total = 0
      let basis = 0
      let unknownCost = 0
      let unknownQuantity = 0
      const stockTruncated = facts.stockTruncated === true
      for (const row of facts.stock) {
        if (measure === 'stock_units') {
          if (row.stock === null) unknownQuantity += 1
          else { total += row.stock; basis += 1 }
        }
        if (measure === 'reserved_units') {
          if (row.reserve === null) unknownQuantity += 1
          else { total += row.reserve; basis += 1 }
        }
        if (measure === 'stock_value') {
          if (row.stock === null) unknownQuantity += 1
          else if (row.stock > 0) {
            if (row.cost === null) unknownCost += 1
            else { total += Math.round(row.stock * row.cost); basis += 1 }
          }
        }
      }
      if (measure === 'out_of_stock') {
        // A missing stock row, partial product catalog or unknown stock cannot
        // certify zero out-of-stock products. Count only observed quantities.
        const catalogIncomplete = facts.cardsTruncated ||
          facts.missing.includes('product') || facts.missing.includes('variant')
        let unknownStock = 0
        for (const card of active) {
          if (card.kind !== 'product' && card.kind !== 'variant') continue
          const quantity = stockById.get(card.id)?.stock
          if (quantity === null || quantity === undefined) {
            unknownStock += 1
            continue
          }
          basis += 1
          if (quantity <= 0) total += 1
        }
        const incomplete = unknownStock > 0 || catalogIncomplete || stockTruncated
        return {
          ...empty,
          value: basis > 0 || !incomplete ? total : null,
          basis,
          partial: incomplete,
        }
      }
      // A catalog containing only unread quantities/prices (or stopped at the
      // provider page cap) has no trustworthy zero inventory or zero valuation.
      const incomplete = unknownQuantity > 0 || unknownCost > 0 || stockTruncated
      return {
        ...empty,
        value: basis > 0 || !incomplete ? total : null,
        basis,
        partial: incomplete,
      }
    }
    default:
      break
  }
  const kind = productLineKind(measure)
  if (!kind) return empty
  const partial = missingProductDocuments(facts, kind) ||
    facts.documentsWithoutLines > 0 || facts.documentsTruncated
  const windowStart = ctx.now.getTime() - PRODUCT_LINE_WINDOW_DAYS * 86_400_000
  const lineSum = (period: Period) => {
    if (Date.parse(period.from) < windowStart - 86_400_000) return { value: null, basis: 0 }
    let total = 0
    let basis = 0
    for (const line of facts.lines) {
      if (line.kind !== kind || !inPeriod(line.at, period)) continue
      basis += 1
      total += measure === 'sold_units' || measure === 'returned_units' ? line.units : line.revenue
    }
    // Truncated/unread documents without matching lines are not a certified zero.
    return { value: basis > 0 || !partial ? total : null, basis }
  }
  const current = lineSum(ctx.period)
  const comparison = lineSum(ctx.comparison)
  let series: MetricPoint[] | null = null
  if (withSeries) {
    const points = new Map<string, number>()
    for (const line of facts.lines) {
      if (line.kind !== kind || !inPeriod(line.at, ctx.period)) continue
      const day = localDay(line.at, ctx.workspace.timezone)
      const amount = measure === 'sold_units' || measure === 'returned_units'
        ? line.units : line.revenue
      points.set(day, (points.get(day) ?? 0) + amount)
    }
    series = seriesOf(points)
  }
  return {
    value: current.value,
    comparison: comparison.value,
    basis: current.basis,
    series,
    partial,
  }
}

/** Values for catalog entries over one period; every widget, report and export calls this. */
export async function metricValues(
  ctx: ValueContext,
  metrics: CatalogMetric[],
  options: { series: boolean },
): Promise<MetricValue[]> {
  const asOf = ctx.now.toISOString()
  const out: MetricValue[] = []
  // Per-call caches: no global or cross-workspace sharing of CRM access or canonical rows.
  const crmCache = newCrmQueryCache()
  for (const metric of metrics) {
    const base: Omit<MetricValue, 'value' | 'comparison' | 'basis' | 'series'> = {
      id: metric.id,
      availability: metric.availability,
      reason: metric.reason,
      currency: metric.currency,
      formula: FORMULAS[metric.family],
      asOf,
    }
    if (metric.family === 'analysis') {
      const key = metric.measure
      const current = (ctx.analysis?.current.metrics as Record<string, MetricResult> | undefined)?.[
        key
      ]
      const previous = (
        ctx.analysis?.comparison.metrics as Record<string, MetricResult> | undefined
      )?.[key]
      out.push({
        ...base,
        value: current?.value ?? null,
        comparison: previous?.value ?? null,
        basis: null,
        series: null,
      })
      continue
    }
    if (metric.family === 'crm') {
      const value = await crmValue(ctx, metric, crmCache)
      out.push({ ...base, ...value, series: null })
      continue
    }
    if (metric.family === 'products') {
      const value = productValue(ctx, metric, options.series && metric.series)
      out.push({
        ...base,
        value: value.value,
        comparison: value.comparison,
        basis: value.basis,
        series: value.series,
        availability:
          value.partial && metric.availability === 'ready' ? 'partial' : metric.availability,
        reason: value.partial && metric.availability === 'ready' ? 'PARTIAL_SOURCE' : metric.reason,
      })
      continue
    }
    const selection = sourceSelection(metric)
    if (!selection) {
      out.push({ ...base, value: null, comparison: null, basis: null, series: null })
      continue
    }
    const sourceIndex = (ctx.sourceIndex ??= indexSourceRecords(ctx.records))
    const value = sourceValue(ctx, selection, options.series, sourceIndex)
    out.push({
      ...base,
      ...value,
      availability:
        value.value === null && base.availability === 'ready' ? 'no_data' : base.availability,
      reason:
        value.value === null && base.availability === 'ready' ? 'NO_DATA_IN_PERIOD' : base.reason,
    })
  }
  return out
}

export const MAX_METRIC_ROWS = 2000

type RankedTopRow<T> = { row: T; order: number }

/** Bounded stable top-K shared by source recency and product value drill-down.
 * A full sort of all source records was O(n log n) with O(n) temporary memory;
 * this heap keeps only MAX_METRIC_ROWS, O(n log K) time and O(K) memory.
 * rank(a,b) > 0 means a is better; equal ranks keep earlier source input order.
 */
class TopMetricRows<T> {
  private readonly heap: RankedTopRow<T>[] = []
  private seen = 0

  constructor(private readonly rank: (a: T, b: T) => number) {}

  private worse(a: RankedTopRow<T>, b: RankedTopRow<T>): boolean {
    const order = this.rank(a.row, b.row)
    return order < 0 || (order === 0 && a.order > b.order)
  }

  add(row: T): void {
    const candidate = { row, order: this.seen++ }
    const heap = this.heap
    if (heap.length < MAX_METRIC_ROWS) {
      heap.push(candidate)
      let index = heap.length - 1
      while (index > 0) {
        const parent = (index - 1) >> 1
        if (!this.worse(heap[index]!, heap[parent]!)) break
        ;[heap[index], heap[parent]] = [heap[parent]!, heap[index]!]
        index = parent
      }
      return
    }
    if (!this.worse(heap[0]!, candidate)) return
    heap[0] = candidate
    let index = 0
    while (index < heap.length) {
      const left = index * 2 + 1
      const right = left + 1
      let worst = index
      if (left < heap.length && this.worse(heap[left]!, heap[worst]!)) worst = left
      if (right < heap.length && this.worse(heap[right]!, heap[worst]!)) worst = right
      if (worst === index) break
      ;[heap[index], heap[worst]] = [heap[worst]!, heap[index]!]
      index = worst
    }
  }

  finish(upstreamTruncated = false): { rows: T[]; truncated: boolean } {
    return {
      rows: this.heap
        .sort((a, b) => {
          const rank = this.rank(a.row, b.row)
          return rank !== 0 ? -rank : a.order - b.order
        })
        .map((item) => item.row),
      truncated: upstreamTruncated || this.seen > MAX_METRIC_ROWS,
    }
  }
}

type RecentSourceRow = { record: CanonicalRecord; at: string; read: FieldRead }
function sourceTimeRank(a: RecentSourceRow, b: RecentSourceRow): number {
  return a.at.localeCompare(b.at)
}
function productValueRank(a: MetricRow, b: MetricRow): number {
  const first = a.value === null || Number.isNaN(a.value) ? Number.NEGATIVE_INFINITY : a.value
  const second = b.value === null || Number.isNaN(b.value) ? Number.NEGATIVE_INFINITY : b.value
  return first === second ? 0 : first > second ? 1 : -1
}

/** Order of a stage across pipelines, for funnel charts: pipeline order is not known here, so stage position. */
function stagePosition(stage: { position: number } | undefined): number {
  return stage?.position ?? 9999
}

/** The rows a number is made of, for drill-down and export. Labels are the source's own names. */
export async function metricRows(
  ctx: ValueContext,
  metric: CatalogMetric,
): Promise<{ rows: MetricRow[]; truncated: boolean }> {
  const rows: MetricRow[] = []
  if (metric.family === 'source') {
    const selection = sourceSelection(metric)
    if (!selection) return { rows, truncated: false }
    const base = ctx.workspace.baseCurrency
    const top = new TopMetricRows<RecentSourceRow>(sourceTimeRank)
    // Export already indexed the snapshot for metricValues: examine only this source/type.
    // A standalone drill-down still scans once without allocating an O(N) index.
    const indexed = ctx.sourceIndex
    const candidates = indexed ? sourceRecords(ctx, selection, indexed) : ctx.records
    for (const record of candidates) {
      if (!indexed &&
          (record.deleted || record.connectionId !== selection.metric.connectionId ||
           record.canonicalType !== selection.type)) continue
      const at = recordTime(record)
      if (!inPeriod(at, ctx.period)) continue
      const read: FieldRead = selection.field === 'count'
        ? { value: 1, currency: null }
        : readField(record, selection.field)
      if (selection.field !== 'count' && !matchesCurrency(read, metric, base)) continue
      top.add({ record, at, read })
    }
    const ranked = top.finish()
    return {
      rows: ranked.rows.map(({ record, at, read }) => {
        const attributes = record.attributes
        return {
          date: localDay(at, ctx.workspace.timezone),
          label:
            attributes.displayLabel ??
            attributes.campaignName ??
            attributes.landingPage ??
            record.nativeStatus ??
            record.canonicalType,
          value: read?.value ?? null,
          ...(record.nativeStatus ? { extra: { status: record.nativeStatus } } : {}),
        }
      }),
      truncated: ranked.truncated,
    }
  }
  if (metric.family === 'products') {
    const facts = ctx.products.find((item) => metric.connectionId === item.connectionId)
    if (!facts) return { rows, truncated: false }
    const measure = metric.measure.slice('products.'.length)
    // Inventory totals sum the provider's stock rows, including archived or not-yet-loaded
    // cards. Drill-down must use the same set, not only the visible active card catalog.
    if (measure === 'stock_units' || measure === 'reserved_units' || measure === 'stock_value') {
      if (facts.stock === null) return { rows, truncated: false }
      const cardsById = new Map(facts.cards.map((card) => [card.id, card]))
      const top = new TopMetricRows<MetricRow>(productValueRank)
      for (const stockRow of facts.stock) {
        const value = measure === 'stock_units'
          ? stockRow.stock
          : measure === 'reserved_units'
            ? stockRow.reserve
            : stockRow.stock !== null && stockRow.stock > 0 && stockRow.cost !== null
              ? Math.round(stockRow.stock * stockRow.cost) : null
        if (value === null) continue
        const card = cardsById.get(stockRow.id)
        top.add({
          date: null,
          label: card?.name ?? stockRow.id,
          value,
          extra: {
            article: card?.article ?? null, code: card?.code ?? null, folder: card?.folder ?? null,
            stock: stockRow.stock, salePrice: card?.salePrice ?? null,
          },
        })
      }
      return top.finish(facts.stockTruncated === true)
    }
    const stock = new Map((facts.stock ?? []).map((row) => [row.id, row]))
    const sold = new Map<string, { units: number; revenue: number; returned: number; returnsAmount: number }>()
    for (const line of facts.lines) {
      if (!inPeriod(line.at, ctx.period)) continue
      const entry = sold.get(line.productId) ?? { units: 0, revenue: 0, returned: 0, returnsAmount: 0 }
      if (line.kind === 'sale') {
        entry.units += line.units
        entry.revenue += line.revenue
      } else {
        entry.returned += line.units
        entry.returnsAmount += line.revenue
      }
      sold.set(line.productId, entry)
    }
    const top = new TopMetricRows<MetricRow>(productValueRank)
    if (['sold_units', 'sales_revenue', 'returned_units', 'returns_amount'].includes(measure)) {
      // Document lines are the source of truth for historical transactions.
      // A product may have been archived or its card may not be in the catalog snapshot.
      // Do not silently drop revenue/returns when a card is unavailable.
      const cardsById = new Map(facts.cards.map((card) => [card.id, card]))
      for (const [productId, sales] of sold) {
        const value = measure === 'sold_units' ? sales.units
          : measure === 'sales_revenue' ? sales.revenue
            : measure === 'returned_units' ? sales.returned : sales.returnsAmount
        if (!value) continue
        const card = cardsById.get(productId)
        const stockRow = stock.get(productId)
        top.add({
          date: null,
          label: card?.name ?? productId,
          value,
          extra: {
            article: card?.article ?? null, code: card?.code ?? null, folder: card?.folder ?? null,
            stock: stockRow?.stock ?? null, salePrice: card?.salePrice ?? null,
          },
        })
      }
      return top.finish(facts.documentsTruncated || facts.documentsWithoutLines > 0)
    }
    for (const card of facts.cards) {
      if (measure !== 'sku_total' && card.archived) continue
      if (measure === 'out_of_stock' && card.kind !== 'product' && card.kind !== 'variant') continue
      const stockRow = stock.get(card.id)
      if (measure === 'out_of_stock' &&
          (stockRow?.stock === null || stockRow?.stock === undefined || stockRow.stock > 0)) continue
      top.add({
        date: null,
        label: card.name,
        value: 1,
        extra: {
          article: card.article,
          code: card.code,
          folder: card.folder,
          stock: stockRow?.stock ?? null,
          salePrice: card.salePrice,
        },
      })
    }
    return top.finish(facts.cardsTruncated)
  }
  if (metric.family === 'crm' && ctx.crm) {
    const workspaceId = ctx.workspace.id
    const stages = await ctx.crm.listStages(workspaceId)
    const pipelines = new Map((await ctx.crm.listPipelines(workspaceId)).map((p) => [p.id, p.name]))
    const name = new Map(stages.map((stage) => [stage.id, stage]))
    const money = metric.unit === 'money'
    const owners = metric.filter?.ownerUserId ? { ownerUserIds: [metric.filter.ownerUserId] } : {}
    const inPipeline = (stageId: string) =>
      !metric.filter?.pipelineId || name.get(stageId)?.pipelineId === metric.filter.pipelineId
    if (!metric.periodic) {
      const totals = (
        await ctx.crm.dealTotals(workspaceId, { currency: ctx.workspace.baseCurrency, ...owners })
      ).filter((row) => inPipeline(row.stageId))
      const byStage = new Map<string, { count: number; amount: number }>()
      for (const row of totals) {
        const stage = name.get(row.stageId)
        if ((stage?.kind ?? 'open') !== 'open') continue
        const entry = byStage.get(row.stageId) ?? { count: 0, amount: 0 }
        entry.count += row.count
        entry.amount += row.amountMinor
        byStage.set(row.stageId, entry)
      }
      for (const [stageId, entry] of byStage) {
        const stage = name.get(stageId)
        rows.push({
          date: null,
          label:
            [pipelines.get(stage?.pipelineId ?? ''), stage?.name].filter(Boolean).join(' · ') ||
            stageId,
          value: money ? entry.amount : entry.count,
          extra: {
            deals: entry.count,
            amount: entry.amount,
            position: stagePosition(name.get(stageId)),
          },
        })
      }
    } else {
      const totals = (
        await ctx.crm.dealPeriodTotals(workspaceId, {
          ...ctx.period,
          currency: ctx.workspace.baseCurrency,
          ...owners,
        })
      ).filter((row) => inPipeline(row.stageId))
      // Each row is the same measure as the widget, split by stage, so the rows add up to the value.
      const measure = metric.measure.slice('crm.'.length)
      const byStage = new Map<
        string,
        {
          created: number
          closed: number
          amount: number
          unknown: number
          cycleSum: number
          cycleCount: number
        }
      >()
      for (const row of totals) {
        const entry = byStage.get(row.stageId) ?? {
          created: 0,
          closed: 0,
          amount: 0,
          unknown: 0,
          cycleSum: 0,
          cycleCount: 0,
        }
        entry.created += row.created
        entry.closed += row.closed
        entry.amount += row.closedAmountMinor
        entry.unknown += row.closedAmountUnknown
        entry.cycleSum += row.cycleDaysSum
        entry.cycleCount += row.cycleCount
        byStage.set(row.stageId, entry)
      }
      for (const [stageId, entry] of byStage) {
        const stage = name.get(stageId)
        const kind = stage?.kind ?? 'open'
        let value: number | null
        switch (measure) {
          case 'new_deals':
            value = entry.created
            break
          case 'won_deals':
            value = kind === 'won' ? entry.closed : 0
            break
          case 'lost_deals':
            value = kind === 'lost' ? entry.closed : 0
            break
          case 'won_amount':
            value = kind !== 'won' ? 0 : entry.closed > entry.unknown ? entry.amount : null
            break
          case 'avg_won_amount': {
            const known = entry.closed - entry.unknown
            value = kind === 'won' && known > 0 ? Math.round(entry.amount / known) : null
            break
          }
          case 'avg_cycle_days':
            value =
              kind !== 'open' && entry.cycleCount > 0
                ? Math.round((entry.cycleSum / entry.cycleCount) * 10) / 10
                : null
            break
          default:
            // A share has no per-stage value: the row shows how many deals closed there.
            value = null
        }
        const relevant =
          measure === 'new_deals'
            ? entry.created > 0
            : measure === 'win_rate'
              ? kind !== 'open' && entry.closed > 0
              : measure === 'avg_cycle_days'
                ? kind !== 'open' && entry.cycleCount > 0
                : measure === 'lost_deals'
                  ? kind === 'lost' && entry.closed > 0
                  : kind === 'won' && entry.closed > 0
        if (!relevant) continue
        rows.push({
          date: null,
          label:
            [pipelines.get(stage?.pipelineId ?? ''), stage?.name].filter(Boolean).join(' · ') ||
            stageId,
          value,
          extra: { created: entry.created, closed: entry.closed, position: stagePosition(stage) },
        })
      }
    }
    rows.sort((a, b) => (b.value ?? 0) - (a.value ?? 0))
    return { rows, truncated: false }
  }
  return { rows, truncated: false }
}

export const PRODUCT_WINDOW = PRODUCT_LINE_WINDOW_DAYS

/** How a CRM number can be split in reports, like the grouping in HubSpot and Pipedrive Insights. */
export const BREAKDOWN_DIMENSIONS = ['owner', 'pipeline', 'stage', 'month', 'lost_reason'] as const
export type BreakdownDimension = (typeof BREAKDOWN_DIMENSIONS)[number]
export type BreakdownRow = {
  /** Owner user id, pipeline id, stage id, `YYYY-MM` or the lost reason; null = not set. */
  key: string | null
  label: string | null
  value: number | null
  basis: number | null
}

/** Start of the calendar month that holds `iso`, in the workspace time zone, as an instant. */
function monthStart(year: number, month: number, timeZone: string): number {
  const guess = Date.UTC(year, month, 1)
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).formatToParts(new Date(guess))
    const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0)
    const wall = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'))
    return guess - (wall - guess)
  } catch {
    return guess
  }
}

/** The period cut into calendar months of the workspace; the first and last may be partial. */
export function periodMonths(period: Period, timeZone: string): Array<{ key: string } & Period> {
  const out: Array<{ key: string } & Period> = []
  const end = Date.parse(period.to)
  let [year, month] = localDay(period.from, timeZone).split('-').map(Number) as [number, number]
  month -= 1
  let from = Date.parse(period.from)
  while (from < end && out.length < 24) {
    const nextMonth = month === 11 ? [year + 1, 0] : [year, month + 1]
    const next = monthStart(nextMonth[0]!, nextMonth[1]!, timeZone)
    const to = Math.min(next, end)
    out.push({
      key: `${year}-${String(month + 1).padStart(2, '0')}`,
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
    })
    from = to
    ;[year, month] = nextMonth as [number, number]
  }
  return out
}

/**
 * A CRM number split by owner, pipeline, stage, month or lost reason. Every group uses the same
 * arithmetic as the widget, so counts and sums add up to the widget value. Null for numbers that
 * cannot be split this way (a reason exists only for lost deals; a live number has no months).
 */
export async function metricBreakdown(
  ctx: ValueContext,
  metric: CatalogMetric,
  by: BreakdownDimension,
): Promise<BreakdownRow[] | null> {
  const reader = ctx.crm
  if (metric.family !== 'crm' || !reader) return null
  const workspaceId = ctx.workspace.id
  const currency = ctx.workspace.baseCurrency
  const measure = metric.measure.slice('crm.'.length)
  const stageList = await reader.listStages(workspaceId)
  const stages = new Map(stageList.map((stage) => [stage.id, stage]))
  const pipelines = new Map((await reader.listPipelines(workspaceId)).map((p) => [p.id, p.name]))
  const kind = (stageId: string) => stages.get(stageId)?.kind ?? 'open'
  const owners = metric.filter?.ownerUserId ? [metric.filter.ownerUserId] : undefined
  const inPipeline = (stageId: string) =>
    !metric.filter?.pipelineId || stages.get(stageId)?.pipelineId === metric.filter.pipelineId
  const stageLabel = (stageId: string) => {
    const stage = stages.get(stageId)
    return [pipelines.get(stage?.pipelineId ?? ''), stage?.name].filter(Boolean).join(' · ') || null
  }
  const groupOf = (row: { ownerUserId: string | null; stageId: string }) => {
    const stage = stages.get(row.stageId)
    if (by === 'owner') return { key: row.ownerUserId, label: null }
    if (by === 'pipeline')
      return {
        key: stage?.pipelineId ?? null,
        label: pipelines.get(stage?.pipelineId ?? '') ?? null,
      }
    return { key: row.stageId, label: stageLabel(row.stageId) }
  }
  const sorted = (rows: BreakdownRow[]) =>
    rows.sort((a, b) => (b.value ?? -Infinity) - (a.value ?? -Infinity))

  if (!metric.periodic) {
    if (by === 'month' || by === 'lost_reason') return null
    const totals = (
      await reader.dealTotals(workspaceId, {
        currency,
        ...(owners ? { ownerUserIds: owners } : {}),
      })
    ).filter((row) => inPipeline(row.stageId) && kind(row.stageId) === 'open')
    const groups = new Map<string, BreakdownRow>()
    for (const row of totals) {
      const group = groupOf(row)
      const entry = groups.get(group.key ?? '') ?? { ...group, value: 0, basis: 0 }
      entry.value! += measure === 'open_deals' ? row.count : row.amountMinor
      entry.basis! += row.count
      groups.set(group.key ?? '', entry)
    }
    return sorted([...groups.values()])
  }

  if (by === 'month') {
    const out: BreakdownRow[] = []
    for (const month of periodMonths(ctx.period, ctx.workspace.timezone ?? 'UTC')) {
      const rows = (
        await reader.dealPeriodTotals(workspaceId, {
          from: month.from,
          to: month.to,
          currency,
          ...(owners ? { ownerUserIds: owners } : {}),
        })
      ).filter((row) => inPipeline(row.stageId))
      out.push({ key: month.key, label: month.key, ...crmPeriodMeasure(rows, kind, measure) })
    }
    return out
  }

  if (by === 'lost_reason') {
    if (measure !== 'lost_deals' || !('dealLostReasons' in reader)) return null
    const lostReasons = (reader as AskCrmReader & Pick<CrmStore, 'dealLostReasons'>).dealLostReasons
    const rows = (
      await lostReasons.call(reader, workspaceId, {
        ...ctx.period,
        ...(owners ? { ownerUserIds: owners } : {}),
      })
    ).filter((row) => inPipeline(row.stageId) && kind(row.stageId) === 'lost')
    const groups = new Map<string, BreakdownRow>()
    for (const row of rows) {
      const entry = groups.get(row.lostReason ?? '') ?? {
        key: row.lostReason,
        label: row.lostReason,
        value: 0,
        basis: 0,
      }
      entry.value! += row.count
      entry.basis! += row.count
      groups.set(row.lostReason ?? '', entry)
    }
    return sorted([...groups.values()])
  }

  const rows = (
    await reader.dealPeriodTotals(workspaceId, {
      ...ctx.period,
      currency,
      ...(owners ? { ownerUserIds: owners } : {}),
    })
  ).filter((row) => inPipeline(row.stageId))
  const groups = new Map<
    string,
    { key: string | null; label: string | null; rows: CrmPeriodRow[] }
  >()
  for (const row of rows) {
    const group = groupOf(row)
    const entry = groups.get(group.key ?? '') ?? { ...group, rows: [] }
    entry.rows.push(row)
    groups.set(group.key ?? '', entry)
  }
  const out: BreakdownRow[] = []
  for (const group of groups.values()) {
    const result = crmPeriodMeasure(group.rows, kind, measure)
    // A group with nothing relevant for this number (no wins for a won sum) is left out.
    if (!result.basis) continue
    out.push({ key: group.key, label: group.label, ...result })
  }
  return sorted(out)
}
