import { isOutcomeBearing, resolveStatus } from '@aera/domain'
import type { WorkspaceRepository } from './repository'

/**
 * Mapping changes never rewrite history silently (blueprint §18). Reprocessing is an explicit,
 * audited job that re-resolves stored native statuses with the latest mapping version.
 */
export async function reprocessMapping(
  repo: WorkspaceRepository,
  connectionId: string,
  actorId: string,
  at: string,
  newId: () => string,
): Promise<{ changed: number; mappingVersion: number | null }> {
  const mapping = await repo.getMapping(connectionId)
  let changed = 0
  for (const record of await repo.listRecords()) {
    if (record.connectionId !== connectionId) continue
    if (record.canonicalType !== 'lead' && !isOutcomeBearing(record.canonicalType)) continue
    const resolution = resolveStatus(
      mapping,
      record.canonicalType,
      record.nativeStatus ?? '',
      record.attributes.statusClass,
    )
    if (resolution.state !== record.state || resolution.mappingVersion !== record.mappingVersion) {
      changed += 1
      await repo.saveRecord({
        ...record,
        state: resolution.state,
        mappingVersion: resolution.mappingVersion,
      })
    }
  }
  await repo.clearDataQualityIssues((issue) => {
    if (issue.connectionId !== connectionId || issue.code !== 'MAPPING_REQUIRED') return false
    const type = String(issue.messageParams.entityType) as Parameters<typeof resolveStatus>[1]
    return resolveStatus(mapping, type, String(issue.messageParams.nativeStatus)).kind === 'mapped'
  })
  await repo.appendAudit({
    id: newId(),
    actorId,
    action: 'reprocess_requested',
    targetType: 'connection',
    targetId: connectionId,
    at,
    details: { mappingVersion: mapping?.version ?? null, recordsChanged: changed },
  })
  return { changed, mappingVersion: mapping?.version ?? null }
}
