import { createHash } from 'node:crypto'
import type {
  CanonicalType,
  IdentityMethod,
  MarketingPerformanceEntity,
  Money,
  PaymentDirection,
  WebSessionEntity,
} from '@aera/domain'

/** A provider record pointer, always scoped to the emitting connection. */
export type EntityRef = {
  providerEntityType: string
  providerEntityId: string
}

export type RawEventType = 'created' | 'updated' | 'deleted' | 'snapshot'

/** What a connector hands to the platform before normalization. */
export type RawConnectorEvent = {
  /** Only set when the provider guarantees uniqueness; otherwise a deterministic hash is used. */
  providerEventId?: string
  providerEntityType: string
  providerEntityId: string
  eventType: RawEventType
  occurredAt: string
  /** Provider-side record version/updated_at, used for idempotency when no event id exists. */
  providerVersion?: string
  /** Minimized payload: connectors must drop free text, notes and unnecessary PII. */
  payload: Record<string, unknown>
}

export type ProcessingStatus = 'pending' | 'processed' | 'failed' | 'dead_lettered' | 'duplicate'

/** Blueprint §22. */
export type RawIngestionEnvelope = {
  id: string
  workspaceId: string
  connectionId: string
  providerKey: string
  providerVersion: string
  providerEventId: string | null
  providerEntityType: string
  providerEntityId: string
  eventType: RawEventType
  occurredAt: string
  receivedAt: string
  payloadReference: string
  payloadHash: string
  schemaVersion: number
  connectorVersion: string
  mappingVersion: number | null
  processingStatus: ProcessingStatus
  processingAttempts: number
  lastError: string | null
  createdAt: string
  processedAt: string | null
  deduplicationKey: string
}

export type NormalizedOperation =
  'created' | 'updated' | 'deleted' | 'state_changed' | 'payment_recorded' | 'refunded'

export type RelationRole = 'customer' | 'lead' | 'outcome' | 'product' | 'staff' | 'location'

type AttributesFor<T extends CanonicalType> = T extends 'customer'
  ? { displayLabel: string }
  : T extends 'lead'
    ? Record<string, never>
    : T extends 'opportunity' | 'booking' | 'order'
      ? { expectedValue?: Money; displayLabel?: string; statusClass?: string }
      : T extends 'payment'
        ? { direction: PaymentDirection; amount: Money; confirmed: boolean }
        : T extends 'communication'
          ? {
              channel: 'email'
              messageDirection: 'incoming' | 'outgoing'
              closedWithoutReply?: boolean
            }
          : T extends 'web_session'
            ? Pick<WebSessionEntity, 'utm' | 'clickIds'> &
                Partial<Pick<WebSessionEntity, 'landingPage' | 'referrer' | 'analyticsClientId'>>
            : T extends 'marketing_performance'
              ? Partial<
                  Pick<
                    MarketingPerformanceEntity,
                    | 'eventType'
                    | 'eventCount'
                    | 'periodStart'
                    | 'periodEnd'
                    | 'campaignId'
                    | 'campaignName'
                    | 'adAccountId'
                    | 'adGroupId'
                    | 'adId'
                    | 'landingPage'
                    | 'audienceType'
                    | 'impressions'
                    | 'clicks'
                    | 'sessions'
                    | 'activeUsers'
                    | 'engagedSessions'
                    | 'views'
                    | 'addToCarts'
                    | 'checkouts'
                    | 'transactions'
                    | 'spend'
                    | 'conversions'
                    | 'conversionValue'
                    | 'utm'
                  >
                >
              : { displayLabel: string }

type EnvelopeBase = {
  workspaceId: string
  connectionId: string
  /** `${providerEntityType}:${providerEntityId}` — stable within the connection. */
  canonicalExternalKey: string
  source: EntityRef
  operation: NormalizedOperation
  occurredAt: string
  /** Raw provider status; mapped to canonical meaning by the workspace mapping profile. */
  nativeStatus?: string
  /** Same-connection provider relationships (e.g. payment -> order). */
  relations: Partial<Record<RelationRole, EntityRef>>
  /** Workspace-global deterministic identifiers (aera_lead_id, click id, purchase id...). */
  identifiers: Array<{ method: IdentityMethod; value: string }>
  /** Values that point into another connection; resolved by workspace link rules. */
  crossReferences: Array<{ field: string; value: string }>
  /** Native field names present on the record; used for schema-drift detection. */
  presentFields: string[]
  provenance: {
    provider: string
    sourceEntityType: string
    sourceEntityId: string
    connectorVersion: string
    mappingVersion: number | null
  }
  deduplicationKey: string
}

/** Blueprint §23. */
export type NormalizedEnvelope = {
  [T in CanonicalType]: EnvelopeBase & { canonicalType: T; attributes: AttributesFor<T> }
}[CanonicalType]

export type NormalizedEnvelopeOf<T extends CanonicalType> = Extract<
  NormalizedEnvelope,
  { canonicalType: T }
>

export function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex')
}

/** Canonical JSON (sorted keys) so equal payloads hash equally regardless of key order. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`
}

/**
 * Blueprint §24: provider event id where reliable, otherwise a deterministic hash of
 * connection + entity + event + version/timestamp.
 */
export function rawDeduplicationKey(connectionId: string, event: RawConnectorEvent): string {
  if (event.providerEventId) return `${connectionId}:evt:${event.providerEventId}`
  const version = event.providerVersion ?? event.occurredAt
  return `${connectionId}:h:${sha256(
    [event.providerEntityType, event.providerEntityId, event.eventType, version].join('|'),
  )}`
}

export function createRawEnvelope(input: {
  id: string
  workspaceId: string
  connectionId: string
  providerKey: string
  providerVersion: string
  connectorVersion: string
  mappingVersion: number | null
  event: RawConnectorEvent
  receivedAt: string
}): RawIngestionEnvelope {
  const payloadHash = sha256(stableStringify(input.event.payload))
  return {
    id: input.id,
    workspaceId: input.workspaceId,
    connectionId: input.connectionId,
    providerKey: input.providerKey,
    providerVersion: input.providerVersion,
    providerEventId: input.event.providerEventId ?? null,
    providerEntityType: input.event.providerEntityType,
    providerEntityId: input.event.providerEntityId,
    eventType: input.event.eventType,
    occurredAt: input.event.occurredAt,
    receivedAt: input.receivedAt,
    payloadReference: `raw/${input.workspaceId}/${input.connectionId}/${payloadHash}`,
    payloadHash,
    schemaVersion: 1,
    connectorVersion: input.connectorVersion,
    mappingVersion: input.mappingVersion,
    processingStatus: 'pending',
    processingAttempts: 0,
    lastError: null,
    createdAt: input.receivedAt,
    processedAt: null,
    deduplicationKey: rawDeduplicationKey(input.connectionId, input.event),
  }
}
