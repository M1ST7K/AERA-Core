import {
  createRawEnvelope,
  isConnectorError,
  sha256,
  type ConnectorDefinition,
  type NormalizedEnvelope,
  type RawConnectorEvent,
  type RawIngestionEnvelope,
} from '@aera/connector-sdk'
import {
  isOutcomeBearing,
  resolveStatus,
  type CanonicalRecord,
  type Connection,
  type MappingProfile,
} from '@aera/domain'
import type { WorkspaceRepository } from './repository'

export type IngestStats = {
  received: number
  duplicates: number
  normalized: number
  staleIgnored: number
  failed: number
  unmappedStatuses: number
}

export const emptyStats = (): IngestStats => ({
  received: 0,
  duplicates: 0,
  normalized: 0,
  staleIgnored: 0,
  failed: 0,
  unmappedStatuses: 0,
})

export function canonicalIdFor(
  connectionId: string,
  providerEntityType: string,
  providerEntityId: string,
): string {
  return `rec_${sha256(`${connectionId}|${providerEntityType}|${providerEntityId}`).slice(0, 24)}`
}

const MAX_NORMALIZATION_ATTEMPTS = 3

type IngestOptions = {
  repo: WorkspaceRepository
  connection: Connection
  connector: ConnectorDefinition
  now: () => Date
  newId: () => string
}

/**
 * Idempotent ingest (blueprint §24): duplicate webhooks, duplicate pages and retries are safe.
 * Raw envelopes are deduplicated first; canonical records are upserted by external reference.
 */
export async function ingestEvents(
  options: IngestOptions,
  events: readonly RawConnectorEvent[],
): Promise<IngestStats> {
  const { repo, connection, connector, now } = options
  const stats = emptyStats()
  const mapping = await repo.getMapping(connection.id)

  for (const event of events) {
    stats.received += 1
    const raw = createRawEnvelope({
      id: options.newId(),
      workspaceId: repo.workspaceId,
      connectionId: connection.id,
      providerKey: connector.key,
      providerVersion: connection.providerVersion,
      connectorVersion: connector.version,
      mappingVersion: mapping?.version ?? null,
      event,
      receivedAt: now().toISOString(),
    })

    if (await repo.hasRawEnvelope(raw.deduplicationKey)) {
      stats.duplicates += 1
      continue
    }

    try {
      await detectSchemaDrift(repo, connection, mapping, event, now)
      const envelopes = await connector.normalize({ envelope: raw, payload: event.payload })
      for (const envelope of envelopes) {
        const outcome = await applyEnvelope(repo, connection, connector, mapping, envelope, now)
        if (outcome === 'stale') stats.staleIgnored += 1
        else {
          stats.normalized += 1
          if (outcome === 'unmapped') stats.unmappedStatuses += 1
        }
      }
      await repo.saveRawEnvelope(markProcessed(raw, now))
    } catch (error) {
      stats.failed += 1
      await repo.saveRawEnvelope(markFailed(raw, error))
      await repo.upsertDataQualityIssue(
        {
          section: 'sync_failures',
          code: 'NORMALIZATION_FAILED',
          severity: 'high',
          connectionId: connection.id,
          affectedMetrics: [],
          messageKey: 'dq.normalizationFailed',
          messageParams: { entityType: event.providerEntityType },
          recommendedActionKey: 'dq.action.contactSupport',
        },
        now().toISOString(),
      )
    }
  }
  return stats
}

function markProcessed(raw: RawIngestionEnvelope, now: () => Date): RawIngestionEnvelope {
  return {
    ...raw,
    processingStatus: 'processed',
    processingAttempts: raw.processingAttempts + 1,
    processedAt: now().toISOString(),
  }
}

function markFailed(raw: RawIngestionEnvelope, error: unknown): RawIngestionEnvelope {
  const attempts = raw.processingAttempts + 1
  const message = isConnectorError(error)
    ? error.code
    : error instanceof Error
      ? error.name
      : 'UNKNOWN'
  return {
    ...raw,
    processingStatus: attempts >= MAX_NORMALIZATION_ATTEMPTS ? 'dead_lettered' : 'failed',
    processingAttempts: attempts,
    lastError: message,
  }
}

