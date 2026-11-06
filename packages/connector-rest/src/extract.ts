import { ConnectorError, sha256 } from '@aera/connector-sdk'
import { normalizePhone, type EntityFieldMap, type MappingProfile } from '@aera/domain'
import type { RestResource } from './config'
import { normalizeCurrency, toMinorUnits } from './money'
import { readPath, scalarString } from './paths'

export type Extracted = {
  id: string | undefined
  createdAt: string | undefined
  updatedAt: string | undefined
  /** Minimized payload: only mapped values, under canonical field names. */
  payload: Record<string, unknown>
}

const NAIVE = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?)$/
const DAY_FIRST = /^(\d{2})[./-](\d{2})[./-](\d{4})(?:[ T](\d{2}:\d{2}(?::\d{2})?))?$/
const RFC_2822 =
  /^[A-Z][a-z]{2}, \d{1,2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}(?::\d{2})? (?:[+-]\d{4}|GMT|UTC)$/

/**
 * Parses a provider timestamp to ISO-8601 UTC. Wall-clock values without an offset are read at
 * the configured offset (default UTC) — never at the server's local time zone.
 */
export function parseTimestamp(
  value: unknown,
  options: { timezone?: string; format?: 'iso' | 'dmy' | 'compact' } = {},
): string | undefined | null {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value < 1e11 ? value * 1000 : value
    const date = new Date(ms)
    return Number.isNaN(date.getTime()) ? null : date.toISOString()
  }
  if (typeof value !== 'string' || value.length > 64) return null
  const trimmed = value.trim()
  const offset = options.timezone ?? 'Z'
  const at = (text: string) => {
    const date = new Date(text)
    return Number.isNaN(date.getTime()) ? null : date.toISOString()
  }
  if (options.format === 'dmy') {
    const m = DAY_FIRST.exec(trimmed)
    if (!m) return null
    const time = m[4] ? (m[4].length === 5 ? `${m[4]}:00` : m[4]) : '00:00:00'
    return at(`${m[3]}-${m[2]}-${m[1]}T${time}${offset}`)
  }
  if (options.format === 'compact') {
    const m = /^(\d{4})(\d{2})(\d{2})$/.exec(trimmed)
    return m ? at(`${m[1]}-${m[2]}-${m[3]}T00:00:00${offset}`) : null
  }
  if (RFC_2822.test(trimmed)) return at(trimmed)
  if (!/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return null
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return at(`${trimmed}T00:00:00Z`)
  const naive = NAIVE.exec(trimmed)
  if (naive) return at(`${naive[1]}T${naive[2]}${offset}`)
  return at(trimmed.replace(/ ?([+-]\d{2})(\d{2})$/, '$1:$2').replace(' ', 'T'))
}

const PIPELINE_PREFIXED = /^C[1-9]\d{0,9}:([A-Za-z0-9_]{1,64})$/

/** `C12:WON` → `WON`; kept for configuration/tests. Canonical ingest preserves the raw status. */
export function withoutPipelinePrefix(status: string): string {
  return PIPELINE_PREFIXED.exec(status)?.[1] ?? status
}

function matches(value: unknown, values: readonly string[]): boolean {
  const s = scalarString(value)
  return s !== undefined && values.some((v) => v.toLowerCase() === s.toLowerCase())
}

/**
 * Reads the mapped fields of one provider record into a minimized payload. Values that cannot
 * be parsed are listed in `invalid` so normalization fails visibly instead of guessing.
 */
