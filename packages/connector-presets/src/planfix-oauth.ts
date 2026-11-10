import { PresetError } from './compile'

/**
 * Planfix returns account_url only after successful REST OAuth consent. This value is a
 * provider response, not a URL supplied by the browser. Still validate it before any REST
 * probe: the OAuth callback must never authorize a request to an arbitrary origin.
 *
 * The legacy API-key form also accepts a short account name. Preserve the former
 * .planfix.ru default so previously saved manual-account configurations are unchanged; the OAuth exchange always supplies an explicit account_url and never uses that fallback.
 */
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const ACCOUNT_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.planfix\.(?:com|ru|ua|nl)$/

export function planfixRestAccountHost(input: string | undefined): string {
  const invalid = () => new PresetError({ account: 'INVALID_PLANFIX_ACCOUNT_URL' })
  if (!input || input.length > 255 || input !== input.trim()) throw invalid()
  const raw = LABEL.test(input) ? `https://${input}.planfix.ru` :
    input.startsWith('https://') ? input :
    `https://${input}`
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw invalid()
  }
  if (
    url.protocol !== 'https:' ||
    url.username || url.password || url.port ||
    url.pathname !== '/' || url.search || url.hash ||
    !ACCOUNT_HOST.test(url.hostname) ||
    (input.startsWith('http:') || input.startsWith('//'))
  ) throw invalid()
  return url.hostname
}

/** Planfix supplies the issuer in the OAuth callback. Do not accept a mixed-provider code. */
export function verifyPlanfixOAuthCallback(input: {
  params: Readonly<Record<string, string>>
}): boolean {
  return input.params['iss'] === 'https://auth.planfix.com'
}

/** Global endpoints and PKCE S256 from the provider's 2026 OAuth 2.0 documentation. */
export const PLANFIX_OAUTH_APPLICATION = {
  id: 'planfix',
  provider: {
    prefix: 'PLANFIX',
    authorizeUrl: 'https://auth.planfix.com/oauth/authorize',
    tokenUrl: 'https://auth.planfix.com/oauth/token',
    tokenRequest: 'form',
    clientAuth: 'basic',
    scope: 'openid task_readonly contact_readonly',
    pkce: true,
    needsPortal: false,
    verifyCallback: verifyPlanfixOAuthCallback,
  },
} as const
