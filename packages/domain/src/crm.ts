import type { WorkspaceRole } from './authorization'
import { workspaceRoleHasPermission } from './authorization'

/**
 * Native CRM records (Major 3). Contacts, companies and deals are the system objects; other
 * modules (tasks, tickets, quotes, custom objects) reference them through CrmRecordRef and
 * reuse property definitions, associations and the CRM audit trail with their own object types.
 */
export const CRM_OBJECT_TYPES = ['contact', 'company', 'deal'] as const
export type CrmObjectType = (typeof CRM_OBJECT_TYPES)[number]

export type CrmRecordRef = { objectType: CrmObjectType; objectId: string }

export function isCrmObjectType(value: unknown): value is CrmObjectType {
  return typeof value === 'string' && (CRM_OBJECT_TYPES as readonly string[]).includes(value)
}

/** Stable id prefixes; ids are globally unique text. */
export const CRM_ID_PREFIX = {
  contact: 'ct_',
  company: 'co_',
  deal: 'dl_',
  pipeline: 'pl_',
  stage: 'stg_',
  property: 'prop_',
  association: 'asc_',
  tag: 'tag_',
  audit: 'cae_',
} as const

export const CRM_AUDIT_ORIGINS = ['user', 'workflow', 'integration', 'system', 'ai'] as const
export type CrmAuditOrigin = (typeof CRM_AUDIT_ORIGINS)[number]

/** Who changes a record. A null user is a system or integration change; AI is never silent. */
export type CrmActor = {
  userId: string | null
  origin: CrmAuditOrigin
  correlationId?: string
}

export type CrmJsonValue =
  string | number | boolean | null | CrmJsonValue[] | { [key: string]: CrmJsonValue }

/** Append-only (DB trigger). object_type is open so other modules log their own objects here. */
export type CrmAuditEvent = {
  id: string
  workspaceId: string
  at: string
  actorId: string | null
  origin: CrmAuditOrigin
  correlationId: string | null
  action: string
  objectType: string
  objectId: string
  before: Record<string, CrmJsonValue> | null
  after: Record<string, CrmJsonValue> | null
}

export type CrmPropertyValues = Record<string, CrmJsonValue>

type CrmRecordBase = {
  id: string
  workspaceId: string
  ownerUserId: string | null
  properties: CrmPropertyValues
  tagIds: string[]
  version: number
  createdAt: string
  updatedAt: string
  createdBy: string | null
  updatedBy: string | null
  deletedAt: string | null
}

export type CrmContact = CrmRecordBase & {
  objectType: 'contact'
  firstName: string | null
  lastName: string | null
  email: string | null
  phone: string | null
  jobTitle: string | null
  primaryCompanyId: string | null
}

export type CrmCompany = CrmRecordBase & {
  objectType: 'company'
  name: string
  domain: string | null
  industry: string | null
  phone: string | null
}

export const CRM_AMOUNT_SOURCES = ['manual', 'line_items'] as const
export type CrmAmountSource = (typeof CRM_AMOUNT_SOURCES)[number]

export type CrmDeal = CrmRecordBase & {
  objectType: 'deal'
  name: string
  pipelineId: string
  stageId: string
  /** Integer minor units; null = unknown, never 0. */
  amountMinor: number | null
  currency: string
  amountSource: CrmAmountSource
  /** YYYY-MM-DD */
  expectedCloseDate: string | null
  stageChangedAt: string
  closedAt: string | null
  /** Why a lost deal was lost; null for open and won deals. */
  lostReason?: string | null
  /** Where the deal came from; null = unknown. */
  source?: string | null
}

export type CrmRecord = CrmContact | CrmCompany | CrmDeal

export const CRM_CONTACT_FIELDS = [
  'firstName',
  'lastName',
  'email',
  'phone',
  'jobTitle',
  'primaryCompanyId',
] as const
export const CRM_COMPANY_FIELDS = ['name', 'domain', 'industry', 'phone'] as const
export const CRM_DEAL_FIELDS = [
  'name',
  'pipelineId',
  'stageId',
  'amountMinor',
  'currency',
  'amountSource',
  'expectedCloseDate',
] as const

