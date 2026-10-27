import {
  isConnectionDegrading,
  isInPeriod,
  zonedLocalParts,
  zonedTimeToUtc,
  type CanonicalRecord,
  type CanonicalType,
  type Connection,
  type ConnectionCategory,
  type Period,
  type WorkspaceReportingPeriod,
} from '@aera/domain'

/**
 * Cross-source reconciliation for one business period: advertising → CRM → accounting (1C and
 * other ERP sources). Each source group reports the same measure under the same definition; a
 * pair of groups is compared only after the period has matured (late data has had time to
 * arrive) and every involved source has synced since. Sources are grouped by category, never by
 * provider.
 */
export const SOURCE_RECONCILIATION_VERSION = 1
export const DEFAULT_RECONCILIATION_THRESHOLD_PERCENT = 20
export const RECONCILIATION_THRESHOLD_LIMITS = { min: 1, max: 100 } as const

export const SOURCE_GROUPS = ['advertising', 'crm', 'accounting'] as const
export type SourceGroup = (typeof SOURCE_GROUPS)[number]

const GROUP_CATEGORIES: Record<SourceGroup, readonly ConnectionCategory[]> = {
  advertising: ['advertising'],
  crm: ['crm', 'sales'],
  accounting: ['erp'],
}

/**
 * Days after the period end during which a group's numbers still change: ad platforms restate
 * recent statistics, CRMs get back-dated edits, accounting posts documents late.
 */
export const RECONCILIATION_GRACE_DAYS: Record<SourceGroup, number> = {
  advertising: 7,
  crm: 2,
  accounting: 5,
}

export const RECONCILIATION_MEASURES = [
  'leads',
  'deals',
  'completed',
  'expected_revenue',
  'verified_revenue',
] as const
export type ReconciliationMeasure = (typeof RECONCILIATION_MEASURES)[number]

/** Below this the percentage is noise: no percent, no alert. Money in base-currency minor units. */
export const RECONCILIATION_MIN_DENOMINATOR = { count: 10, money: 100_000 } as const

type MeasureSpec = {
  unit: 'count' | 'money'
  /** Pair compared, upstream first. */
  pair: [SourceGroup, SourceGroup]
  /** The group whose value is the denominator of the percentage. */
  authority: SourceGroup
}

const MEASURES: Record<ReconciliationMeasure, MeasureSpec> = {
  leads: { unit: 'count', pair: ['advertising', 'crm'], authority: 'crm' },
  deals: { unit: 'count', pair: ['crm', 'accounting'], authority: 'crm' },
  completed: { unit: 'count', pair: ['crm', 'accounting'], authority: 'crm' },
  expected_revenue: { unit: 'money', pair: ['crm', 'accounting'], authority: 'crm' },
  verified_revenue: { unit: 'money', pair: ['crm', 'accounting'], authority: 'accounting' },
}

const OUTCOME_TYPES: readonly CanonicalType[] = ['opportunity', 'order', 'booking']

export type ReconciliationRowReason =
  'SOURCE_NOT_CONNECTED' | 'MEASURE_NOT_REPORTED' | 'AWAITING_FIRST_SYNC'

export type ReconciliationSource = {
  connectionId: string
  displayName: string
  latestSyncAt: string | null
  freshnessSeconds: number | null
  degraded: boolean
}

export type ReconciliationRow = {
  measure: ReconciliationMeasure
  group: SourceGroup
  unit: 'count' | 'money'
  value: number | null
  availability: 'available' | 'degraded' | 'unavailable'
  reason: ReconciliationRowReason | null
  /** This group's value is the denominator of the measure's percentage. */
  authority: boolean
  sources: ReconciliationSource[]
  /** Oldest latest-sync among the group's sources. */
  latestSyncAt: string | null
  freshnessSeconds: number | null
  /** End of the period plus the group's grace. */
  matureAt: string
}

export type ReconciliationStatus =
  'unavailable' | 'immature' | 'stale' | 'small_denominator' | 'ok' | 'mismatch'

export type ReconciliationComparison = {
  measure: ReconciliationMeasure
  unit: 'count' | 'money'
  from: SourceGroup
  to: SourceGroup
  fromValue: number | null
  toValue: number | null
  /** `to − from`; null when either side is unknown. */
  difference: number | null
  /** |to − from| ÷ the authority's value × 100; null with a small, zero or unknown denominator. */
  percent: number | null
  thresholdPercent: number
  status: ReconciliationStatus
  matureAt: string
}

export type SourceReconciliation = {
  version: number
  period: Period
  reportingPeriod: WorkspaceReportingPeriod
  /** IANA zone the period boundaries are computed in. */
  timezone: string
  currency: string
  thresholdPercent: number
  /** Every comparison is past its grace window. */
  mature: boolean
  rows: ReconciliationRow[]
  comparisons: ReconciliationComparison[]
}

const DAY_MS = 86_400_000

/**
 * The business period `offset` periods before the one containing `now`, in `timezone`.
 * offset 0 is the period in progress, 1 the last complete one.
 */
