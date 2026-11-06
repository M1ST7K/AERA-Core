import { MOYSKLAD_READ_COLLECTIONS } from './moysklad-read'

type ViewStatus = 'all' | 'restricted' | 'denied' | 'unknown'

/**
 * The provider's /context/employee permissions dictionary is not 1:1 with
 * /entity paths. Per official API 1.2: "good" authorizes products/services,
 * "myCompany" authorizes organizations. All other aliases are intentionally
 * left UNKNOWN until independently verified; source GET remains definitive.
 */
const PERMISSION_ALIAS: Readonly<Record<string, string>> = {
  product: 'good',
  service: 'good',
  organization: 'mycompany',
}

/** Provider view scopes are exact enum values, NOT arbitrary nonempty strings. */
const RESTRICTED_SCOPES = new Set([
  'OWN', 'OWN_SHARED', 'OWN_GROUP', 'OWN_GROUP_SHARED',
])

function permissionView(value: unknown): ViewStatus {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return 'unknown'
  const fields = value as Record<string, unknown>
  const view = fields['view'] ?? fields['VIEW']
  if (view === 'ALL') return 'all'
  if (RESTRICTED_SCOPES.has(String(view))) return 'restricted'
  if (view === 'NONE' || view === null) return 'denied'
  // Absent view means absent rights per API, but unknown vs denied is conservative:
  // incomplete or changed provider context must NOT be treated as proof of denial.
  return 'unknown'
}

/**
 * Only publish coarse READ permissions for the fixed allowlist; discard all
 * employee PII, custom attributes, employee IDs and write capabilities.
 * Claiming "all" is still NOT evidence that a provider GET or archive succeeded.
 */
export function projectMoyskladReadPermissions(body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new Error('Unexpected MoySklad employee context')
  const permissions = (body as Record<string, unknown>)['permissions']
  if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions))
    throw new Error('Missing MoySklad employee permissions')
  const normalized = new Map<string, unknown>()
  for (const [key, value] of Object.entries(permissions))
    normalized.set(key.toLowerCase(), value)

  return Object.keys(MOYSKLAD_READ_COLLECTIONS).map((collection) => {
    const direct = permissionView(normalized.get(collection))
    const alias = PERMISSION_ALIAS[collection]
    const mapped = alias ? permissionView(normalized.get(alias)) : 'unknown'
    const status: ViewStatus =
      direct !== 'unknown' && mapped !== 'unknown' && direct !== mapped
        ? 'unknown' // conflict or provider schema drift: require a real GET probe
        : direct !== 'unknown' ? direct : mapped
    return {
      collection,
      status,
      // A permission is not a live endpoint GET, not tariff confirmation and not import.
      providerGetVerified: false,
      storedCount: null,
      complete: false,
    }
  })
}
