/** Public, actionable failure classes only. Do not return provider bodies, field values,
 * OAuth credentials, untrusted exception messages, or DB/transport error details. */
const PUBLIC_FAILURES = new Set([
  'SOURCE_ALREADY_CONNECTED',
  'ENTITLEMENT_EXCEEDED',
  'MAPPING_INVALID',
  'VALIDATION_FAILED',
  'SOURCE_AUTH_SCOPE_MISSING',
  'SOURCE_IDENTITY_UNVERIFIED',
  'SOURCE_AUTH_FAILED',
  'SOURCE_RATE_LIMITED',
  'SOURCE_TIMEOUT',
  'SOURCE_CONNECTION_REFUSED',
  'SOURCE_PROVIDER_UNAVAILABLE',
])

export function airtableBatchFailureCode(code: string): string {
  return PUBLIC_FAILURES.has(code) ? code : 'SOURCE_CONNECT_FAILED'
}
