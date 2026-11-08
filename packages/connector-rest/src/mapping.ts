import {
  isOutcomeBearing,
  MAPPABLE_STATES,
  mappedState,
  type CanonicalType,
  type EntityFieldMap,
  type MappingProfile,
  type OutcomeState,
  type RequiredFieldRule,
} from '@aera/domain'
import type { RestConfig, RestResource } from './config'
import { extractRecord } from './extract'
import { isValidPath } from './paths'
import { normalizeCurrency } from './money'

export type MappingIssue = {
  resource: string
  field: string
  code: string
  severity: 'error' | 'warning'
}

export type PreviewRow = {
  resource: string
  canonicalType: CanonicalType
  externalId: string | null
  amountMinor: number | null
  currency: string | null
  nativeStatus: string | null
  state: OutcomeState | null
  occurredAt: string | null
  confirmed: boolean | null
  problems: string[]
}

export type MappingValidation = {
  valid: boolean
  issues: MappingIssue[]
  preview: PreviewRow[]
  /** Distinct native statuses seen in the sample, per canonical type. */
  statuses: Partial<Record<CanonicalType, string[]>>
}

type StatusMaps = MappingProfile['statusMaps']

const XREF_FIELD = /^[a-z][a-z0-9_]{0,39}$/
const MONEY_TYPES: readonly CanonicalType[] = [
  'opportunity',
  'booking',
  'order',
  'payment',
  'marketing_performance',
]
const MARKETING_FIELDS = [
  'campaignId',
  'campaignName',
  'adAccountId',
  'landingPage',
  'impressions',
  'clicks',
  'sessions',
  'activeUsers',
  'engagedSessions',
  'views',
  'addToCarts',
  'checkouts',
  'conversions',
  'conversionValue',
  'utm',
] as const
const COUNTER_FIELDS = [
  'impressions',
  'clicks',
  'sessions',
  'activeUsers',
  'engagedSessions',
  'views',
  'addToCarts',
  'checkouts',
  'conversions',
] as const
const STATUS_TYPES: readonly CanonicalType[] = ['lead', 'opportunity', 'booking', 'order']
const RELATION_TARGET: Record<'customer' | 'lead' | 'outcome', (t: CanonicalType) => boolean> = {
  customer: (t) => t === 'customer',
  lead: (t) => t === 'lead',
  outcome: (t) => isOutcomeBearing(t),
}
const RELATIONS_FOR: Partial<Record<CanonicalType, Array<'customer' | 'lead' | 'outcome'>>> = {
  lead: ['customer'],
  opportunity: ['customer', 'lead'],
  booking: ['customer', 'lead'],
  order: ['customer', 'lead'],
  payment: ['customer', 'outcome'],
  communication: ['customer', 'outcome'],
}

/**
 * Validates a mapping against the configuration and a bounded sample fetched server-side.
 * Errors block activation; warnings are shown but allowed.
 */
