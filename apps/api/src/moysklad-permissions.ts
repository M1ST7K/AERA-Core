import { MOYSKLAD_READ_COLLECTIONS } from './moysklad-read'

type ViewStatus = 'all' | 'restricted' | 'denied' | 'unknown'

/**
 * Only publish a coarse read-permission assessment for allowlisted categories.
 * Never send the employee context itself (names, phone, email, identity, tax, etc).
 *
 * Permission keys are camelCase in MoySklad, while REST paths are lowercase.
 * Missing or ambiguous permissions mean UNKNOWN, not definitely denied/complete.
 * A claimed VIEW right does not prove the GET is allowed under the current tariff.
 */
export function projectMoyskladReadPermissions(body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new Error('Unexpected MoySklad employee context')
  const context = body as Record<string, unknown>
  const raw = context['permissions']
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('Missing MoySklad employee permissions')
  const normalized = new Map<string, unknown>()
  for (const [key, value] of Object.entries(raw)) normalized.set(key.toLowerCase(), value)

  const categorize = (value: unknown): ViewStatus => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return 'unknown'
    const view = (value as Record<string, unknown>)['view']
    if (view === 'ALL') return 'all'
    if (typeof view === 'string' && view.length > 0 && view !== 'NONE')
      return 'restricted'
    if (view === 'NONE' || view === null) return 'denied'
    return 'unknown'
  }
  return Object.keys(MOYSKLAD_READ_COLLECTIONS).map((collection) => ({
    collection,
    // Stock is a tariff-dependent report; it additionally requires stock rights.
    status: categorize(normalized.get(collection)),
    // These are *hints* from the current employee context, not verified GET results.
    providerGetVerified: false,
    storedCount: null,
    complete: false,
  }))
}
