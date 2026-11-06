import type { CanonicalType, OutcomeState } from './entities'

/**
 * Workspace semantic mapping (blueprint §18B): native provider statuses -> AERA meaning.
 * Profiles are immutable per version; changing a mapping creates a new version and
 * reprocessing is an explicit, audited job — never a silent rewrite.
 */
export type MappingProfile = {
  id: string
  workspaceId: string
  connectionId: string
  version: number
  createdAt: string
  createdBy: string
  statusMaps: Partial<Record<CanonicalType, Record<string, OutcomeState>>>
  /**
   * Native fields that must exist for mapped metrics to be trustworthy. Checked against the raw
   * provider payload, so a record the connector cannot normalize still raises schema drift.
   */
  requiredFields: RequiredFieldRule[]
  /**
   * User-defined field mappings, keyed by provider entity type (for configurable connectors
   * such as a user-described REST API). Connectors with a fixed schema leave this empty.
   */
  fieldMaps?: Record<string, EntityFieldMap>
}

export type RequiredFieldRule = {
  providerEntityType: string
  canonicalType: CanonicalType
  fields: string[]
}

export type FieldPath = string
export type MoneyUnit = 'major' | 'minor' | 'micro'

export type EntityFieldMap = {
  amount?: { path: FieldPath; unit: MoneyUnit }
  currency?: { path: FieldPath } | { fixed: string }
  /**
   * `classPath` reads the provider's own coarse status class (e.g. MoySklad `stateType`). A status
   * the map does not name is then resolved by the `@<class>` key, so statuses a customer invents
   * later still get a meaning; an exact name always wins.
   */
  status?: { path: FieldPath; classPath?: FieldPath }
  label?: { path: FieldPath }
  relations?: Partial<
    Record<
      'customer' | 'lead' | 'outcome',
      {
        path: FieldPath
        target: string
        /** Only when another field holds one of these values (e.g. the owner type is «deal»). */
        when?: { path: FieldPath; values: string[] }
        /** The field holds a link (e.g. MoySklad `meta.href`); the id is its last path segment. */
        idFromHref?: true
      }
    >
  >
  confirmed?: { always: true } | { path: FieldPath; values: string[] }
  refund?: { path: FieldPath; values: string[] }
  /** Communication: which native values mean an incoming or outgoing message. */
  messageDirection?: { path: FieldPath; incoming: string[]; outgoing: string[] }
  /** Communication: the source marks the message done (an incoming one may be closed unanswered). */
  messageClosed?: { path: FieldPath; values: string[] }
  crossReferences?: Array<{ field: string; path: FieldPath }>
  eventType?: { path: FieldPath }
  eventCount?: { path: FieldPath }
  campaignId?: { path: FieldPath } | { fixed: string }
  campaignName?: { path: FieldPath }
  adAccountId?: { path: FieldPath } | { fixed: string }
  landingPage?: { path: FieldPath }
  audienceType?: { path: FieldPath }
  impressions?: { path: FieldPath }
  clicks?: { path: FieldPath }
  sessions?: { path: FieldPath }
  activeUsers?: { path: FieldPath }
  engagedSessions?: { path: FieldPath }
  views?: { path: FieldPath }
  addToCarts?: { path: FieldPath }
  checkouts?: { path: FieldPath }
  transactions?: { path: FieldPath }
  conversions?: { path: FieldPath }
  conversionValue?: { path: FieldPath; unit: MoneyUnit }
  utm?: Partial<
    Record<
      'source' | 'medium' | 'campaign' | 'content' | 'term',
      { path: FieldPath } | { fixed: string }
    >
  >
}

export const MAPPABLE_STATES: Partial<Record<CanonicalType, readonly OutcomeState[]>> = {
  lead: ['created', 'qualified', 'committed', 'completed', 'cancelled', 'lost'],
  opportunity: ['created', 'qualified', 'committed', 'completed', 'cancelled', 'lost'],
  booking: ['created', 'committed', 'completed', 'cancelled', 'lost'],
  order: ['created', 'qualified', 'committed', 'completed', 'cancelled', 'refunded'],
}

export type StatusResolution =
  | { kind: 'mapped'; state: OutcomeState; mappingVersion: number }
  | { kind: 'unmapped'; state: 'unknown'; nativeStatus: string; mappingVersion: number | null }

const BITRIX_PIPELINE_STATUS = /^C[1-9]\d{0,9}:([A-Za-z0-9_]{1,64})$/

/** The state a status map gives a native status, with the Bitrix24 pipeline prefix rule below. */
export function mappedState(
  map: Partial<Record<string, OutcomeState>> | undefined,
  nativeStatus: string,
  statusClass?: string,
): OutcomeState | undefined {
  const exact = map?.[nativeStatus]
  const suffix = BITRIX_PIPELINE_STATUS.exec(nativeStatus)?.[1]
  return (
    exact ??
    (suffix ? map?.[suffix] : undefined) ??
    (nativeStatus && statusClass ? map?.[`${STATUS_CLASS_PREFIX}${statusClass}`] : undefined)
  )
}

/** Status map keys that name a provider status class rather than one status. */
export const STATUS_CLASS_PREFIX = '@'

/**
 * The exact provider status is always preferred. Bitrix24 is the one explicit compatibility
 * exception: non-default deal pipelines expose `C<pipeline>:<STATUS>`, while the preset mapping is
 * intentionally keyed by `<STATUS>`. Keeping the native value intact preserves pipeline identity
 * for funnel analytics without changing the semantic mapping chosen in B1.
 */
export function resolveStatus(
  profile: MappingProfile | undefined,
  type: CanonicalType,
  nativeStatus: string,
  statusClass?: string,
): StatusResolution {
  const state = mappedState(profile?.statusMaps[type], nativeStatus, statusClass)
  if (profile && state) return { kind: 'mapped', state, mappingVersion: profile.version }
  return {
    kind: 'unmapped',
    state: 'unknown',
    nativeStatus,
    mappingVersion: profile?.version ?? null,
  }
}

export function nextMappingVersion(
  current: MappingProfile,
  change: Pick<MappingProfile, 'statusMaps' | 'requiredFields'> &
    Partial<Pick<MappingProfile, 'fieldMaps'>>,
  meta: { id: string; createdAt: string; createdBy: string },
): MappingProfile {
  return {
    ...current,
    ...change,
    id: meta.id,
    createdAt: meta.createdAt,
    createdBy: meta.createdBy,
    version: current.version + 1,
  }
}
