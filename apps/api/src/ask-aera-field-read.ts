import {
  isAskCanonicalFieldScope,
  type AskCanonicalField,
  type CanonicalType,
} from '@aera/domain'
import type { DrizzleAskFieldReadStore } from '@aera/db'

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
