import {
  isAskCanonicalFieldScope,
  OUTCOME_STATES,
  type AskCanonicalField,
  type CanonicalType,
} from '@aera/domain'
import type { AskFieldReadResult, DrizzleAskFieldReadStore } from '@aera/db'

/** This entire reader remains server-side; no arbitrary field/provider access. */
export type AskFieldReadReader = Pick<
  DrizzleAskFieldReadStore, 'grant' | 'revoke' | 'grantSummary' | 'inspect' | 'invalidateRevision'
>
export type AskFieldInspectArgs = {
  connectionId: string
  canonicalType: CanonicalType
  recordId: string
  fields: AskCanonicalField[]
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/
const SAFE_RECORD_ID = /^[A-Za-z0-9_-]{1,256}$/

export function validAskFieldInspectArgs(value: unknown): value is AskFieldInspectArgs {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const entries = Object.entries(value)
  if (entries.length !== 4 ||
      entries.some(([key]) =>
        !['connectionId', 'canonicalType', 'recordId', 'fields'].includes(key)))
    return false
  const data = value as Record<string, unknown>
  return typeof data['connectionId'] === 'string' &&
    SAFE_ID.test(data['connectionId']) &&
    typeof data['recordId'] === 'string' &&
    SAFE_RECORD_ID.test(data['recordId']) &&
    isAskCanonicalFieldScope(data['canonicalType'], data['fields'])
}

export const ASK_FIELD_CONSENT_CONFIRMATION =
  'I_AUTHORIZE_FIRST_PARTY_ASK_CANONICAL_FIELDS'

export function validAskFieldConsentBody(value: unknown): value is
  Omit<AskFieldInspectArgs, 'recordId'> & { expiresAt: string; confirmation: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const data = value as Record<string, unknown>
  const entries = Object.keys(data)
  if (entries.length !== 5 ||
      entries.some((key) =>
        !['connectionId', 'canonicalType', 'fields', 'expiresAt', 'confirmation'].includes(key)))
    return false
  if (data['confirmation'] !== ASK_FIELD_CONSENT_CONFIRMATION ||
      typeof data['expiresAt'] !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(data['expiresAt']) ||
      !Number.isFinite(Date.parse(data['expiresAt'])))
    return false
  return validAskFieldInspectArgs({
    connectionId: data['connectionId'],
    canonicalType: data['canonicalType'],
    recordId: 'record_placeholder',
    fields: data['fields'],
  })
}


const OUTPUT_STR = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 && value.length <= 200 &&
  !/[\x00-\x1f\x7f]/.test(value) ? value : null
const OUTPUT_INT = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
function outputMoney(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const m = value as Record<string, unknown>
  return typeof m['amountMinor'] === 'number' && Number.isSafeInteger(m['amountMinor']) &&
    typeof m['currency'] === 'string' && /^[A-Z]{3}$/.test(m['currency'])
      ? { amountMinor: m['amountMinor'], currency: m['currency'] } : null
}
function outputStage(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const x = value as Record<string, unknown>
  const pipelineId = OUTPUT_STR(x['pipelineId'])
  const stageId = OUTPUT_STR(x['stageId'])
  const observedAt = OUTPUT_STR(x['observedAt'])
  if (!pipelineId || !stageId || !observedAt ||
      !Number.isFinite(Date.parse(observedAt))) return null
  const pipelineName = OUTPUT_STR(x['pipelineName'])
  const stageName = OUTPUT_STR(x['stageName'])
  return {
    pipelineId, stageId, observedAt,
    ...(pipelineName ? { pipelineName } : {}),
    ...(stageName ? { stageName } : {}),
  }
}
function outputField(field: AskCanonicalField, value: unknown): unknown {
  switch (field) {
    case 'amount': case 'expectedValue': case 'spend':
    case 'conversionValue': return outputMoney(value)
    case 'funnelStage': return outputStage(value)
    case 'impressions': case 'clicks': case 'conversions': case 'sessions':
    case 'activeUsers': case 'engagedSessions': case 'views':
    case 'addToCarts': case 'checkouts': case 'transactions':
    case 'eventCount': return OUTPUT_INT(value)
    case 'confirmed': case 'closedWithoutReply':
      return typeof value === 'boolean' ? value : null
    case 'direction':
      return value === 'incoming' || value === 'refund' ? value : null
    case 'messageDirection':
      return value === 'incoming' || value === 'outgoing' ? value : null
    case 'channel': return value === 'email' ? value : null
    case 'displayLabel': case 'nativeStatus': case 'campaignName':
    case 'campaignId': case 'adAccountId': case 'adGroupId':
    case 'adId': case 'eventType': return OUTPUT_STR(value)
  }
}

/**
 * A second allowlist boundary in the HTTP layer. Even a buggy/compromised
 * storage implementation must not return extra raw attributes, credentials,
 * other record identity or an LLM disclosure grant to the client.
 */
export function projectAskFieldInspection(
  input: AskFieldReadResult,
  args: AskFieldInspectArgs,
): AskFieldReadResult {
  const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
  if (input.connectionId !== args.connectionId ||
      input.canonicalType !== args.canonicalType ||
      input.recordId !== args.recordId ||
      input.modelDisclosureAllowed !== false ||
      input.providerTokenPermissionsVerified !== false ||
      input.sourceCompletenessVerified !== false ||
      input.provenance !== 'stored_canonical_record' ||
      !iso.test(input.occurredAt) || !iso.test(input.updatedAt) ||
      !Number.isFinite(Date.parse(input.occurredAt)) ||
      !Number.isFinite(Date.parse(input.updatedAt)) ||
      !input.fields || typeof input.fields !== 'object' ||
      Array.isArray(input.fields))
    throw new Error('ASK_FIELD_READ_SCOPE_VIOLATION')
  const fields: Partial<Record<AskCanonicalField, unknown>> = {}
  for (const field of args.fields)
    fields[field] = outputField(field, input.fields[field])
  const state = input.state && (OUTCOME_STATES as readonly string[]).includes(input.state)
    ? input.state : null
  return {
    recordId: args.recordId,
    connectionId: args.connectionId,
    canonicalType: args.canonicalType,
    state,
    occurredAt: input.occurredAt,
    updatedAt: input.updatedAt,
    fields,
    // The revision is a server-internal grant check, not client business data.
    grantRevision: '',
    provenance: 'stored_canonical_record',
    sourceCompletenessVerified: false,
    providerTokenPermissionsVerified: false,
    modelDisclosureAllowed: false,
  }
}
