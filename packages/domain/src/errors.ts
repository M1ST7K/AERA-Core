/** Blueprint §61. Machine-readable codes; user-readable text is resolved via i18n keys. */
export const ERROR_CODES = [
  'AUTH_EXPIRED',
  'AUTH_REVOKED',
  'AUTH_SCOPE_MISSING',
  'AUTH_INVALID',
  'CREDENTIAL_DECRYPT_FAILED',
  'RATE_LIMITED',
  'PROVIDER_UNAVAILABLE',
  'PROVIDER_SCHEMA_CHANGED',
  'MAPPING_REQUIRED',
  'MAPPING_INVALID',
  'SYNC_CURSOR_INVALID',
  'SYNC_PARTIAL',
  'SYNC_FAILED',
  'WEBHOOK_SIGNATURE_INVALID',
  'WEBHOOK_DUPLICATE',
  'NORMALIZATION_FAILED',
  'IDENTITY_UNRESOLVED',
  'ATTRIBUTION_INSUFFICIENT',
  'DATA_STALE',
  'REVENUE_UNAVAILABLE',
  'CURRENCY_MISMATCH',
  'VALIDATION_FAILED',
] as const
export type ErrorCode = (typeof ERROR_CODES)[number]

/** Blueprint §62: retry transient failures only. */
const RETRYABLE: ReadonlySet<ErrorCode> = new Set(['RATE_LIMITED', 'PROVIDER_UNAVAILABLE'])

export function isRetryableCode(code: ErrorCode): boolean {
  return RETRYABLE.has(code)
}
