import type { EntityFieldMap, MappingProfile } from '@aera/domain'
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
  options: { timezone?: string; format?: 'iso' | 'dmy' } = {},
): string | undefined | null {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Unix seconds or milliseconds.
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
  if (RFC_2822.test(trimmed)) return at(trimmed)
  if (!/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return null
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return at(`${trimmed}T00:00:00Z`)
  const naive = NAIVE.exec(trimmed)
  if (naive) return at(`${naive[1]}T${naive[2]}${offset}`)
  // "+0300" style offsets are normalized to "+03:00" before parsing.
  return at(trimmed.replace(/ ?([+-]\d{2})(\d{2})$/, '$1:$2').replace(' ', 'T'))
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
  const id = scalarString(readPath(record, resource.idPath))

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
  if (map.amount) {
    const raw = readPath(record, map.amount.path)
    // An empty value is unknown, never zero.
    if (raw !== undefined && raw !== null && !(typeof raw === 'string' && raw.trim() === '')) {
      const minor = currency ? toMinorUnits(raw, map.amount.unit, currency) : undefined
      if (!currency) invalid.push('currency_missing')
      else if (minor === undefined) invalid.push('amount')
      else payload['amount_minor'] = minor
    }
  }
  if (map.status) {
    const status = scalarString(readPath(record, map.status.path))
    if (status !== undefined) payload['status'] = status
  }
  if (map.label) {
    const label = scalarString(readPath(record, map.label.path))
    if (label !== undefined) payload['label'] = label.slice(0, 120)
  }
  for (const role of ['customer', 'lead', 'outcome'] as const) {
    const rule = map.relations?.[role]
    if (!rule) continue
    const target = scalarString(readPath(record, rule.path))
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
  for (const xref of map.crossReferences ?? []) {
    const value = scalarString(readPath(record, xref.path))
    if (value !== undefined) payload[`xref.${xref.field}`] = value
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