export function extractRecord(
  record: unknown,
  resource: RestResource,
  fieldMap: EntityFieldMap | undefined,
  timezone?: string,
): Extracted {
  const payload: Record<string, unknown> = {}
  const invalid: string[] = []
  const head = scalarString(readPath(record, resource.idPath))
  const parts = [
    head,
    ...(resource.idSuffixPaths ?? []).map((p) => scalarString(readPath(record, p))),
  ]
  const id = parts.every((p) => p !== undefined) ? parts.join(':') : undefined

  const tsOptions = {
    ...(timezone ? { timezone } : {}),
    ...(resource.timestampFormat ? { format: resource.timestampFormat } : {}),
  }
  const created = resource.createdAtPath
    ? parseTimestamp(readPath(record, resource.createdAtPath), tsOptions)
    : undefined
  const updated = resource.updatedAtPath
    ? parseTimestamp(readPath(record, resource.updatedAtPath), tsOptions)
    : undefined
  if (created === null) invalid.push('created_at')
  if (updated === null) invalid.push('updated_at')
  if (created) payload['created_at'] = created
  if (updated) payload['updated_at'] = updated

  const map = fieldMap ?? {}
  let currency: string | undefined
  if (map.currency) {
    const raw = 'fixed' in map.currency ? map.currency.fixed : readPath(record, map.currency.path)
    currency = normalizeCurrency(raw)
    if (currency) payload['currency'] = currency
    else if (raw !== undefined && raw !== null) invalid.push('currency')
  }
  const readMoney = (
    rule: { path: string; unit: 'major' | 'minor' | 'micro' } | undefined,
    target: string,
  ) => {
    if (!rule) return
    const raw = readPath(record, rule.path)
    if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) return
    const minor = currency ? toMinorUnits(raw, rule.unit, currency) : undefined
    if (!currency) invalid.push('currency_missing')
    else if (minor === undefined) invalid.push(target)
    else payload[target] = minor
  }
  readMoney(map.amount, 'amount_minor')
  readMoney(map.conversionValue, 'conversion_value_minor')

  if (map.status) {
    const status = scalarString(readPath(record, map.status.path))
    // Preserve the provider-native status, including Bitrix24 `C<pipeline>:<STATUS>`. The domain
    // mapping layer understands that prefix for semantic state while funnel analytics needs the
    // original value to retain stable pipeline identity.
    if (status !== undefined) payload['status'] = status
    const statusClass = map.status.classPath
      ? scalarString(readPath(record, map.status.classPath))
      : undefined
    if (status !== undefined && statusClass !== undefined)
      payload['status_class'] = statusClass.slice(0, 64)
  }
  if (map.label) {
    const label = scalarString(readPath(record, map.label.path))
    if (label !== undefined) payload['label'] = label.slice(0, 120)
  }
  if (map.eventType) {
    const eventType = scalarString(readPath(record, map.eventType.path))
    if (eventType !== undefined) payload['event_type'] = eventType.slice(0, 120)
  }
  for (const role of ['customer', 'lead', 'outcome'] as const) {
    const rule = map.relations?.[role]
    if (!rule) continue
    if (rule.when && !matches(readPath(record, rule.when.path), rule.when.values)) continue
    const raw = scalarString(readPath(record, rule.path))
    const target = raw !== undefined && rule.idFromHref ? hrefId(raw) : raw
    if (target !== undefined) {
      payload[`${role}_id`] = target
      payload[`${role}_type`] = rule.target
    }
  }
  if (map.confirmed) {
    payload['confirmed'] =
      'always' in map.confirmed
        ? true
        : matches(readPath(record, map.confirmed.path), map.confirmed.values)
  }
  if (map.refund) {
    payload['direction'] = matches(readPath(record, map.refund.path), map.refund.values)
      ? 'refund'
      : 'incoming'
  }
  if (map.messageDirection) {
    const raw = readPath(record, map.messageDirection.path)
    if (matches(raw, map.messageDirection.incoming)) payload['message_direction'] = 'incoming'
    else if (matches(raw, map.messageDirection.outgoing)) payload['message_direction'] = 'outgoing'
    else invalid.push('message_direction')
  }
  if (map.messageClosed)
    payload['message_closed'] = matches(
      readPath(record, map.messageClosed.path),
      map.messageClosed.values,
    )
  const read = (rule: { path: string } | { fixed: string }) =>
    'fixed' in rule ? rule.fixed : scalarString(readPath(record, rule.path))
  if (map.campaignId) {
    const campaign = read(map.campaignId)
    if (campaign !== undefined) payload['campaign_id'] = campaign.slice(0, 128)
  }
  if (map.adAccountId) {
    const account = read(map.adAccountId)
    if (account !== undefined) payload['ad_account_id'] = account.slice(0, 128)
  }
  if (map.campaignName) {
    const name = scalarString(readPath(record, map.campaignName.path))
    if (name !== undefined) payload['campaign_name'] = name.slice(0, 120)
  }
  if (map.landingPage) {
    const landing = scalarString(readPath(record, map.landingPage.path))
    if (landing !== undefined) payload['landing_page'] = landing.slice(0, 2_048)
  }
  if (map.audienceType) {
    const audience = scalarString(readPath(record, map.audienceType.path))
    if (audience === 'new' || audience === 'returning') payload['audience_type'] = audience
    else if (audience !== undefined) invalid.push('audience_type')
  }
  for (const counter of [
    'eventCount',
    'impressions',
    'clicks',
    'sessions',
    'activeUsers',
    'engagedSessions',
    'views',
    'addToCarts',
    'checkouts',
    'transactions',
    'conversions',
  ] as const) {
    const rule = map[counter]
    if (!rule) continue
    const raw = readPath(record, rule.path)
    if (raw === undefined || raw === null || raw === '') continue
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : NaN
    const key = counter.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)
    if (Number.isSafeInteger(n) && n >= 0) payload[key] = n
    else invalid.push(key)
  }
  for (const [key, rule] of Object.entries(map.utm ?? {}) as Array<
    [string, { path: string } | { fixed: string }]
  >) {
    const value = read(rule)
    if (value !== undefined) payload[`utm_${key}`] = value.slice(0, 128)
  }
  for (const xref of map.crossReferences ?? []) {
    const value = scalarString(readPath(record, xref.path))
    if (value === undefined) continue
    // `phone_hash` is deliberately one-way before RawConnectorEvent is built: raw ingestion
    // envelopes must never become a second store of customer phone numbers.
    if (xref.field === 'phone_hash') {
      const phone = normalizePhone(value)
      if (phone) payload['xref.phone_hash'] = sha256(phone)
      continue
    }
    payload[`xref.${xref.field}`] = value
  }
  if (invalid.length > 0) payload['invalid'] = invalid
  return {
    id,
    createdAt: created ?? undefined,
    updatedAt: updated ?? undefined,
    payload,
  }
}

