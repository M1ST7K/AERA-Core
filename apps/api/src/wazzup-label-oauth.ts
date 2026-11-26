import { createHash } from 'node:crypto'

/**
 * Official Wazzup Label partner grant protocol, intentionally independent from AERA's
 * ordinary client-id/client-secret OAuth exchange.
 *
 * The partner's HTTP Basic identity is the partner account email/password, NOT the
 * application client_id. No browser or generic integration preset may receive it.
 * https://wazzup24.com/help/api/auth-full/
 */
export const WAZZUP_LABEL_AUTHORIZE = 'https://tech.wazzup24.com/v2/oauth/authorize'
export const WAZZUP_LABEL_TOKEN = 'https://tech.wazzup24.com/v2/oauth/token'
export const WAZZUP_LABEL_REDIRECT = 'https://aera-platform.ru/api/connect/callback/wazzup'
export const WAZZUP_LABEL_SCOPE = 'transport,crm'

export type WazzupLabelConfig = Readonly<{
  clientId: string
  redirectUri: string
  partnerEmail: string
  partnerPassword: string
}>

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const PKCE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/
const SAFE_FIELD = /^[\x21-\x7e]{1,4096}$/
/** Provider JWTs can exceed 4 KiB; keep strict printable single-line validation. */
const OAUTH_TOKEN = /^[\x21-\x7e]{1,8192}$/
const EMAIL = /^[^\s@:]{1,128}@[^\s@:]{1,128}$/

/**
 * Returns undefined while no Wazzup Label credentials have been staged. Rejects partially
 * staged values; even with complete credentials the app remains unpublished until Core's
 * authoritative registration/authorization checks admit a grant.
 */
export function wazzupLabelConfigFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): WazzupLabelConfig | undefined {
  const names = [
    'WAZZUP_LABEL_CLIENT_ID',
    'WAZZUP_LABEL_REDIRECT_URI',
    'WAZZUP_LABEL_PARTNER_EMAIL',
    'WAZZUP_LABEL_PARTNER_PASSWORD',
  ] as const
  const [clientId, redirectUri, partnerEmail, partnerPassword] = names.map((name) => env[name])
  const present = [clientId, redirectUri, partnerEmail, partnerPassword].filter(Boolean).length
  if (present === 0) return undefined
  if (
    present !== 4 ||
    !UUID.test(clientId!) ||
    redirectUri !== WAZZUP_LABEL_REDIRECT ||
    !EMAIL.test(partnerEmail!) ||
    !partnerPassword ||
    partnerPassword.length > 512 ||
    /[\r\n\0]/.test(partnerPassword)
  )
    throw new Error('Wazzup Label partner authorization configuration is incomplete or invalid')
  return {
    clientId: clientId!,
    redirectUri: redirectUri!,
    partnerEmail: partnerEmail!,
    partnerPassword: partnerPassword!,
  }
}

export function wazzupLabelAuthorizeUrl(
  config: WazzupLabelConfig,
  signedState: string,
  serverPkceVerifier: string,
): string {
  if (!SAFE_FIELD.test(signedState) || !PKCE_VERIFIER.test(serverPkceVerifier))
    throw new Error('Wazzup Label authorization state or PKCE verifier is invalid')
  if (!UUID.test(config.clientId) || config.redirectUri !== WAZZUP_LABEL_REDIRECT)
    throw new Error('Wazzup Label registered client/redirect is invalid')
  const url = new URL(WAZZUP_LABEL_AUTHORIZE)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', config.clientId)
  url.searchParams.set('redirect_uri', config.redirectUri)
  url.searchParams.set('scope', WAZZUP_LABEL_SCOPE)
  url.searchParams.set('state', signedState)
  url.searchParams.set(
    'code_challenge',
    createHash('sha256').update(serverPkceVerifier).digest('base64url'),
  )
  url.searchParams.set('code_challenge_method', 'S256')
  return url.toString()
}

type TokenPost = Readonly<{
  url: typeof WAZZUP_LABEL_TOKEN
  method: 'POST'
  headers: Readonly<Record<string, string>>
  body: string
}>

