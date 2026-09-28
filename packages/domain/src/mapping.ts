import type {
  CanonicalType,
  OperationalSignalKind,
  OperationalSignalUnit,
  OutcomeState,
} from './entities'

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

/** A dot path into a provider record, e.g. `totals.amount` or `lines[0].sku`. */
export type FieldPath = string

export type MoneyUnit = 'major' | 'minor'

export type OperationalSignalFieldMap = {
  kind: { fixed: OperationalSignalKind } | { path: FieldPath }
  signalKey: { fixed: string } | { path: FieldPath }
  unit: { fixed: OperationalSignalUnit } | { path: FieldPath }
  value?: { path: FieldPath }
  baselineValue?: { path: FieldPath }
  changeRatio?: { path: FieldPath }
  service?: { path: FieldPath }
  environment?: { path: FieldPath }
  deploymentVersion?: { path: FieldPath }
  severity?: { path: FieldPath }
  endedAt?: { path: FieldPath }
}

/**
 * Deterministic field rules: every value is read from an explicit path. There are no
 * expressions, scripts or computed fields.
 */
export type EntityFieldMap = {
  amount?: { path: FieldPath; unit: MoneyUnit }
  currency?: { path: FieldPath } | { fixed: string }
  status?: { path: FieldPath }
  label?: { path: FieldPath }
  /** Same-connection relationships; `target` is the provider entity type of the referenced record. */
  relations?: Partial<Record<'customer' | 'lead' | 'outcome', { path: FieldPath; target: string }>>
  /** Payments only: which records are provider-confirmed money movements. */
  confirmed?: { always: true } | { path: FieldPath; values: string[] }
  /** Payments only: values that mark a refund instead of an incoming payment. */
  refund?: { path: FieldPath; values: string[] }
  /** Technical signal mapping. Required only for operational_signal resources. */
  operational?: OperationalSignalFieldMap
  /** Values pointing into another connection, resolved by workspace link rules. */
  crossReferences?: Array<{ field: string; path: FieldPath }>
}

/** Canonical states a native status of each type may be mapped to. */
export const MAPPABLE_STATES: Partial<Record<CanonicalType, readonly OutcomeState[]>> = {
  lead: ['created', 'qualified', 'committed', 'completed', 'cancelled', 'lost'],
  opportunity: ['created', 'qualified', 'committed', 'completed', 'cancelled', 'lost'],
  booking: ['created', 'committed', 'completed', 'cancelled', 'lost'],
  order: ['created', 'qualified', 'committed', 'completed', 'cancelled', 'refunded'],
}

export type StatusResolution =
  | { kind: 'mapped'; state: OutcomeState; mappingVersion: number }
  | { kind: 'unmapped'; state: 'unknown'; nativeStatus: string; mappingVersion: number | null }

export function resolveStatus(
  profile: MappingProfile | undefined,
  type: CanonicalType,
  nativeStatus: string,
): StatusResolution {
  const state = profile?.statusMaps[type]?.[nativeStatus]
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
