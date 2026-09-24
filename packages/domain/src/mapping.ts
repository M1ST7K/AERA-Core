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
}

export type RequiredFieldRule = {
  providerEntityType: string
  canonicalType: CanonicalType
  fields: string[]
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
  change: Pick<MappingProfile, 'statusMaps' | 'requiredFields'>,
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