export const CRM_STAGE_KINDS = ['open', 'won', 'lost'] as const
export type CrmStageKind = (typeof CRM_STAGE_KINDS)[number]

export const CRM_FORECAST_CATEGORIES = [
  'pipeline',
  'best_case',
  'commit',
  'closed_won',
  'closed_lost',
] as const
export type CrmForecastCategory = (typeof CRM_FORECAST_CATEGORIES)[number]

export type CrmPipeline = {
  id: string
  workspaceId: string
  name: string
  position: number
  isDefault: boolean
  archivedAt: string | null
  createdAt: string
  updatedAt: string
}

export type CrmStage = {
  id: string
  workspaceId: string
  pipelineId: string
  name: string
  position: number
  kind: CrmStageKind
  /** 0..100; null = not set. */
  probability: number | null
  forecastCategory: CrmForecastCategory
  createdAt: string
  updatedAt: string
}

export function defaultForecastCategory(kind: CrmStageKind): CrmForecastCategory {
  return kind === 'won' ? 'closed_won' : kind === 'lost' ? 'closed_lost' : 'pipeline'
}

export const CRM_PROPERTY_TYPES = [
  'text',
  'textarea',
  'number',
  'money',
  'date',
  'datetime',
  'boolean',
  'enum',
  'multi_enum',
  'user',
  'email',
  'phone',
  'url',
] as const
export type CrmPropertyType = (typeof CRM_PROPERTY_TYPES)[number]

export type CrmPropertyOption = { value: string; label: string }

export type CrmPropertyDefinition = {
  id: string
  workspaceId: string
  /** Open: 'contact' | 'company' | 'deal' | 'custom:<key>' | other module objects. */
  objectType: string
  key: string
  label: string
  type: CrmPropertyType
  options: CrmPropertyOption[]
  required: boolean
  position: number
  archivedAt: string | null
  createdAt: string
  updatedAt: string
}

export type CrmAssociation = {
  id: string
  workspaceId: string
  fromType: string
  fromId: string
  toType: string
  toId: string
  label: string | null
  createdAt: string
  createdBy: string | null
  deletedAt: string | null
}

export type CrmTag = {
  id: string
  workspaceId: string
  name: string
  color: string | null
  createdAt: string
}

export const CRM_PROPERTY_KEY = /^[a-z][a-z0-9_]{0,63}$/
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const PHONE = /^\+?[0-9()\-\s.]{3,32}$/
const DATE = /^\d{4}-\d{2}-\d{2}$/
const URL_RE = /^https?:\/\/[^\s]+$/i
export const CRM_CURRENCY = /^[A-Z]{3}$/

export function isCrmDate(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    DATE.test(value) &&
    !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
    new Date(`${value}T00:00:00Z`).toISOString().startsWith(value)
  )
}

export function isCrmEmail(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 254 && EMAIL.test(value)
}

export function isCrmPhone(value: unknown): value is string {
  return typeof value === 'string' && PHONE.test(value)
}