export function businessPeriod(
  reportingPeriod: WorkspaceReportingPeriod,
  timezone: string,
  now: Date,
  offset: number,
): Period {
  const local = zonedLocalParts(now.getTime(), timezone)
  const at = (year: number, month: number, day: number) => {
    const d = new Date(Date.UTC(year, month - 1, day))
    return new Date(
      zonedTimeToUtc(
        {
          year: d.getUTCFullYear(),
          month: d.getUTCMonth() + 1,
          day: d.getUTCDate(),
          hour: 0,
          minute: 0,
        },
        timezone,
      ),
    ).toISOString()
  }
  if (reportingPeriod === 'rolling_30') {
    // offset 0 ends at the coming midnight (today in progress); 1 ends at today's midnight.
    const end = offset === 0 ? local.day + 1 : local.day - (offset - 1) * 30
    return { from: at(local.year, local.month, end - 30), to: at(local.year, local.month, end) }
  }
  const months = reportingPeriod === 'calendar_quarter' ? 3 : 1
  const start = Math.floor((local.month - 1) / months) * months + 1 - offset * months
  return { from: at(local.year, start, 1), to: at(local.year, start + months, 1) }
}

export function reconcileSources(input: {
  period: Period
  reportingPeriod: WorkspaceReportingPeriod
  timezone: string
  baseCurrency: string
  connections: Connection[]
  records: CanonicalRecord[]
  thresholdPercent: number
  now: Date
}): SourceReconciliation {
  const { period, now } = input
  const end = Date.parse(period.to)
  const groupOf = (c: Connection): SourceGroup | null =>
    SOURCE_GROUPS.find((g) => GROUP_CATEGORIES[g].includes(c.category)) ?? null
  const members = new Map<SourceGroup, Connection[]>(SOURCE_GROUPS.map((g) => [g, []]))
  for (const c of input.connections) {
    const group = groupOf(c)
    if (group && c.health.status !== 'disconnected') members.get(group)!.push(c)
  }
  const groupOfConnection = new Map<string, SourceGroup>()
  for (const [group, list] of members) for (const c of list) groupOfConnection.set(c.id, group)
  const records = new Map<SourceGroup, CanonicalRecord[]>(SOURCE_GROUPS.map((g) => [g, []]))
  const counted = new Set<string>()
  for (const r of input.records) {
    const group = groupOfConnection.get(r.connectionId)
    if (!group || r.deleted || !isInPeriod(r.occurredAt, period)) continue
    records.get(group)!.push(r)
    counted.add(r.connectionId)
  }

  const lastSync = (c: Connection) => c.health.lastIncrementalSyncAt ?? c.health.lastWebhookAt
  const matureAt = (group: SourceGroup) =>
    new Date(end + RECONCILIATION_GRACE_DAYS[group] * DAY_MS).toISOString()

  const value = (
    measure: ReconciliationMeasure,
    group: SourceGroup,
  ): { value: number | null; reason: ReconciliationRowReason | null; mismatch: boolean } => {
    const list = members.get(group)!
    const rows = records.get(group)!
    const money = (m: { amountMinor: number; currency: string } | undefined) =>
      m && m.currency === input.baseCurrency ? m.amountMinor : null
    if (list.length === 0) return { value: null, reason: 'SOURCE_NOT_CONNECTED', mismatch: false }
    if (list.every((c) => !counted.has(c.id) && !lastSync(c)))
      return { value: null, reason: 'AWAITING_FIRST_SYNC', mismatch: false }
    const outcomes = () =>
      list.some(
        (c) => c.capabilities.opportunities || c.capabilities.orders || c.capabilities.bookings,
      )
        ? rows.filter((r) => OUTCOME_TYPES.includes(r.canonicalType))
        : null
    const sum = (items: Array<{ amountMinor: number; currency: string } | undefined>) => {
      let total = 0
      let mismatch = false
      for (const item of items) {
        if (!item) continue
        const minor = money(item)
        if (minor === null) mismatch = true
        else total += minor
      }
      return { value: total, reason: null, mismatch }
    }
    const notReported = { value: null, reason: 'MEASURE_NOT_REPORTED' as const, mismatch: false }
    switch (measure) {
      case 'leads': {
        if (group === 'advertising') {
          // Platform-reported conversions; only when the cabinet's report carries them.
          const reported = rows.filter(
            (r) =>
              r.canonicalType === 'marketing_performance' && r.attributes.conversions !== undefined,
          )
          if (reported.length === 0) return notReported
          return {
            value: reported.reduce((n, r) => n + (r.attributes.conversions ?? 0), 0),
            reason: null,
            mismatch: false,
          }
        }
        if (!list.some((c) => c.capabilities.leads)) return notReported
        return {
          value: rows.filter((r) => r.canonicalType === 'lead').length,
          reason: null,
          mismatch: false,
        }
      }
      case 'deals':
      case 'completed': {
        const items = outcomes()
        if (!items) return notReported
        return {
          value: (measure === 'deals' ? items : items.filter((r) => r.state === 'completed'))
            .length,
          reason: null,
          mismatch: false,
        }
      }
      case 'expected_revenue': {
        const items = outcomes()
        if (!items || !list.some((c) => c.capabilities.expectedValue)) return notReported
        return sum(items.map((r) => r.attributes.expectedValue))
      }
      case 'verified_revenue': {
        if (!list.some((c) => c.capabilities.payments)) return notReported
        return sum(
          rows
            .filter(
              (r) =>
                r.canonicalType === 'payment' &&
                r.attributes.confirmed === true &&
                r.attributes.direction !== 'refund',
            )
            .map((r) => r.attributes.amount),
        )
      }
    }
  }

  const rows: ReconciliationRow[] = []
  const rowFor = new Map<string, ReconciliationRow>()
  for (const measure of RECONCILIATION_MEASURES) {
    const spec = MEASURES[measure]
    for (const group of spec.pair) {
      const list = members.get(group)!
      const result = value(measure, group)
      const syncs = list.map(lastSync).filter((t): t is string => Boolean(t))
      const oldest = syncs.length === list.length && syncs.length ? syncs.sort()[0]! : null
      const degraded = result.mismatch || list.some((c) => isConnectionDegrading(c.health.status))
      const row: ReconciliationRow = {
        measure,
        group,
        unit: spec.unit,
        value: result.value,
        availability: result.value === null ? 'unavailable' : degraded ? 'degraded' : 'available',
        reason: result.reason,
        authority: spec.authority === group,
        sources: list.map((c) => {
          const at = lastSync(c) ?? null
          return {
            connectionId: c.id,
            displayName: c.displayName,
            latestSyncAt: at,
            freshnessSeconds: at
              ? Math.max(0, Math.round((now.getTime() - Date.parse(at)) / 1000))
              : null,
            degraded: isConnectionDegrading(c.health.status),
          }
        }),
        latestSyncAt: oldest,
        freshnessSeconds: oldest
          ? Math.max(0, Math.round((now.getTime() - Date.parse(oldest)) / 1000))
          : null,
        matureAt: matureAt(group),
      }
      rows.push(row)
      rowFor.set(`${measure}:${group}`, row)
    }
  }

  const comparisons = RECONCILIATION_MEASURES.map((measure): ReconciliationComparison => {
    const spec = MEASURES[measure]
    const [fromGroup, toGroup] = spec.pair
    const from = rowFor.get(`${measure}:${fromGroup}`)!
    const to = rowFor.get(`${measure}:${toGroup}`)!
    const authority = spec.authority === fromGroup ? from : to
    const ripe = [from, to].map((r) => r.matureAt).sort()[1]!
    const known = from.value !== null && to.value !== null
    const difference = known ? to.value! - from.value! : null
    const denominator = authority.value
    const percent =
      known && denominator !== null && denominator >= RECONCILIATION_MIN_DENOMINATOR[spec.unit]
        ? (Math.abs(difference!) * 100) / denominator
        : null
    // Data synced before the grace window ended may miss late corrections.
    const stale = [from, to].some(
      (r) =>
        r.sources.some((s) => s.degraded) ||
        r.latestSyncAt === null ||
        Date.parse(r.latestSyncAt) < Math.min(now.getTime(), Date.parse(r.matureAt)),
    )
    const status: ReconciliationStatus = !known
      ? 'unavailable'
      : now.getTime() < Date.parse(ripe)
        ? 'immature'
        : stale
          ? 'stale'
          : percent === null
            ? 'small_denominator'
            : percent >= input.thresholdPercent
              ? 'mismatch'
              : 'ok'
    return {
      measure,
      unit: spec.unit,
      from: fromGroup,
      to: toGroup,
      fromValue: from.value,
      toValue: to.value,
      difference,
      percent: percent === null ? null : Math.round(percent * 10) / 10,
      thresholdPercent: input.thresholdPercent,
      status,
      matureAt: ripe,
    }
  })

  return {
    version: SOURCE_RECONCILIATION_VERSION,
    period,
    reportingPeriod: input.reportingPeriod,
    timezone: input.timezone,
    currency: input.baseCurrency,
    thresholdPercent: input.thresholdPercent,
    mature: comparisons.every((c) => now.getTime() >= Date.parse(c.matureAt)),
    rows,
    comparisons,
  }
}

/**
 * The reconciliation an alert may be raised on: the most recent complete business period whose
 * every comparison has matured. Searches at most three periods back.
 */
export function latestMatureReconciliation(
  input: Omit<Parameters<typeof reconcileSources>[0], 'period'>,
): SourceReconciliation | null {
  for (let offset = 1; offset <= 3; offset += 1) {
    const period = businessPeriod(input.reportingPeriod, input.timezone, input.now, offset)
    const result = reconcileSources({ ...input, period })
    if (result.mature) return result
  }
  return null
}
