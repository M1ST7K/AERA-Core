import {
  CANONICAL_TYPES,
  OUTCOME_STATES,
  type CanonicalType,
  type EntityFieldMap,
  type MappingProfile,
  type OutcomeState,
} from '@aera/domain'
import type { ConfigErrors, ParseResult } from './config'

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const text = (v: unknown, max = 256): string | undefined =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= max ? v.trim() : undefined

const values = (v: unknown): string[] | undefined =>
  Array.isArray(v) && v.length > 0 && v.length <= 20 && v.every((x) => text(x, 64))
    ? (v as string[]).map((x) => x.trim())
    : undefined

const FIELD_KEYS = new Set([
  'amount',
  'currency',
  'status',
  'label',
  'relations',
  'confirmed',
  'refund',
  'operational',
  'crossReferences',
])

function parseEntityMap(raw: unknown, prefix: string, errors: ConfigErrors): EntityFieldMap {
  const map: EntityFieldMap = {}
  if (!isRecord(raw)) {
    errors[prefix] = 'INVALID'
    return map
  }
  for (const key of Object.keys(raw))
    if (!FIELD_KEYS.has(key)) errors[`${prefix}.${key}`] = 'UNKNOWN_FIELD'
  const pathOf = (v: unknown, field: string) => {
    const path = isRecord(v) ? text(v['path']) : undefined
    if (!path) errors[`${prefix}.${field}`] = 'INVALID'
    return path
  }
  if (raw['amount'] !== undefined) {
    const a = raw['amount']
    const path = pathOf(a, 'amount')
    const unit = isRecord(a) ? a['unit'] : undefined
    if (unit !== 'major' && unit !== 'minor') errors[`${prefix}.amount.unit`] = 'INVALID'
    else if (path) map.amount = { path, unit }
  }
  if (raw['currency'] !== undefined) {
    const c = raw['currency']
    const fixed = isRecord(c) ? text(c['fixed'], 3) : undefined
    if (fixed) map.currency = { fixed: fixed.toUpperCase() }
    else {
      const path = pathOf(c, 'currency')
      if (path) map.currency = { path }
    }
  }
  for (const field of ['status', 'label'] as const)
    if (raw[field] !== undefined) {
      const path = pathOf(raw[field], field)
      if (path) map[field] = { path }
    }
  if (raw['relations'] !== undefined) {
    if (!isRecord(raw['relations'])) errors[`${prefix}.relations`] = 'INVALID'
    else {
      const relations: NonNullable<EntityFieldMap['relations']> = {}
      for (const [role, rule] of Object.entries(raw['relations'])) {
        if (role !== 'customer' && role !== 'lead' && role !== 'outcome') {
          errors[`${prefix}.relations.${role}`] = 'UNKNOWN_FIELD'
          continue
        }
        const path = isRecord(rule) ? text(rule['path']) : undefined
        const target = isRecord(rule) ? text(rule['target'], 40) : undefined
        if (!path || !target) errors[`${prefix}.relations.${role}`] = 'INVALID'
        else relations[role] = { path, target }
      }
      map.relations = relations
    }
  }
  if (raw['confirmed'] !== undefined) {
    const c = raw['confirmed']
    if (isRecord(c) && c['always'] === true) map.confirmed = { always: true }
    else {
      const path = pathOf(c, 'confirmed')
      const list = isRecord(c) ? values(c['values']) : undefined
      if (!list) errors[`${prefix}.confirmed.values`] = 'REQUIRED'
      else if (path) map.confirmed = { path, values: list }
    }
  }
  if (raw['refund'] !== undefined) {
    const r = raw['refund']
    const path = pathOf(r, 'refund')
    const list = isRecord(r) ? values(r['values']) : undefined
    if (!list) errors[`${prefix}.refund.values`] = 'REQUIRED'
    else if (path) map.refund = { path, values: list }
  }
  if (raw['operational'] !== undefined) {
    const operational = raw['operational']
    if (!isRecord(operational)) errors[`${prefix}.operational`] = 'INVALID'
    else {
      const allowed = new Set([
        'kind',
        'signalKey',
        'unit',
        'value',
        'baselineValue',
        'changeRatio',
        'service',
        'environment',
        'deploymentVersion',
        'severity',
        'endedAt',
      ])
      for (const key of Object.keys(operational))
        if (!allowed.has(key)) errors[`${prefix}.operational.${key}`] = 'UNKNOWN_FIELD'
      const fixedOrPath = <T extends string>(
        field: 'kind' | 'signalKey' | 'unit',
        fixedValues?: readonly T[],
      ): { fixed: T } | { path: string } | undefined => {
        const rule = operational[field]
        if (!isRecord(rule)) {
          errors[`${prefix}.operational.${field}`] = 'INVALID'
          return undefined
        }
        const fixed = text(rule['fixed'])
        const path = text(rule['path'])
        if (fixed && !path && (!fixedValues || fixedValues.includes(fixed as T)))
          return { fixed: fixed as T }
        if (path && !fixed) return { path }
        errors[`${prefix}.operational.${field}`] = 'INVALID'
        return undefined
      }
      const optionalPath = (
        field:
          | 'value'
          | 'baselineValue'
          | 'changeRatio'
          | 'service'
          | 'environment'
          | 'deploymentVersion'
          | 'severity'
          | 'endedAt',
      ): { path: string } | undefined => {
        if (operational[field] === undefined) return undefined
        const path = pathOf(operational[field], `operational.${field}`)
        return path ? { path } : undefined
      }
      const kind = fixedOrPath('kind', ['metric', 'deployment', 'incident'] as const)
      const signalKey = fixedOrPath('signalKey')
      const unit = fixedOrPath('unit', [
        'ratio',
        'milliseconds',
        'count',
        'bytes',
        'event',
      ] as const)
      const value = optionalPath('value')
      const baselineValue = optionalPath('baselineValue')
      const changeRatio = optionalPath('changeRatio')
      const service = optionalPath('service')
      const environment = optionalPath('environment')
      const deploymentVersion = optionalPath('deploymentVersion')
      const severity = optionalPath('severity')
      const endedAt = optionalPath('endedAt')
      if (kind && signalKey && unit)
        map.operational = {
          kind,
          signalKey,
          unit,
          ...(value ? { value } : {}),
          ...(baselineValue ? { baselineValue } : {}),
          ...(changeRatio ? { changeRatio } : {}),
          ...(service ? { service } : {}),
          ...(environment ? { environment } : {}),
          ...(deploymentVersion ? { deploymentVersion } : {}),
          ...(severity ? { severity } : {}),
          ...(endedAt ? { endedAt } : {}),
        }
    }
  }
  if (raw['crossReferences'] !== undefined) {
    const list = raw['crossReferences']
    if (!Array.isArray(list) || list.length > 5) errors[`${prefix}.crossReferences`] = 'INVALID'
    else
      map.crossReferences = list.flatMap((x, i) => {
        const field = isRecord(x) ? text(x['field'], 40) : undefined
        const path = isRecord(x) ? text(x['path']) : undefined
        if (!field || !path) {
          errors[`${prefix}.crossReferences.${i}`] = 'INVALID'
          return []
        }
        return [{ field, path }]
      })
  }
  return map
}

