import {
  CANONICAL_TYPES,
  OUTCOME_STATES,
  type CanonicalType,
  type EntityFieldMap,
  type MappingProfile,
  type MoneyUnit,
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
  'messageDirection',
  'messageClosed',
  'crossReferences',
  'eventType',
  'eventCount',
  'campaignId',
  'campaignName',
  'adAccountId',
  'landingPage',
  'audienceType',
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
  'conversionValue',
  'utm',
])

const pathOrFixed = (v: unknown): { path: string } | { fixed: string } | undefined => {
  if (!isRecord(v)) return undefined
  const fixed = text(v['fixed'], 128)
  if (fixed && v['path'] === undefined) return { fixed }
  const path = text(v['path'])
  return path && v['fixed'] === undefined ? { path } : undefined
}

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
  const moneyRule = (
    rawRule: unknown,
    field: 'amount' | 'conversionValue',
  ): { path: string; unit: MoneyUnit } | undefined => {
    const path = pathOf(rawRule, field)
    const unit = isRecord(rawRule) ? rawRule['unit'] : undefined
    if (unit !== 'major' && unit !== 'minor' && unit !== 'micro')
      errors[`${prefix}.${field}.unit`] = 'INVALID'
    else if (path) return { path, unit }
    return undefined
  }
  if (raw['amount'] !== undefined) {
    const parsed = moneyRule(raw['amount'], 'amount')
    if (parsed) map.amount = parsed
  }
  if (raw['conversionValue'] !== undefined) {
    const parsed = moneyRule(raw['conversionValue'], 'conversionValue')
    if (parsed) map.conversionValue = parsed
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
  for (const field of [
    'status',
    'label',
    'eventType',
    'eventCount',
    'campaignName',
    'landingPage',
    'audienceType',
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
  ] as const)
    if (raw[field] !== undefined) {
      const path = pathOf(raw[field], field)
      if (path) map[field] = { path }
    }
  if (map.status && isRecord(raw['status']) && raw['status']['classPath'] !== undefined) {
    const classPath = text(raw['status']['classPath'])
    if (!classPath) errors[`${prefix}.status.classPath`] = 'INVALID'
    else map.status = { ...map.status, classPath }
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
        const rawWhen = isRecord(rule) ? rule['when'] : undefined
        const whenPath = isRecord(rawWhen) ? text(rawWhen['path']) : undefined
        const whenValues = isRecord(rawWhen) ? values(rawWhen['values']) : undefined
        if (rawWhen !== undefined && (!whenPath || !whenValues))
          errors[`${prefix}.relations.${role}.when`] = 'INVALID'
        if (!path || !target) errors[`${prefix}.relations.${role}`] = 'INVALID'
        else
          relations[role] = {
            path,
            target,
            ...(whenPath && whenValues ? { when: { path: whenPath, values: whenValues } } : {}),
            ...(isRecord(rule) && rule['idFromHref'] === true ? { idFromHref: true as const } : {}),
          }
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
  if (raw['messageDirection'] !== undefined) {
    const d = raw['messageDirection']
    const path = pathOf(d, 'messageDirection')
    const incoming = isRecord(d) ? values(d['incoming']) : undefined
    const outgoing = isRecord(d) ? values(d['outgoing']) : undefined
    if (!incoming || !outgoing) errors[`${prefix}.messageDirection.values`] = 'REQUIRED'
    else if (path) map.messageDirection = { path, incoming, outgoing }
  }
  if (raw['messageClosed'] !== undefined) {
    const c = raw['messageClosed']
    const path = pathOf(c, 'messageClosed')
    const list = isRecord(c) ? values(c['values']) : undefined
    if (!list) errors[`${prefix}.messageClosed.values`] = 'REQUIRED'
    else if (path) map.messageClosed = { path, values: list }
  }
  if (raw['campaignId'] !== undefined) {
    const value = pathOrFixed(raw['campaignId'])
    if (!value) errors[`${prefix}.campaignId`] = 'INVALID'
    else map.campaignId = value
  }
  if (raw['adAccountId'] !== undefined) {
    const value = pathOrFixed(raw['adAccountId'])
    if (!value) errors[`${prefix}.adAccountId`] = 'INVALID'
    else map.adAccountId = value
  }
  if (raw['utm'] !== undefined) {
    const utm = raw['utm']
    if (!isRecord(utm)) errors[`${prefix}.utm`] = 'INVALID'
    else {
      const parsed: NonNullable<EntityFieldMap['utm']> = {}
      for (const [key, rule] of Object.entries(utm)) {
        const value = pathOrFixed(rule)
        if (
          key !== 'source' &&
          key !== 'medium' &&
          key !== 'campaign' &&
          key !== 'content' &&
          key !== 'term'
        )
          errors[`${prefix}.utm.${key}`] = 'UNKNOWN_FIELD'
        else if (!value) errors[`${prefix}.utm.${key}`] = 'INVALID'
        else parsed[key] = value
      }
      map.utm = parsed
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
  // A null-prototype result avoids built-in setters such as __proto__.
  const result = Object.create(null) as Record<string, EntityFieldMap>
  if (!isRecord(raw) || Object.keys(raw).length > 10)
    return { ok: false, errors: { fieldMaps: 'INVALID' } }
  const resourceKey = /^[a-z][a-z0-9_]{0,39}$/
  const forbidden = new Set(['__proto__', 'constructor', 'prototype'])
  for (const [key, value] of Object.entries(raw)) {
    if (!resourceKey.test(key) || forbidden.has(key)) {
      errors[`fieldMaps.${key}`] = 'INVALID_KEY'
      continue
    }
    result[key] = parseEntityMap(value, `fieldMaps.${key}`, errors)
  }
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
    // Provider-native status values may legally be "constructor" or "__proto__".
    // Preserve them as data without invoking Object.prototype setters.
    const entries = Object.create(null) as Record<string, OutcomeState>
    for (const [native, state] of Object.entries(map).slice(0, 200)) {
      if (native.length > 256 || !OUTCOME_STATES.includes(state as OutcomeState))
        errors[`statusMaps.${type}.${native}`] = 'INVALID'
      else entries[native] = state as OutcomeState
    }
    result[type as CanonicalType] = entries
  }
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, value: result }
}