export function validateMapping(
  config: RestConfig,
  fieldMaps: Record<string, EntityFieldMap>,
  statusMaps: StatusMaps,
  samples: Record<string, readonly unknown[]>,
): MappingValidation {
  const issues: MappingIssue[] = []
  const preview: PreviewRow[] = []
  const statuses: Partial<Record<CanonicalType, Set<string>>> = {}
  /** Seen statuses neither the map nor their status class gives a state. */
  const unmapped: Partial<Record<CanonicalType, Set<string>>> = {}
  const add = (
    resource: string,
    field: string,
    code: string,
    severity: 'error' | 'warning' = 'error',
  ) => issues.push({ resource, field, code, severity })
  const byKey = new Map(config.resources.map((r) => [r.key, r]))

  for (const key of Object.keys(fieldMaps))
    if (!byKey.has(key)) add(key, 'resource', 'UNKNOWN_RESOURCE')

  for (const resource of config.resources) {
    const map = fieldMaps[resource.key] ?? {}
    const type = resource.entityType
    const k = resource.key
    const records = samples[k] ?? []

    const paths: Array<[string, string | undefined]> = [
      ['idPath', resource.idPath],
      ['amount', map.amount?.path],
      ['currency', map.currency && 'path' in map.currency ? map.currency.path : undefined],
      ['status', map.status?.path],
      ['campaignId', map.campaignId && 'path' in map.campaignId ? map.campaignId.path : undefined],
      ['campaignName', map.campaignName?.path],
      [
        'adAccountId',
        map.adAccountId && 'path' in map.adAccountId ? map.adAccountId.path : undefined,
      ],
      ['landingPage', map.landingPage?.path],
      ['impressions', map.impressions?.path],
      ['clicks', map.clicks?.path],
      ['sessions', map.sessions?.path],
      ['activeUsers', map.activeUsers?.path],
      ['engagedSessions', map.engagedSessions?.path],
      ['views', map.views?.path],
      ['addToCarts', map.addToCarts?.path],
      ['checkouts', map.checkouts?.path],
      ['conversions', map.conversions?.path],
      ['conversionValue', map.conversionValue?.path],
      ...Object.entries(map.utm ?? {}).map(
        ([name, rule]) =>
          [`utm.${name}`, 'path' in rule ? rule.path : undefined] as [string, string | undefined],
      ),
    ]
    const presentPaths = paths.filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    )
    for (const [field, path] of presentPaths) if (!isValidPath(path)) add(k, field, 'INVALID_PATH')
    if (map.status?.classPath !== undefined && !isValidPath(map.status.classPath))
      add(k, 'status.classPath', 'INVALID_PATH')
    const seenPaths = new Map<string, string>()
    for (const [field, path] of presentPaths) {
      const critical = ['idPath', 'amount', 'currency', 'status'].includes(field)
      if (!critical) continue
      const other = seenPaths.get(path)
      if (other) add(k, field, 'DUPLICATE_CRITICAL_MAPPING')
      else seenPaths.set(path, field)
    }

    if (map.amount && !MONEY_TYPES.includes(type)) add(k, 'amount', 'FIELD_NOT_ALLOWED_FOR_TYPE')
    if (map.amount && !map.currency) add(k, 'currency', 'CURRENCY_REQUIRED')
    if (map.conversionValue && !map.currency) add(k, 'currency', 'CURRENCY_REQUIRED')
    if (map.currency && 'fixed' in map.currency && !normalizeCurrency(map.currency.fixed))
      add(k, 'currency', 'INVALID_CURRENCY')
    if (map.status && !STATUS_TYPES.includes(type) && type !== 'external_task')
      add(k, 'status', 'FIELD_NOT_ALLOWED_FOR_TYPE')
    if ((map.confirmed || map.refund) && type !== 'payment')
      add(k, map.confirmed ? 'confirmed' : 'refund', 'FIELD_NOT_ALLOWED_FOR_TYPE')
    for (const field of MARKETING_FIELDS)
      if (map[field] && type !== 'marketing_performance')
        add(k, field, 'FIELD_NOT_ALLOWED_FOR_TYPE')
    if (type === 'marketing_performance') {
      // Analytics counters report visits by source/date without an ad campaign.
      // Require a campaign only for campaign-specific spend rows, not site traffic.
      if (map.amount && !map.campaignId) add(k, 'campaignId', 'CAMPAIGN_REQUIRED')
      if (!resource.createdAtPath) add(k, 'createdAtPath', 'DATE_REQUIRED')
    }
    if ((map.messageDirection || map.messageClosed) && type !== 'communication')
      add(
        k,
        map.messageDirection ? 'messageDirection' : 'messageClosed',
        'FIELD_NOT_ALLOWED_FOR_TYPE',
      )
    if (type === 'communication') {
      if (!map.messageDirection) add(k, 'messageDirection', 'DIRECTION_REQUIRED')
      if (!resource.createdAtPath) add(k, 'createdAtPath', 'DATE_REQUIRED')
      if (map.label) add(k, 'label', 'FIELD_NOT_ALLOWED_FOR_TYPE')
    }
    if (type === 'payment') {
      if (!map.amount) add(k, 'amount', 'AMOUNT_REQUIRED')
      if (!map.confirmed) add(k, 'confirmed', 'CONFIRMATION_RULE_REQUIRED')
    }
    for (const [role, rule] of Object.entries(map.relations ?? {}) as Array<
      ['customer' | 'lead' | 'outcome', { path: string; target: string; when?: { path: string } }]
    >) {
      if (!(RELATIONS_FOR[type] ?? []).includes(role)) {
        add(k, `relations.${role}`, 'FIELD_NOT_ALLOWED_FOR_TYPE')
        continue
      }
      const target = byKey.get(rule.target)
      if (!target || !RELATION_TARGET[role](target.entityType))
        add(k, `relations.${role}`, 'UNKNOWN_RELATION_TARGET')
      if (!isValidPath(rule.path)) add(k, `relations.${role}`, 'INVALID_PATH')
      if (rule.when && !isValidPath(rule.when.path))
        add(k, `relations.${role}.when`, 'INVALID_PATH')
    }
    const xrefNames = new Set<string>()
    for (const xref of map.crossReferences ?? []) {
      if (!XREF_FIELD.test(xref.field) || xrefNames.has(xref.field))
        add(k, `crossReferences.${xref.field}`, 'INVALID_REFERENCE_NAME')
      if (!isValidPath(xref.path)) add(k, `crossReferences.${xref.field}`, 'INVALID_PATH')
      xrefNames.add(xref.field)
    }
    if (!resource.createdAtPath && !resource.updatedAtPath)
      add(k, 'createdAtPath', 'NO_TIMESTAMP', 'warning')

    if (records.length === 0) add(k, 'sample', 'EMPTY_SAMPLE', 'warning')
    const ids = new Set<string>()
    const problemCounts = new Map<string, number>()
    for (const record of records) {
      const item = extractRecord(record, resource, map, config.timezone)
      const problems: string[] = []
      if (!item.id) problems.push('MISSING_EXTERNAL_ID')
      else if (ids.has(item.id)) problems.push('DUPLICATE_EXTERNAL_ID')
      else ids.add(item.id)
      const invalid = (item.payload['invalid'] as string[] | undefined) ?? []
      if (invalid.includes('amount_minor')) problems.push('INVALID_AMOUNT_TYPE')
      if (invalid.includes('conversion_value_minor')) problems.push('INVALID_CONVERSION_VALUE')
      if (invalid.includes('currency_missing')) problems.push('CURRENCY_MISSING')
      if (invalid.includes('currency')) problems.push('INVALID_CURRENCY')
      if (invalid.includes('created_at') || invalid.includes('updated_at'))
        problems.push('UNPARSEABLE_TIMESTAMP')
      if (
        COUNTER_FIELDS.some((field) => {
          const key =
            field === 'activeUsers'
              ? 'active_users'
              : field === 'engagedSessions'
                ? 'engaged_sessions'
                : field === 'addToCarts'
                  ? 'add_to_carts'
                  : field
          return invalid.includes(key)
        })
      )
        problems.push('INVALID_COUNTER')
      if (
        type === 'payment' &&
        item.payload['amount_minor'] === undefined &&
        !invalid.includes('amount_minor')
      )
        problems.push('AMOUNT_MISSING')
      const nativeStatus =
        typeof item.payload['status'] === 'string' ? item.payload['status'] : null
      const statusClass =
        typeof item.payload['status_class'] === 'string' ? item.payload['status_class'] : undefined
      if (nativeStatus !== null && STATUS_TYPES.includes(type)) {
        ;(statuses[type] ??= new Set()).add(nativeStatus)
        if (!mappedState(statusMaps[type], nativeStatus, statusClass))
          (unmapped[type] ??= new Set()).add(nativeStatus)
      }
      for (const p of problems) problemCounts.set(p, (problemCounts.get(p) ?? 0) + 1)
      if (preview.filter((row) => row.resource === k).length < 5)
        preview.push({
          resource: k,
          canonicalType: type,
          externalId: item.id ?? null,
          amountMinor:
            typeof item.payload['amount_minor'] === 'number' ? item.payload['amount_minor'] : null,
          currency: typeof item.payload['currency'] === 'string' ? item.payload['currency'] : null,
          nativeStatus,
          state:
            nativeStatus !== null
              ? (mappedState(statusMaps[type], nativeStatus, statusClass) ?? 'unknown')
              : null,
          occurredAt: item.createdAt ?? item.updatedAt ?? null,
          confirmed:
            typeof item.payload['confirmed'] === 'boolean' ? item.payload['confirmed'] : null,
          problems,
        })
    }
    const fieldOf: Record<string, string> = {
      MISSING_EXTERNAL_ID: 'idPath',
      DUPLICATE_EXTERNAL_ID: 'idPath',
      INVALID_AMOUNT_TYPE: 'amount',
      INVALID_CONVERSION_VALUE: 'conversionValue',
      AMOUNT_MISSING: 'amount',
      INVALID_COUNTER: 'analytics',
      CURRENCY_MISSING: 'currency',
      INVALID_CURRENCY: 'currency',
      UNPARSEABLE_TIMESTAMP: resource.createdAtPath ? 'createdAtPath' : 'updatedAtPath',
    }
    for (const code of problemCounts.keys()) add(k, fieldOf[code] ?? 'sample', code)
  }

  for (const [type, map] of Object.entries(statusMaps) as Array<
    [CanonicalType, Record<string, OutcomeState>]
  >) {
    const allowed = MAPPABLE_STATES[type]
    if (!config.resources.some((r) => r.entityType === type)) {
      add(type, 'statusMaps', 'UNSUPPORTED_ENTITY_TYPE')
      continue
    }
    for (const [native, state] of Object.entries(map ?? {}))
      if (!allowed?.includes(state))
        add(type, `statusMaps.${native}`, 'UNSUPPORTED_STATUS_TRANSITION')
  }
  for (const [type, seen] of Object.entries(unmapped) as Array<[CanonicalType, Set<string>]>)
    for (const native of seen) add(type, `statusMaps.${native}`, 'STATUS_UNMAPPED', 'warning')

  return {
    valid: !issues.some((i) => i.severity === 'error'),
    issues,
    preview,
    statuses: Object.fromEntries(
      Object.entries(statuses).map(([t, s]) => [t, [...s].sort()]),
    ) as MappingValidation['statuses'],
  }
}

