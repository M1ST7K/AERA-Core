export const PLATFORM_PERMISSIONS = [
  'platform.objects.read',
  'platform.objects.manage',
  'platform.datasets.read',
  'platform.datasets.manage',
  'platform.datasets.export',
  'platform.extensions.manage',
  'platform.quality.read',
  'platform.automation.read',
  'platform.automation.manage',
  'platform.automation.execute',
  'platform.content.read',
  'platform.content.publish',
  'platform.sso.manage',
] as const
export type PlatformPermission = (typeof PLATFORM_PERMISSIONS)[number]

const ADMIN_EXCLUDED = new Set<PlatformPermission>([
  'platform.sso.manage',
  'platform.automation.execute',
])

export function platformPermissionsForRole(
  role: 'owner' | 'admin' | 'member',
): readonly PlatformPermission[] {
  if (role === 'owner') return PLATFORM_PERMISSIONS
  if (role === 'admin')
    return PLATFORM_PERMISSIONS.filter((permission) => !ADMIN_EXCLUDED.has(permission))
  return []
}

export function isPlatformPermission(value: string): value is PlatformPermission {
  return (PLATFORM_PERMISSIONS as readonly string[]).includes(value)
}

export class PlatformRuleError extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = 'PlatformRuleError'
  }
}

export const PROPERTY_TYPES = ['string', 'number', 'boolean', 'time'] as const
export type PropertyType = (typeof PROPERTY_TYPES)[number]

export const EXTENSION_KEYS = ['record.activity', 'source.health'] as const
export type ExtensionKey = (typeof EXTENSION_KEYS)[number]

export type CustomObjectDefinition = {
  id: string
  apiName: string
  label: string
  createdAt: string
  updatedAt: string
}

export type CustomObjectProperty = {
  id: string
  definitionId: string
  key: string
  label: string
  valueType: PropertyType
  required: boolean
  createdAt: string
}

export type CustomObjectValue = string | number | boolean | null

export type CustomObjectRecord = {
  id: string
  definitionId: string
  createdAt: string
  updatedAt: string
  values: Record<string, CustomObjectValue>
}

export type CustomObjectAssociation = {
  id: string
  fromRecordId: string
  toRecordId: string
  kind: string
  createdAt: string
}

export type PermissionSet = {
  id: string
  name: string
  permissions: PlatformPermission[]
  memberIds: string[]
  createdAt: string
}

export type IdpConfig = {
  id: string
  issuer: string
  audience: string
  publicKeyPem: string
  createdAt: string
  updatedAt: string
}

export type SsoAssertion = {
  id: string
  assertionId: string
  subject: string
  verifiedAt: string
  expiresAt: string
  consumedAt: string | null
}

export type WorkspaceExtension = {
  id: string
  key: ExtensionKey
  status: 'installed' | 'revoked'
  config: Record<string, string>
  installedAt: string
  revokedAt: string | null
  installedBy: string
}

export type DatasetSource =
  { kind: 'metrics'; keys: string[] } | { kind: 'custom_object'; definitionId: string }

export type SavedDataset = {
  id: string
  name: string
  source: DatasetSource
  createdAt: string
}

export type DatasetExport = {
  id: string
  datasetId: string
  body: string
  freshnessAt: string | null
  createdAt: string
  createdBy: string
}

export type BotStep =
  | { kind: 'wait'; seconds: number }
  | { kind: 'branch'; when: string; thenPosition: number }
  | { kind: 'message'; text: string }
  | { kind: 'field_write'; recordId: string; propertyKey: string; value: string }

export type AutomationBot = {
  id: string
  name: string
  steps: BotStep[]
  createdAt: string
  updatedAt: string
}

export type ContentEntry = {
  id: string
  kind: 'page' | 'post'
  slug: string
  title: string
  body: string
  seoTitle: string | null
  seoDescription: string | null
  publishState: 'draft' | 'published'
  publishedAt: string | null
  updatedAt: string
}

export type PublicContent = {
  slug: string
  kind: 'page' | 'post'
  title: string
  body: string
  seoTitle: string | null
  seoDescription: string | null
  publishedAt: string
}

