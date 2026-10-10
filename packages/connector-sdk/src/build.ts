import type { CanonicalType } from '@aera/domain'
import { operationFor } from './contract'
import type {
  EntityRef,
  NormalizedEnvelope,
  NormalizedEnvelopeOf,
  RawIngestionEnvelope,
} from './envelopes'

type BuildInput<T extends CanonicalType> = {
  canonicalType: T
  attributes: NormalizedEnvelopeOf<T>['attributes']
  nativeStatus?: string
  relations?: NormalizedEnvelope['relations']
  identifiers?: NormalizedEnvelope['identifiers']
  crossReferences?: NormalizedEnvelope['crossReferences']
  presentFields?: string[]
  operation?: NormalizedEnvelope['operation']
  source?: EntityRef
}

/**
 * Helper for connector `normalize` implementations: fills provenance, keys and the
 * normalized deduplication key consistently so providers cannot drift from the contract.
 */
export function buildEnvelope<T extends CanonicalType>(
  raw: RawIngestionEnvelope,
  input: BuildInput<T>,
): NormalizedEnvelopeOf<T> {
  const source = input.source ?? {
    providerEntityType: raw.providerEntityType,
    providerEntityId: raw.providerEntityId,
  }
  const canonicalExternalKey = `${source.providerEntityType}:${source.providerEntityId}`
  const operation = input.operation ?? operationFor(raw)
  const envelope = {
    workspaceId: raw.workspaceId,
    connectionId: raw.connectionId,
    canonicalType: input.canonicalType,
    canonicalExternalKey,
    source,
    operation,
    occurredAt: raw.occurredAt,
    ...(input.nativeStatus !== undefined ? { nativeStatus: input.nativeStatus } : {}),
    attributes: input.attributes,
    relations: input.relations ?? {},
    identifiers: input.identifiers ?? [],
    crossReferences: input.crossReferences ?? [],
    presentFields: input.presentFields ?? [],
    provenance: {
      provider: raw.providerKey,
      sourceEntityType: source.providerEntityType,
      sourceEntityId: source.providerEntityId,
      connectorVersion: raw.connectorVersion,
      mappingVersion: raw.mappingVersion,
    },
    deduplicationKey: `${raw.connectionId}:${canonicalExternalKey}:${operation}:${raw.payloadHash}`,
  }
  return envelope as unknown as NormalizedEnvelopeOf<T>
}

export function readString(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Numbers from webhook/no-code systems commonly arrive as JSON strings. */
export function readNumber(payload: Record<string, unknown>, key: string): number | undefined {
  const value = payload[key]
  if (typeof value === 'number')
    return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER ? value : undefined
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().replace(/\s/g, '').replace(',', '.')
  if (!/^-?\d{1,18}(?:\.\d{1,9})?$/.test(normalized)) return undefined
  const parsed = Number(normalized)
  return Number.isFinite(parsed) && Math.abs(parsed) <= Number.MAX_SAFE_INTEGER ? parsed : undefined
}

export function presentFieldsOf(payload: Record<string, unknown>): string[] {
  return Object.keys(payload).filter((k) => payload[k] !== undefined && payload[k] !== null)
}