/** Mapped money/status fields must stay present; if they vanish, schema drift is raised. */
export function requiredFieldsFor(
  config: RestConfig,
  fieldMaps: Record<string, EntityFieldMap>,
): RequiredFieldRule[] {
  return config.resources.flatMap((resource: RestResource) => {
    const map = fieldMaps[resource.key] ?? {}
    const fields = [
      map.amount ? 'amount_minor' : null,
      map.conversionValue ? 'conversion_value_minor' : null,
      map.currency && 'path' in map.currency ? 'currency' : null,
      map.status ? 'status' : null,
    ].filter((f): f is string => f !== null)
    return fields.length
      ? [{ providerEntityType: resource.key, canonicalType: resource.entityType, fields }]
      : []
  })
}

export type MappingChange = {
  scope: 'field' | 'status'
  resourceOrType: string
  field: string
  before: string | null
  after: string | null
}

const describe = (value: unknown): string | null =>
  value === undefined || value === null ? null : JSON.stringify(value)

/** Lists every rule that differs between two mapping versions. */
export function diffMappings(
  before: Pick<MappingProfile, 'fieldMaps' | 'statusMaps'>,
  after: Pick<MappingProfile, 'fieldMaps' | 'statusMaps'>,
): MappingChange[] {
  const changes: MappingChange[] = []
  const keys = new Set([
    ...Object.keys(before.fieldMaps ?? {}),
    ...Object.keys(after.fieldMaps ?? {}),
  ])
  for (const key of keys) {
    const a = (before.fieldMaps?.[key] ?? {}) as Record<string, unknown>
    const b = (after.fieldMaps?.[key] ?? {}) as Record<string, unknown>
    for (const field of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const x = describe(a[field])
      const y = describe(b[field])
      if (x !== y) changes.push({ scope: 'field', resourceOrType: key, field, before: x, after: y })
    }
  }
  const types = new Set([...Object.keys(before.statusMaps), ...Object.keys(after.statusMaps)])
  for (const type of types) {
    const a = (before.statusMaps as Record<string, Record<string, string>>)[type] ?? {}
    const b = (after.statusMaps as Record<string, Record<string, string>>)[type] ?? {}
    for (const native of new Set([...Object.keys(a), ...Object.keys(b)]))
      if (a[native] !== b[native])
        changes.push({
          scope: 'status',
          resourceOrType: type,
          field: native,
          before: a[native] ?? null,
          after: b[native] ?? null,
        })
  }
  return changes
}
