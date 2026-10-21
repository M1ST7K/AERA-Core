export const AMOCRM_CONNECTOR_KEY = 'amocrm'

/** amoCRM accounts live on a fixed list of hosted zones; the account host is never user-supplied. */
export const AMOCRM_ZONES = ['amocrm.ru', 'amocrm.com', 'kommo.com'] as const
export type AmoZone = (typeof AMOCRM_ZONES)[number]

/**
 * Non-secret connection configuration. Tokens live only in the credential vault: either a
 * long-lived token (`accessToken`) or an OAuth set (`accessToken`, `refreshToken`, `expiresAt`).
 */
export type AmoConfig = {
  subdomain: string
  zone: AmoZone
  /** Account currency reported by amoCRM at activation; deal prices are in this currency. */
  currency: string
}

export type AmoConfigResult =
  { ok: true; value: AmoConfig } | { ok: false; errors: Record<string, string> }

const SUBDOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const CURRENCY = /^[A-Z]{3}$/

/**
 * Kommo (the international amoCRM) runs its own integrations and consent page, so a kommo.com
 * account is authorized by the Kommo OAuth application, every other zone by the amoCRM one.
 */
export function isKommoZone(zone: AmoZone): boolean {
  return zone === 'kommo.com'
}

/** The server OAuth application that refreshes a stored connection of this connector. */
export function amoOAuthClientId(stored: Readonly<Record<string, unknown>>): 'amocrm' | 'kommo' {
  const zone = stored['zone']
  return isAmoZone(zone) && isKommoZone(zone) ? 'kommo' : AMOCRM_CONNECTOR_KEY
}

export function isAmoZone(value: unknown): value is AmoZone {
  return typeof value === 'string' && (AMOCRM_ZONES as readonly string[]).includes(value)
}

/**
 * Accepts what a user copies from the browser address bar ("https://acme.amocrm.ru/leads",
 * "acme.amocrm.ru" or just "acme") and returns the account subdomain and zone.
 */
export function parseAmoAddress(
  input: unknown,
): { ok: true; subdomain: string; zone: AmoZone } | { ok: false } {
  if (typeof input !== 'string') return { ok: false }
  let host = input.trim().toLowerCase()
  if (host.length === 0 || host.length > 255) return { ok: false }
  host = host.replace(/^https?:\/\//, '').split(/[/?#]/)[0] ?? ''
  for (const zone of AMOCRM_ZONES) {
    if (host.endsWith(`.${zone}`)) {
      const subdomain = host.slice(0, -(zone.length + 1))
      return SUBDOMAIN.test(subdomain) ? { ok: true, subdomain, zone } : { ok: false }
    }
  }
  return SUBDOMAIN.test(host) ? { ok: true, subdomain: host, zone: 'amocrm.ru' } : { ok: false }
}

export function parseAmoConfig(input: Readonly<Record<string, unknown>>): AmoConfigResult {
  const errors: Record<string, string> = {}
  const subdomain = input['subdomain']
  const zone = input['zone']
  const currency = input['currency']
  if (typeof subdomain !== 'string' || !SUBDOMAIN.test(subdomain)) errors['subdomain'] = 'INVALID'
  if (!isAmoZone(zone)) errors['zone'] = 'INVALID'
  if (typeof currency !== 'string' || !CURRENCY.test(currency)) errors['currency'] = 'INVALID'
  if (Object.keys(errors).length > 0) return { ok: false, errors }
  return {
    ok: true,
    value: { subdomain: subdomain as string, zone: zone as AmoZone, currency: currency as string },
  }
}

export function amoBaseUrl(config: Pick<AmoConfig, 'subdomain' | 'zone'>): string {
  return `https://${config.subdomain}.${config.zone}`
}

export type TokenState =
  | { kind: 'missing' }
  /** Not a JWT: the provider decides whether it is valid. */
  | { kind: 'opaque' }
  | { kind: 'expired'; expiresAt: string }
  | { kind: 'usable'; expiresAt: string | null }

/**
 * amoCRM access tokens (including long-lived tokens of private integrations) are JWTs with an
 * `exp` claim. Reading the claim lets AERA tell an expired token from a revoked one without a
 * provider round trip. The signature is not verified here: amoCRM remains the authority.
 */
export function inspectToken(token: string | undefined, now: Date): TokenState {
  if (!token || token.trim().length === 0) return { kind: 'missing' }
  const parts = token.split('.')
  if (parts.length !== 3) return { kind: 'opaque' }
  let claims: unknown
  try {
    claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'))
  } catch {
    return { kind: 'opaque' }
  }
  const exp = (claims as { exp?: unknown } | null)?.exp
  if (typeof exp !== 'number' || !Number.isFinite(exp)) return { kind: 'usable', expiresAt: null }
  const expiresAt = new Date(exp * 1000).toISOString()
  return exp * 1000 <= now.getTime()
    ? { kind: 'expired', expiresAt }
    : { kind: 'usable', expiresAt }
}

/**
 * The account host amoCRM reports after OAuth consent (`referer`). It is attacker-reachable
 * input, so only `{subdomain}.{fixed zone}` is accepted — never a URL, port, path or userinfo.
 */
export function parseAmoReferer(
  input: unknown,
): { ok: true; subdomain: string; zone: AmoZone } | { ok: false } {
  if (typeof input !== 'string' || input.length > 120) return { ok: false }
  const host = input.trim().toLowerCase()
  const match = /^([a-z0-9-]+)\.(amocrm\.ru|amocrm\.com|kommo\.com)$/.exec(host)
  if (!match || !SUBDOMAIN.test(match[1]!) || !isAmoZone(match[2])) return { ok: false }
  return { ok: true, subdomain: match[1]!, zone: match[2] }
}
