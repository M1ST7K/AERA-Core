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

export function parseTimestamp(value: unknown): string | undefined | null {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Unix seconds or milliseconds.
    const ms = value < 1e11 ? value * 1000 : value
    const date = new Date(ms)
    return Number.isNaN(date.getTime()) ? null : date.toISOString()
  }
  if (typeof value !== 'string' || value.length > 64) return null
  const trimmed = value.trim()
  if (!/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return null
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? `${trimmed}T00:00:00Z` : trimmed)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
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
): Extracted {
  const payload: Record<string, unknown> = {}
  const invalid: string[] = []
  const id = scalarString(readPath(record, resource.idPath))

  const created = resource.createdAtPath
    ? parseTimestamp(readPath(record, resource.createdAtPath))
    : undefined
  const updated = resource.updatedAtPath
    ? parseTimestamp(readPath(record, resource.updatedAtPath))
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
    if (raw !== undefined && raw !== null) {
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
  if (map.operational) {
    const valueOf = (rule: { fixed: string } | { path: string }) =>
      'fixed' in rule ? rule.fixed : readPath(record, rule.path)
    const textField = (
      key: string,
      rule: { fixed: string } | { path: string } | undefined,
      max = 160,
    ) => {
      if (!rule) return
      const value = scalarString(valueOf(rule))
      if (value !== undefined) payload[key] = value.slice(0, max)
    }
    const numberField = (key: string, rule: { path: string } | undefined) => {
      if (!rule) return
      const value = readPath(record, rule.path)
      if (value === undefined || value === null || value === '') return
      const parsed = typeof value === 'number' ? value : Number(value)
      if (Number.isFinite(parsed)) payload[key] = parsed
      else invalid.push(key)
    }
    textField('kind', map.operational.kind)
    textField('signal_key', map.operational.signalKey)
    textField('unit', map.operational.unit)
    numberField('value', map.operational.value)
    numberField('baseline_value', map.operational.baselineValue)
    numberField('change_ratio', map.operational.changeRatio)
    textField('service', map.operational.service)
    textField('environment', map.operational.environment)
    textField('deployment_version', map.operational.deploymentVersion)
    textField('severity', map.operational.severity, 16)
    if (map.operational.endedAt) {
      const endedAt = parseTimestamp(readPath(record, map.operational.endedAt.path))
      if (endedAt === null) invalid.push('ended_at')
      else if (endedAt) payload['ended_at'] = endedAt
    }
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