async function applyEnvelope(
  repo: WorkspaceRepository,
  connection: Connection,
  connector: ConnectorDefinition,
  mapping: MappingProfile | undefined,
  envelope: NormalizedEnvelope,
  now: () => Date,
): Promise<'applied' | 'unmapped' | 'stale'> {
  if (!connector.emits.includes(envelope.canonicalType)) {
    throw new Error(`Connector ${connector.key} emitted undeclared type ${envelope.canonicalType}`)
  }
  const existing = await repo.getRecordByRef(connection.id, envelope.source)

  // Out-of-order protection: an older provider change never overwrites a newer one.
  // Identifiers are immutable facts, so they are still merged.
  if (existing && existing.updatedAt > envelope.occurredAt) {
    const merged = mergeIdentifiers(existing.identifiers, envelope.identifiers)
    if (merged.length !== existing.identifiers.length)
      await repo.saveRecord({ ...existing, identifiers: merged })
    return 'stale'
  }

  let state: CanonicalRecord['state']
  let mappingVersion: number | null = mapping?.version ?? null
  let unmapped = false
  if (envelope.canonicalType === 'lead' || isOutcomeBearing(envelope.canonicalType)) {
    const resolution = resolveStatus(mapping, envelope.canonicalType, envelope.nativeStatus ?? '')
    state = resolution.state
    mappingVersion = resolution.mappingVersion
    unmapped = resolution.kind === 'unmapped'
  }

  const record: CanonicalRecord = {
    id:
      existing?.id ??
      canonicalIdFor(
        connection.id,
        envelope.source.providerEntityType,
        envelope.source.providerEntityId,
      ),
    workspaceId: repo.workspaceId,
    connectionId: connection.id,
    canonicalType: envelope.canonicalType,
    source: envelope.source,
    ...(state !== undefined ? { state } : {}),
    ...(envelope.nativeStatus !== undefined ? { nativeStatus: envelope.nativeStatus } : {}),
    mappingVersion,
    attributes:
      envelope.operation === 'deleted' && existing
        ? existing.attributes
        : (envelope.attributes as CanonicalRecord['attributes']),
    relations:
      envelope.operation === 'deleted' && existing ? existing.relations : envelope.relations,
    identifiers: mergeIdentifiers(existing?.identifiers ?? [], envelope.identifiers),
    crossReferences: envelope.crossReferences.length
      ? envelope.crossReferences
      : (existing?.crossReferences ?? []),
    presentFields: envelope.presentFields,
    occurredAt: existing ? minIso(existing.occurredAt, envelope.occurredAt) : envelope.occurredAt,
    updatedAt: envelope.occurredAt,
    // Blueprint §106: deletion tombstones the link; financial history is decided by metrics.
    deleted: envelope.operation === 'deleted',
    provenance: {
      provider: envelope.provenance.provider,
      connectorVersion: envelope.provenance.connectorVersion,
    },
  }
  await repo.saveRecord(record)

  const at = now().toISOString()
  if (unmapped && envelope.operation !== 'deleted') {
    await repo.upsertDataQualityIssue(
      {
        section: 'mapping',
        code: 'MAPPING_REQUIRED',
        severity: 'medium',
        connectionId: connection.id,
        affectedMetrics: ['completed_outcomes', 'committed_outcomes', 'lead_to_completed_rate'],
        messageKey: 'dq.unmappedStatus',
        messageParams: {
          entityType: envelope.canonicalType,
          nativeStatus: envelope.nativeStatus ?? '',
        },
        recommendedActionKey: 'dq.action.mapStatus',
      },
      at,
    )
  }

  return unmapped ? 'unmapped' : 'applied'
}

/** Blueprint §27: a mapped field disappearing is a high issue; affected metrics degrade, never zero. */
async function detectSchemaDrift(
  repo: WorkspaceRepository,
  connection: Connection,
  mapping: MappingProfile | undefined,
  event: RawConnectorEvent,
  now: () => Date,
) {
  if (event.eventType === 'deleted' || !mapping) return
  for (const rule of mapping.requiredFields) {
    if (rule.providerEntityType !== event.providerEntityType) continue
    for (const field of rule.fields) {
      const value = event.payload[field]
      if (value !== undefined && value !== null) continue
      await repo.upsertDataQualityIssue(
        {
          section: 'schema_drift',
          code: 'PROVIDER_SCHEMA_CHANGED',
          severity: 'high',
          connectionId: connection.id,
          affectedMetrics: affectedMetricsForType(rule.canonicalType),
          messageKey: 'dq.mappedFieldMissing',
          messageParams: { entityType: rule.providerEntityType, field },
          recommendedActionKey: 'dq.action.reviewMapping',
        },
        now().toISOString(),
      )
    }
  }
}

function affectedMetricsForType(type: CanonicalRecord['canonicalType']): string[] {
  if (type === 'payment')
    return ['verified_paid_revenue', 'net_verified_revenue', 'attributed_verified_revenue']
  if (isOutcomeBearing(type)) return ['expected_revenue', 'completed_outcomes']
  return []
}

function mergeIdentifiers(a: CanonicalRecord['identifiers'], b: CanonicalRecord['identifiers']) {
  const seen = new Map(a.map((i) => [`${i.method}:${i.value}`, i]))
  for (const i of b) seen.set(`${i.method}:${i.value}`, i)
  return [...seen.values()]
}

function minIso(a: string, b: string): string {
  return a < b ? a : b
}
