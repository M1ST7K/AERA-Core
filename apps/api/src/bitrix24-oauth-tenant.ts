/**
 * Bitrix24's OAuth token response has TWO different domains:
 * `domain` is the OAuth issuer (oauth.bitrix24.tech / oauth.bitrix.info),
 * `client_endpoint` identifies the customer portal. Never compare `domain`
 * to the portal or trust the browser's `domain` as an account proof.
 *
 * https://apidocs.bitrix24.ru/settings/oauth/
 */
const MEMBER_ID = /^[A-Za-z0-9_-]{8,128}$/
const OAUTH_ISSUERS = new Set(['oauth.bitrix24.tech', 'oauth.bitrix.info'])
// Only status values documented by Bitrix24: local, free and subscription apps.
const OAUTH_STATUS = new Set(['L', 'F', 'S'])

function invalid(): never {
  // No tokens, provider payloads, account identifiers or URLs in errors.
  throw new Error('BITRIX_OAUTH_TENANT_UNVERIFIED')
}

export type VerifiedBitrixOAuthTenant = Readonly<{
  memberId: string
  portal: string
  scopes: readonly string[]
}>

/**
 * The caller provides the server-verified portal from signed AERA OAuth state.
 * A successful HTTP 200 alone is NOT authorization to link a workspace.
 */
export function verifyBitrixOAuthTenant(
  response: unknown,
  expectedPortal: string,
): VerifiedBitrixOAuthTenant {
  if (!response || typeof response !== 'object' || Array.isArray(response)) return invalid()
  const payload = response as Record<string, unknown>
  const clientEndpoint = payload['client_endpoint']
  const memberId = payload['member_id']
  const issuer = payload['domain']
  const serverEndpoint = payload['server_endpoint']
  const rawScope = payload['scope']
  const status = payload['status']

  if (
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.bitrix24\.(?:ru|by|kz|ua|com|de|es|eu|fr|it|pl|uk|in|jp|cn|vn|id|mx|co|com\.br|com\.tr)$/.test(
      expectedPortal,
    ) ||
    clientEndpoint !== `https://${expectedPortal}/rest/` ||
    typeof memberId !== 'string' ||
    !MEMBER_ID.test(memberId) ||
    typeof issuer !== 'string' ||
    !OAUTH_ISSUERS.has(issuer) ||
    serverEndpoint !== `https://${issuer}/rest/` ||
    typeof rawScope !== 'string' ||
    rawScope.length > 1024 ||
    typeof status !== 'string' ||
    !OAUTH_STATUS.has(status)
  )
    return invalid()

  const scopes = rawScope
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (
    !scopes.includes('crm') ||
    scopes.length > 32 ||
    !scopes.every((scope) => /^[a-z][a-z0-9_.-]{0,63}$/.test(scope))
  )
    return invalid()

  return { memberId, portal: expectedPortal, scopes }
}