/** `Example.com`, `https://www.example.com/path` → `example.com`; null when not a domain. */
export function normalizeCrmDomain(value: string): string | null {
  const trimmed = value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .split(/[/?#]/)[0]!
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(trimmed) && trimmed.length <= 253 ? trimmed : null
}

export type CrmPropertyProblem = 'REQUIRED' | 'INVALID' | 'UNKNOWN' | 'ARCHIVED'

/**
 * Validates one value against its definition. `null` clears a value (rejected when required).
 * Money is `{ amountMinor: integer, currency: 'RUB' }`; user values are workspace member ids,
 * checked by the caller.
 */
export function validateCrmPropertyValue(
  definition: CrmPropertyDefinition,
  value: unknown,
): CrmPropertyProblem | null {
  if (value === null || value === undefined || value === '')
    return definition.required ? 'REQUIRED' : null
  switch (definition.type) {
    case 'text':
      return typeof value === 'string' && value.length <= 1_000 ? null : 'INVALID'
    case 'textarea':
      return typeof value === 'string' && value.length <= 10_000 ? null : 'INVALID'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? null : 'INVALID'
    case 'money': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return 'INVALID'
      const money = value as Record<string, unknown>
      return Number.isSafeInteger(money.amountMinor) &&
        typeof money.currency === 'string' &&
        CRM_CURRENCY.test(money.currency) &&
        Object.keys(money).length === 2
        ? null
        : 'INVALID'
    }
    case 'date':
      return isCrmDate(value) ? null : 'INVALID'
    case 'datetime':
      return typeof value === 'string' &&
        !Number.isNaN(Date.parse(value)) &&
        /T.*(Z|[+-]\d{2}:\d{2})$/.test(value)
        ? null
        : 'INVALID'
    case 'boolean':
      return typeof value === 'boolean' ? null : 'INVALID'
    case 'enum':
      return typeof value === 'string' && definition.options.some((o) => o.value === value)
        ? null
        : 'INVALID'
    case 'multi_enum':
      return Array.isArray(value) &&
        value.every(
          (item) => typeof item === 'string' && definition.options.some((o) => o.value === item),
        ) &&
        new Set(value).size === value.length
        ? null
        : 'INVALID'
    case 'user':
      return typeof value === 'string' && value.length <= 128 ? null : 'INVALID'
    case 'email':
      return isCrmEmail(value) ? null : 'INVALID'
    case 'phone':
      return isCrmPhone(value) ? null : 'INVALID'
    case 'url':
      return typeof value === 'string' && value.length <= 2_048 && URL_RE.test(value)
        ? null
        : 'INVALID'
  }
}

/**
 * Validates a property patch against the object's definitions. Archived definitions keep their
 * stored values but cannot be written. Returns field problems keyed by property key.
 */
export function validateCrmProperties(
  definitions: readonly CrmPropertyDefinition[],
  patch: Record<string, unknown>,
  options: { creating: boolean },
): Record<string, CrmPropertyProblem> {
  const problems: Record<string, CrmPropertyProblem> = {}
  const byKey = new Map(definitions.map((d) => [d.key, d]))
  for (const [key, value] of Object.entries(patch)) {
    const definition = byKey.get(key)
    if (!definition) problems[key] = 'UNKNOWN'
    else if (definition.archivedAt) problems[key] = 'ARCHIVED'
    else {
      const problem = validateCrmPropertyValue(definition, value)
      if (problem) problems[key] = problem
    }
  }
  if (options.creating)
    for (const definition of definitions)
      if (definition.required && !definition.archivedAt && !(definition.key in patch))
        problems[definition.key] = 'REQUIRED'
  return problems
}

export type CrmAction = 'read' | 'create' | 'update' | 'delete' | 'export'

/**
 * The single record-level access decision. Role-based today (owner/admin all; member reads,
 * creates and updates, never deletes or exports); the record-access policy replaces the body
 * with all/team/own scopes. Endpoints call only this, after workspace membership is resolved.
 */
export function canAccessCrmRecord(
  role: WorkspaceRole,
  action: CrmAction,
  _record?: { ownerUserId: string | null },
): boolean {
  switch (action) {
    case 'read':
      return workspaceRoleHasPermission(role, 'crm.read')
    case 'create':
    case 'update':
      return workspaceRoleHasPermission(role, 'crm.write')
    case 'delete':
      return workspaceRoleHasPermission(role, 'crm.delete')
    case 'export':
      return workspaceRoleHasPermission(role, 'crm.export')
  }
}

/** Human label used for sorting and search; never empty. */
export function crmDisplayName(record: CrmRecord): string {
  if (record.objectType === 'contact') {
    const name = [record.firstName, record.lastName].filter(Boolean).join(' ').trim()
    return name || record.email || record.phone || record.id
  }
  return record.name
}