const API_NAME = /^[a-z][a-z0-9_]{0,40}$/
const KEY = /^[a-z][a-z0-9_]{0,40}$/
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const KIND = /^[a-z][a-z0-9_]{0,31}$/

export function assertLabel(value: string, code = 'VALIDATION_FAILED'): string {
  const label = value.trim()
  if (label.length === 0 || label.length > 120) throw new PlatformRuleError(code)
  return label
}

export function assertApiName(value: string): string {
  if (!API_NAME.test(value)) throw new PlatformRuleError('VALIDATION_FAILED')
  return value
}

export function assertPropertyKey(value: string): string {
  if (!KEY.test(value)) throw new PlatformRuleError('VALIDATION_FAILED')
  return value
}

export function assertSlug(value: string): string {
  if (!SLUG.test(value) || value.length > 80) throw new PlatformRuleError('VALIDATION_FAILED')
  return value
}

export function assertExtensionKey(value: string): ExtensionKey {
  if (!(EXTENSION_KEYS as readonly string[]).includes(value))
    throw new PlatformRuleError('EXTENSION_UNKNOWN')
  return value as ExtensionKey
}

export function assertExtensionConfig(value: Record<string, string>): Record<string, string> {
  const entries = Object.entries(value)
  if (entries.length > 20) throw new PlatformRuleError('VALIDATION_FAILED')
  const config: Record<string, string> = {}
  for (const [key, item] of entries) {
    if (!KEY.test(key) || item.length > 200) throw new PlatformRuleError('VALIDATION_FAILED')
    if (/token|secret|password|credential/i.test(key))
      throw new PlatformRuleError('VALIDATION_FAILED')
    config[key] = item
  }
  return config
}

export function parseDatasetSource(
  body: Record<string, unknown>,
  allowedMetricKeys: readonly string[],
): DatasetSource {
  if ('join' in body || 'joins' in body || 'sources' in body) {
    throw new PlatformRuleError('DATASET_SOURCE_INVALID')
  }
  if (body['kind'] === 'metrics') {
    if ('definitionId' in body) throw new PlatformRuleError('DATASET_SOURCE_INVALID')
    const keys = body['keys']
    if (!Array.isArray(keys) || keys.length === 0 || keys.length > 12) {
      throw new PlatformRuleError('DATASET_SOURCE_INVALID')
    }
    const unique = [...new Set(keys)]
    if (
      unique.length !== keys.length ||
      unique.some((key) => typeof key !== 'string' || !allowedMetricKeys.includes(key))
    ) {
      throw new PlatformRuleError('DATASET_SOURCE_INVALID')
    }
    return { kind: 'metrics', keys: unique as string[] }
  }
  if (body['kind'] === 'custom_object') {
    if ('keys' in body) throw new PlatformRuleError('DATASET_SOURCE_INVALID')
    const definitionId = body['definitionId']
    if (typeof definitionId !== 'string' || definitionId.length === 0 || definitionId.length > 80) {
      throw new PlatformRuleError('DATASET_SOURCE_INVALID')
    }
    return { kind: 'custom_object', definitionId }
  }
  throw new PlatformRuleError('DATASET_SOURCE_INVALID')
}

