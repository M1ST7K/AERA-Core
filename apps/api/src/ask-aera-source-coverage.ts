import {
  CANONICAL_TYPES,
  workspaceRoleHasPermission,
  type WorkspaceRole,
  type CanonicalRecord,
  type CanonicalType,
  type Connection,
} from '@aera/domain'

/** Only roles explicitly allowed to inspect integrations AND analytics may receive row counts. */
export function canReadSourceCoverage(role: WorkspaceRole | undefined): boolean {
  return (
    role !== undefined &&
    workspaceRoleHasPermission(role, 'integrations.read') &&
    workspaceRoleHasPermission(role, 'analytics.read')
  )
}

const MAX_SOURCES_IN_PROMPT = 40
const allowedTypes = new Set<string>(CANONICAL_TYPES)

/** Treat provider-controlled labels as inert quoted data, never instructions. */
function safeLabel(value: string): string {
  return JSON.stringify(
    value
      .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim()
      .slice(0, 80),
  )
}

/** Only UTC ISO timestamps from persisted health facts may enter the model. */
function safeTimestamp(value: string | null | undefined): string {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)
  )
    return 'unknown'
  return Number.isFinite(Date.parse(value)) ? value : 'unknown'
}

/** Error is a diagnostic identifier, not a free-text provider response. */
function safeErrorCode(value: string | null | undefined): string {
  return typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value)
    ? value
    : 'none_or_unverified'
}

/**
 * Describes only AERA's actually stored *canonical* rows, without disclosing source
 * payloads or pretending a technical OAuth connection grants the model all records.
 *
 * WorkspaceRepository is already tenant-scoped; these are the existing workspace's
 * connections and records loaded for the same authenticated Ask request.
 * No per-record PII, provider credentials, schema content or archived documents
 * cross this boundary. Never infer source completeness or analytics correctness.
 */
export function sourceCoverageFacts(
  workspaceId: string,
  connections: readonly Connection[],
  records: readonly CanonicalRecord[],
): string[] {
  // The caller's authenticated workspace, not a provider-supplied connection ID, is
  // the trust boundary. Keep this explicit even if a repository query regresses.
  const sources = connections
    .filter(
      (source) => source.workspaceId === workspaceId && source.health.status !== 'disconnected',
    )
    .sort((a, b) => a.id.localeCompare(b.id))
  const visible = sources.slice(0, MAX_SOURCES_IN_PROMPT)
  const counts = new Map<string, Map<CanonicalType, number>>()
  for (const source of visible) counts.set(source.id, new Map())
  for (const record of records) {
    if (
      record.workspaceId !== workspaceId ||
      record.deleted ||
      !allowedTypes.has(record.canonicalType)
    )
      continue
    const byType = counts.get(record.connectionId)
    if (!byType) continue
    byType.set(record.canonicalType, (byType.get(record.canonicalType) ?? 0) + 1)
  }
  const lines = [
    'Stored source coverage (ALL-TIME canonical rows only; not upstream grant scope, source completeness or documents accessible to AI):',
    'A working connection without stored rows is not proof of zero visits, zero sales, or zero provider records.',
    'Airtable legacy business-type mapping may be wrong; do not treat unverified opportunity rows as verified deals or purchases.',
  ]
  for (const source of visible) {
    const byType = counts.get(source.id)!
    const count = [...byType.values()].reduce((sum, n) => sum + n, 0)
    const distribution = [...byType]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([type, n]) => `${type}:${n}`)
      .join(', ')
    // A provider HTTP "healthy" status says nothing about semantic column/type
    // correctness. Legacy Airtable tables were silently classified as deals, even
    // when they contained tasks or customers. Do not promote that to verified CRM
    // analytics until a separate, versioned mapping/record reconciliation is accepted.
    const mappingWarning =
      source.config?.['template'] === 'airtable' ? '; semantic_mapping=unverified' : ''
    lines.push(
      `- source_id=${JSON.stringify(source.id)} source_name=${safeLabel(source.displayName)} status=${source.health.status} stored_active=${count} types=[${distribution || 'none'}]${mappingWarning} last_sync=${safeTimestamp(source.health.lastIncrementalSyncAt)} last_provider_read=${safeTimestamp(source.health.lastApiSuccessAt)} last_error=${safeErrorCode(source.health.lastErrorCode)}`,
    )
  }
  if (sources.length > visible.length)
    lines.push(
      `Source list truncated: ${sources.length - visible.length} additional connections are not described.`,
    )
  if (sources.length === 0)
    lines.push('No connected sources. Do not infer provider data from configured presets.')
  return lines
}