export function parseFieldMaps(raw: unknown): ParseResult<Record<string, EntityFieldMap>> {
  const errors: ConfigErrors = {}
  const result: Record<string, EntityFieldMap> = {}
  if (!isRecord(raw) || Object.keys(raw).length > 10)
    return { ok: false, errors: { fieldMaps: 'INVALID' } }
  for (const [key, value] of Object.entries(raw))
    result[key] = parseEntityMap(value, `fieldMaps.${key}`, errors)
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, value: result }
}

export function parseStatusMaps(raw: unknown): ParseResult<MappingProfile['statusMaps']> {
  const errors: ConfigErrors = {}
  const result: MappingProfile['statusMaps'] = {}
  if (raw === undefined || raw === null) return { ok: true, value: result }
  if (!isRecord(raw)) return { ok: false, errors: { statusMaps: 'INVALID' } }
  for (const [type, map] of Object.entries(raw)) {
    if (!CANONICAL_TYPES.includes(type as CanonicalType) || !isRecord(map)) {
      errors[`statusMaps.${type}`] = 'UNSUPPORTED_ENTITY_TYPE'
      continue
    }
    const entries: Record<string, OutcomeState> = {}
    for (const [native, state] of Object.entries(map).slice(0, 200)) {
      if (native.length > 256 || !OUTCOME_STATES.includes(state as OutcomeState))
        errors[`statusMaps.${type}.${native}`] = 'INVALID'
      else entries[native] = state as OutcomeState
    }
    result[type as CanonicalType] = entries
  }
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, value: result }
}