export function parseBotSteps(value: unknown): BotStep[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 30) {
    throw new PlatformRuleError('VALIDATION_FAILED')
  }
  return value.map((step) => {
    if (!step || typeof step !== 'object') throw new PlatformRuleError('VALIDATION_FAILED')
    const record = step as Record<string, unknown>
    if (record['kind'] === 'wait') {
      const seconds = record['seconds']
      if (
        typeof seconds !== 'number' ||
        !Number.isInteger(seconds) ||
        seconds < 0 ||
        seconds > 86_400
      ) {
        throw new PlatformRuleError('VALIDATION_FAILED')
      }
      return { kind: 'wait', seconds }
    }
    if (record['kind'] === 'branch') {
      const when = record['when']
      const thenPosition = record['thenPosition']
      if (typeof when !== 'string' || when.length === 0 || when.length > 80) {
        throw new PlatformRuleError('VALIDATION_FAILED')
      }
      if (typeof thenPosition !== 'number' || !Number.isInteger(thenPosition) || thenPosition < 0) {
        throw new PlatformRuleError('VALIDATION_FAILED')
      }
      return { kind: 'branch', when, thenPosition }
    }
    if (record['kind'] === 'message') {
      const text = record['text']
      if (typeof text !== 'string' || text.length === 0 || text.length > 1000) {
        throw new PlatformRuleError('VALIDATION_FAILED')
      }
      return { kind: 'message', text }
    }
    if (record['kind'] === 'field_write') {
      const recordId = record['recordId']
      const propertyKey = record['propertyKey']
      const fieldValue = record['value']
      if (
        typeof recordId !== 'string' ||
        typeof propertyKey !== 'string' ||
        typeof fieldValue !== 'string'
      ) {
        throw new PlatformRuleError('VALIDATION_FAILED')
      }
      if (!KEY.test(propertyKey) || fieldValue.length > 500 || recordId.length === 0) {
        throw new PlatformRuleError('VALIDATION_FAILED')
      }
      return { kind: 'field_write', recordId, propertyKey, value: fieldValue }
    }
    throw new PlatformRuleError('VALIDATION_FAILED')
  })
}

export function botStepWrites(step: BotStep): boolean {
  return step.kind === 'message' || step.kind === 'field_write'
}

/** Until a durable scheduler and recipient contract exist, only local field writes execute. */
export function assertBotExecutable(steps: readonly BotStep[]): void {
  if (!steps.length || steps.some((step) => step.kind !== 'field_write'))
    throw new PlatformRuleError('BOT_RUNTIME_UNAVAILABLE')
}

export function previewBot(
  steps: readonly BotStep[],
): Array<{ position: number; kind: BotStep['kind']; writes: false }> {
  return steps.map((step, position) => ({ position, kind: step.kind, writes: false as const }))
}

export type StoredPropertyValue = {
  valueText: string | null
  valueNumber: string | null
  valueBoolean: boolean | null
  valueTime: string | null
}

export function coercePropertyValue(type: PropertyType, value: unknown): StoredPropertyValue {
  if (value === null) throw new PlatformRuleError('VALIDATION_FAILED')
  if (type === 'string') {
    if (typeof value !== 'string' || value.length > 2000)
      throw new PlatformRuleError('VALIDATION_FAILED')
    return { valueText: value, valueNumber: null, valueBoolean: null, valueTime: null }
  }
  if (type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value))
      throw new PlatformRuleError('VALIDATION_FAILED')
    return { valueText: null, valueNumber: String(value), valueBoolean: null, valueTime: null }
  }
  if (type === 'boolean') {
    if (typeof value !== 'boolean') throw new PlatformRuleError('VALIDATION_FAILED')
    return { valueText: null, valueNumber: null, valueBoolean: value, valueTime: null }
  }
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value)))
    throw new PlatformRuleError('VALIDATION_FAILED')
  return {
    valueText: null,
    valueNumber: null,
    valueBoolean: null,
    valueTime: new Date(value).toISOString(),
  }
}

export function readPropertyValue(
  type: PropertyType,
  stored: StoredPropertyValue,
): CustomObjectValue {
  if (type === 'string') return stored.valueText
  if (type === 'boolean') return stored.valueBoolean
  if (type === 'time') return stored.valueTime
  if (stored.valueNumber === null) return null
  const parsed = Number(stored.valueNumber)
  return Number.isFinite(parsed) ? parsed : null
}

export function assertAssociationKind(value: string): string {
  if (!KIND.test(value)) throw new PlatformRuleError('VALIDATION_FAILED')
  return value
}

export function publicContentOf(entry: ContentEntry): PublicContent | null {
  if (entry.publishState !== 'published' || entry.publishedAt === null) return null
  return {
    slug: entry.slug,
    kind: entry.kind,
    title: entry.title,
    body: entry.body,
    seoTitle: entry.seoTitle,
    seoDescription: entry.seoDescription,
    publishedAt: entry.publishedAt,
  }
}