function tokenPost(config: WazzupLabelConfig, body: Record<string, unknown>): TokenPost {
  if (!UUID.test(config.clientId) || config.redirectUri !== WAZZUP_LABEL_REDIRECT)
    throw new Error('Wazzup Label registered client/redirect is invalid')
  if (
    !EMAIL.test(config.partnerEmail) ||
    /[\r\n\0]/.test(config.partnerPassword) ||
    config.partnerPassword.length < 1 ||
    config.partnerPassword.length > 512
  )
    throw new Error('Wazzup Label partner Basic credentials are invalid')
  // Never serialize or return this Basic header to the website, logs, or persisted config.
  return {
    url: WAZZUP_LABEL_TOKEN,
    method: 'POST',
    headers: {
      authorization:
        'Basic ' +
        Buffer.from(config.partnerEmail + ':' + config.partnerPassword).toString('base64'),
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify(body),
  }
}

/** Called only after AERA validates state, actor/workspace, nonce and atomic replay. */
export function wazzupLabelCodeExchange(
  config: WazzupLabelConfig,
  code: string,
  serverPkceVerifier: string,
): TokenPost {
  if (!SAFE_FIELD.test(code) || !PKCE_VERIFIER.test(serverPkceVerifier))
    throw new Error('Wazzup Label authorization code or PKCE verifier is invalid')
  return tokenPost(config, {
    grant_type: 'authorization_code',
    authorize_code_data: {
      code,
      redirect_uri: config.redirectUri,
      client_id: config.clientId,
      code_verifier: serverPkceVerifier,
    },
  })
}

/** Refresh uses Wazzup-specific nested JSON; ordinary OAuth refresh requests do not work. */
export function wazzupLabelRefresh(config: WazzupLabelConfig, refreshToken: string): TokenPost {
  if (!OAUTH_TOKEN.test(refreshToken)) throw new Error('Wazzup Label refresh token is invalid')
  return tokenPost(config, {
    grant_type: 'refresh_token',
    refresh_token_data: { refresh_token: refreshToken, client_id: config.clientId },
  })
}

export type WazzupLabelTokens = Readonly<{
  accessToken: string
  refreshToken: string
  expiresAt: string
}>

/**
 * Wazzup documents a {data:{access_token,refresh_token,token_type,expires_in}}
 * envelope. OAuth token_type is case-insensitive (RFC 6749 section 7.1);
 * expires_in may be absent under RFC 6749 and can arrive as decimal text.
 * An omitted expiry gets a short 5-minute TTL. All valid TTLs are capped at
 * one hour: the Wazzup documentation contradicts itself (86400 vs 3600).
 * Never accept a partial grant or store provider-controlled metadata.
 *
 * https://wazzup24.com/help/api/auth-full/
 */
export function wazzupLabelTokensFromResponse(body: unknown, now: Date): WazzupLabelTokens {
  const invalid = (): never => {
    throw new Error('Wazzup Label token response is invalid')
  }
  const envelope =
    body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Readonly<Record<string, unknown>>)['data']
      : null
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return invalid()
  const data = envelope as Readonly<Record<string, unknown>>
  const accessToken = data['access_token']
  const refreshToken = data['refresh_token']
  const tokenType = data['token_type']
  const rawExpiry = data['expires_in']
  if (
    typeof accessToken !== 'string' ||
    !OAUTH_TOKEN.test(accessToken) ||
    typeof refreshToken !== 'string' ||
    !OAUTH_TOKEN.test(refreshToken) ||
    typeof tokenType !== 'string' ||
    !/^bearer$/i.test(tokenType) ||
    !Number.isFinite(now.getTime())
  )
    return invalid()

  // Wazzup's example uses a number; decimal text is an interoperable encoding.
  // Undefined is allowed by OAuth 2.0 but never means infinite lifetime.
  let expiresIn: number
  if (rawExpiry === undefined) expiresIn = 300
  else if (typeof rawExpiry === 'number' && Number.isSafeInteger(rawExpiry)) expiresIn = rawExpiry
  else if (typeof rawExpiry === 'string' && /^[1-9][0-9]{0,7}$/.test(rawExpiry))
    expiresIn = Number(rawExpiry)
  else return invalid()
  if (expiresIn < 1 || expiresIn > 31_536_000) return invalid()

  const expiresAt = new Date(now.getTime() + Math.min(expiresIn, 3600) * 1000)
  if (!Number.isFinite(expiresAt.getTime())) return invalid()
  return { accessToken, refreshToken, expiresAt: expiresAt.toISOString() }
}