export function fieldMapFor(
  mapping: MappingProfile | undefined,
  resourceKey: string,
): EntityFieldMap | undefined {
  return mapping?.fieldMaps?.[resourceKey]
}

const MAX_TSV_COLUMNS = 64

/**
 * Tab-separated report text -> records keyed by the header row's column names. Bounded in rows
 * and columns; a row whose cell count differs from the header is a schema change, not data.
 */
export function parseTsv(text: string, maxRows: number): Array<Record<string, string>> {
  const lines = text.split(/\r?\n/).filter((line) => line.length > 0)
  const header = lines.shift()?.split('\t') ?? []
  if (
    header.length === 0 ||
    header.length > MAX_TSV_COLUMNS ||
    new Set(header).size !== header.length
  )
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'The report has no usable header row')
  if (lines.length > maxRows)
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'The report has more rows than allowed')
  return lines.map((line) => {
    const cells = line.split('\t')
    if (cells.length !== header.length)
      throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'A report row does not match the header')
    return Object.fromEntries(header.map((name, i) => [name, cells[i]!]))
  })
}

/** The last path segment of a link: `…/entity/customerorder/7c1d…?x=1` gives `7c1d…`. */
export function hrefId(href: string): string | undefined {
  const path = href.split(/[?#]/, 1)[0]!
  const segments = path.split('/').filter(Boolean)
  // A bare origin («https://host») has no id.
  if (segments.length < 3 && /^https?:$/i.test(segments[0] ?? '')) return undefined
  const last = segments.at(-1)
  if (!last) return undefined
  try {
    return decodeURIComponent(last)
  } catch {
    return last
  }
}
