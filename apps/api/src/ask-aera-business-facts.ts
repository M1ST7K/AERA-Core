import {
  CANONICAL_TYPES,
  OUTCOME_STATES,
  type CanonicalType,
} from '@aera/domain'
import {
  safeCanonicalMoney,
  type CanonicalBusinessFact,
  type WorkspaceRepository,
} from '@aera/ingestion'

const ID = /^[A-Za-z0-9_:-]{1,256}$/
const TYPES = new Set<string>(CANONICAL_TYPES)
const STATES = new Set<string>(OUTCOME_STATES)
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

/** User-supplied record identity is always an AERA ID, never a provider URL. */
export type AskBusinessFactArgs = { connectionId: string; recordId: string }

export type AskBusinessFactResult = {
  workspaceId: string
  connectionId: string
  recordId: string
  state: 'unverified'
  found: boolean
  reason: 'STORED_CANONICAL_FACTS_ONLY' | 'RECORD_NOT_FOUND_OR_SOURCE_UNAVAILABLE'
  provenance: 'stored_canonical_records'
  sourceCompletenessVerified: false
  providerPermissionsVerified: false
  modelDisclosureAllowed: false
  personFieldsAvailable: false
  rawProviderFieldsAvailable: false
  fact: CanonicalBusinessFact | null
}

/** A closed, two-key input shape; refuses provider IDs, endpoints and arbitrary fields. */
export function validAskBusinessFactArgs(value: unknown): value is AskBusinessFactArgs {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const entries = Object.entries(value)
  if (entries.length !== 2 || entries.some(([key]) =>
      key !== 'connectionId' && key !== 'recordId')) return false
  const item = value as Record<string, unknown>
  return typeof item['connectionId'] === 'string' &&
    item['connectionId'].length <= 128 && ID.test(item['connectionId']) &&
    typeof item['recordId'] === 'string' && ID.test(item['recordId'])
}

function validTimestamp(value: string): boolean {
  return typeof value === 'string' && ISO.test(value) && Number.isFinite(Date.parse(value))
}

/**
 * Exposes the EXISTING AERA canonical money fields, not customer names or
 * provider documents. Source and record must both belong to the same live
 * workspace. No synthetic zero, conversion, verified revenue or SKU ranking.
 */
export async function askCanonicalBusinessFact(input: {
  repo: WorkspaceRepository
  args: AskBusinessFactArgs
}): Promise<AskBusinessFactResult> {
  if (!validAskBusinessFactArgs(input.args))
    throw new Error('ASK_FACT_ARGUMENTS_INVALID')
  const identity = input.args
  const connection = await input.repo.getConnection(identity.connectionId)
  let fact: CanonicalBusinessFact | null = null
  if (connection && connection.workspaceId === input.repo.workspaceId &&
      connection.health.status !== 'disconnected') {
    const original = await input.repo.getCanonicalBusinessFact(
      identity.connectionId, identity.recordId,
    )
    if (original) {
      // No leaks on malformed/foreign store output. Whitelist values again,
      // including money and UTC dates, then create a fresh owned object.
      if (original.id !== identity.recordId ||
          original.connectionId !== identity.connectionId ||
          !TYPES.has(original.canonicalType) ||
          !validTimestamp(original.occurredAt) ||
          !validTimestamp(original.updatedAt))
        throw new Error('ASK_FACT_STORE_SCOPE_VIOLATION')
      const type = original.canonicalType as CanonicalType
      const payment = type === 'payment'
      fact = {
        id: original.id,
        connectionId: original.connectionId,
        canonicalType: type,
        occurredAt: original.occurredAt,
        updatedAt: original.updatedAt,
        state: original.state !== null && STATES.has(original.state)
          ? original.state : null,
        amount: safeCanonicalMoney(original.amount),
        expectedValue: safeCanonicalMoney(original.expectedValue),
        paymentDirection: payment &&
          (original.paymentDirection === 'incoming' || original.paymentDirection === 'refund')
          ? original.paymentDirection : null,
        paymentConfirmed: payment && typeof original.paymentConfirmed === 'boolean'
          ? original.paymentConfirmed : null,
      }
    }
  }
  return {
    workspaceId: input.repo.workspaceId,
    connectionId: identity.connectionId,
    recordId: identity.recordId,
    state: 'unverified',
    found: fact !== null,
    reason: fact ? 'STORED_CANONICAL_FACTS_ONLY' :
      'RECORD_NOT_FOUND_OR_SOURCE_UNAVAILABLE',
    provenance: 'stored_canonical_records',
    sourceCompletenessVerified: false,
    providerPermissionsVerified: false,
    modelDisclosureAllowed: false,
    personFieldsAvailable: false,
    rawProviderFieldsAvailable: false,
    fact,
  }
}


/** Explicit AERA IDs only; never infer a raw provider URL from chat text. */
export function askBusinessFactQuestion(message: string): AskBusinessFactArgs | null {
  if (message.length > 500) return null
  const normalized = message.toLocaleLowerCase()
  if (!/(?:сумм|статус|сведени|данны|детал|финанс|amount|status|details|payment)/iu
      .test(normalized)) return null
  const recordId = /(?:запис[ьи]|record)\s+([A-Za-z0-9_:-]{1,256})(?![A-Za-z0-9_:-])/iu
    .exec(message)?.[1]
  const connectionId = /(?:источника?|source|интеграции?)\s+([A-Za-z0-9_:-]{1,128})(?![A-Za-z0-9_:-])/iu
    .exec(message)?.[1]
  const args = { connectionId, recordId }
  return validAskBusinessFactArgs(args) ? args : null
}
