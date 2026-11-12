import { createHash, randomBytes } from 'node:crypto'

/**
 * Wazzup Label is not an ordinary OAuth client-secret flow.
 *
 * https://wazzup24.com/help/api/auth-full/
 * The partner's OWN email/password authenticate the JSON token endpoint via Basic.
 * End-customer tokens are separate, per-tenant credentials and MUST be stored in the
 * encrypted AERA vault only after trusted tenant identity/consent is verified.
 *
 * This module contains the provider boundary; it does not advertise a public
 * one-click connection or write tokens to any persistence layer.
 */
export const WAZZUP_LABEL_AUTHORIZE_URL = 'https://tech.wazzup24.com/v2/oauth/authorize'
export const WAZZUP_LABEL_TOKEN_URL = 'https://tech.wazzup24.com/v2/oauth/token'
export const WAZZUP_LABEL_CHANNELS_URL = 'https://tech.wazzup24.com/v2/channels'
export const WAZZUP_LABEL_SCOPES = 'transport,crm'

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/
const STATE = /^[A-Za-z0-9._~-]{16,2048}$/
const AUTH_CODE = /^[A-Za-z0-9._~-]{1,4096}$/
const TOKEN = /^[\x21-\x7e]{16,8192}$/

export type WazzupLabelConfig = Readonly<{
  clientId: string
  redirectUri: string
  partnerEmail: string
  partnerPassword: string
}>

export type WazzupLabelTokens = Readonly<{
  accessToken: string
  refreshToken: string
  /** Conservative duration: docs disagree on 1h vs 86400s. Never extend vendor claims. */
  accessTtlSeconds: number
}>

export class WazzupLabelError extends Error {
  constructor(readonly code: 'WAZZUP_CONFIG_INVALID' | 'WAZZUP_AUTH_INVALID' | 'WAZZUP_TOKEN_INVALID' | 'WAZZUP_PROVIDER_UNAVAILABLE') {
    super(code)
    this.name = 'WazzupLabelError'
  }
}

/** Missing partner credentials keep Wazzup disabled, not silently partially enabled. */
export function wazzupLabelConfigFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): WazzupLabelConfig | undefined {
  const clientId = env['WAZZUP_CLIENT_ID']?.trim() ?? ''
  const redirectUri = env['WAZZUP_REDIRECT_URI']?.trim() ?? ''
  const partnerEmail = env['WAZZUP_PARTNER_EMAIL']?.trim() ?? ''
  const partnerPassword = env['WAZZUP_PARTNER_PASSWORD'] ?? ''
  if (!clientId && !redirectUri && !partnerEmail && !partnerPassword) return undefined
  const value = { clientId, redirectUri, partnerEmail, partnerPassword }
  assertWazzupLabelConfig(value)
  return value
}

export function assertWazzupLabelConfig(config: WazzupLabelConfig): void {
  let redirect: URL
  try {
    redirect = new URL(config.redirectUri)
  } catch {
    throw new WazzupLabelError('WAZZUP_CONFIG_INVALID')
  }
  if (
    !UUID.test(config.clientId) ||
    redirect.href !== 'https://aera-platform.ru/api/connect/callback/wazzup' ||
    !/^[^\s@:\u0000-\u001f]+@[^\s@:\u0000-\u001f]+$/.test(config.partnerEmail) ||
    config.partnerEmail.length > 254 ||
    config.partnerPassword.length < 8 ||
    config.partnerPassword.length > 512 ||
    /[\r\n\0]/.test(config.partnerPassword)
  ) throw new WazzupLabelError('WAZZUP_CONFIG_INVALID')
}

export function newWazzupPkceVerifier(): string {
  return randomBytes(48).toString('base64url')
}

export function wazzupPkceChallenge(verifier: string): string {
  if (!VERIFIER.test(verifier)) throw new WazzupLabelError('WAZZUP_AUTH_INVALID')
  return createHash('sha256').update(verifier).digest('base64url')
}

export function wazzupLabelAuthorizeUrl(
  config: WazzupLabelConfig,
  state: string,
  verifier: string,
): string {
  assertWazzupLabelConfig(config)
  if (!STATE.test(state)) throw new WazzupLabelError('WAZZUP_AUTH_INVALID')
  const url = new URL(WAZZUP_LABEL_AUTHORIZE_URL)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', config.clientId)
  url.searchParams.set('redirect_uri', config.redirectUri)
  url.searchParams.set('scope', WAZZUP_LABEL_SCOPES)
  url.searchParams.set('state', state)
  url.searchParams.set('code_challenge', wazzupPkceChallenge(verifier))
  url.searchParams.set('code_challenge_method', 'S256')
  return url.toString()
}

function authHeaders(config: WazzupLabelConfig): HeadersInit {
  assertWazzupLabelConfig(config)
  return {
    accept: 'application/json',
    'content-type': 'application/json',
    authorization: 'Basic ' + Buffer.from(config.partnerEmail + ':' + config.partnerPassword).toString('base64'),
  }
}

export function wazzupLabelAuthorizationCodeRequest(
  config: WazzupLabelConfig,
  code: string,
  verifier: string,
): Readonly<{ url: string; method: 'POST'; headers: HeadersInit; body: string }> {
  if (!AUTH_CODE.test(code) || !VERIFIER.test(verifier))
    throw new WazzupLabelError('WAZZUP_AUTH_INVALID')
  return {
    url: WAZZUP_LABEL_TOKEN_URL,
    method: 'POST',
    headers: authHeaders(config),
    body: JSON.stringify({
      grant_type: 'authorization_code',
      authorize_code_data: {
        code,
        redirect_uri: config.redirectUri,
        client_id: config.clientId,
        code_verifier: verifier,
      },
    }),
  }
}

export function wazzupLabelRefreshRequest(
  config: WazzupLabelConfig,
  refreshToken: string,
): Readonly<{ url: string; method: 'POST'; headers: HeadersInit; body: string }> {
  if (!TOKEN.test(refreshToken)) throw new WazzupLabelError('WAZZUP_AUTH_INVALID')
  return {
    url: WAZZUP_LABEL_TOKEN_URL,
    method: 'POST',
    headers: authHeaders(config),
    body: JSON.stringify({
      grant_type: 'refresh_token',
      refresh_token_data: { refresh_token: refreshToken, client_id: config.clientId },
    }),
  }
}

/** Only expose parsed tokens to the encrypted vault caller; never stringify the response. */
export function parseWazzupLabelTokens(raw: unknown): WazzupLabelTokens {
  const root = record(raw)
  const data = record(root?.['data'])
  const accessToken = data?.['access_token']
  const refreshToken = data?.['refresh_token']
  const expires = data?.['expires_in']
  if (
    typeof accessToken !== 'string' || !TOKEN.test(accessToken) ||
    typeof refreshToken !== 'string' || !TOKEN.test(refreshToken) ||
    data?.['token_type'] !== 'Bearer' ||
    !Number.isSafeInteger(expires) || (expires as number) <= 0
  ) throw new WazzupLabelError('WAZZUP_TOKEN_INVALID')
  return {
    accessToken,
    refreshToken,
    accessTtlSeconds: Math.min(3600, expires as number),
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

export type WazzupLabelTransport = (input: Request) => Promise<Response>

/** Fail closed; fixed HTTPS origin, no redirects, bounded response and timeout. */
async function requestJson(
  request: ReturnType<typeof wazzupLabelAuthorizationCodeRequest>,
  transport: WazzupLabelTransport,
): Promise<unknown> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 10_000)
  try {
    const response = await transport(new Request(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      redirect: 'error',
      signal: controller.signal,
    }))
    if (response.status !== 200) throw new WazzupLabelError('WAZZUP_PROVIDER_UNAVAILABLE')
    const length = response.headers.get('content-length')
    if (length && (!/^\d+$/.test(length) || Number(length) > 32_768))
      throw new WazzupLabelError('WAZZUP_TOKEN_INVALID')
    const text = await response.text()
    if (text.length > 32_768) throw new WazzupLabelError('WAZZUP_TOKEN_INVALID')
    try {
      return JSON.parse(text) as unknown
    } catch {
      throw new WazzupLabelError('WAZZUP_TOKEN_INVALID')
    }
  } catch {
    throw new WazzupLabelError('WAZZUP_PROVIDER_UNAVAILABLE')
  } finally {
    clearTimeout(timeout)
  }
}

export async function exchangeWazzupLabelCode(
  config: WazzupLabelConfig,
  code: string,
  verifier: string,
  transport: WazzupLabelTransport = fetch,
): Promise<WazzupLabelTokens> {
  const response = await requestJson(wazzupLabelAuthorizationCodeRequest(config, code, verifier), transport)
  return parseWazzupLabelTokens(response)
}

export async function refreshWazzupLabelTokens(
  config: WazzupLabelConfig,
  refreshToken: string,
  transport: WazzupLabelTransport = fetch,
): Promise<WazzupLabelTokens> {
  const response = await requestJson(wazzupLabelRefreshRequest(config, refreshToken), transport)
  return parseWazzupLabelTokens(response)
}

/** First-read probe only: channel metadata, no chats/contacts/content or billing. */
export async function probeWazzupLabelChannels(
  accessToken: string,
  transport: WazzupLabelTransport = fetch,
): Promise<ReadonlyArray<{ id: string; transport: string; status: string | null }>> {
  if (!TOKEN.test(accessToken)) throw new WazzupLabelError('WAZZUP_AUTH_INVALID')
  const response = await transport(new Request(WAZZUP_LABEL_CHANNELS_URL, {
    headers: { authorization: 'Bearer ' + accessToken, accept: 'application/json' },
    method: 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  })).catch(() => { throw new WazzupLabelError('WAZZUP_PROVIDER_UNAVAILABLE') })
  if (response.status !== 200) throw new WazzupLabelError('WAZZUP_PROVIDER_UNAVAILABLE')
  const raw: unknown = await response.json().catch(() => null)
  const data = record(raw)?.['data']
  if (!Array.isArray(data) || data.length > 500)
    throw new WazzupLabelError('WAZZUP_TOKEN_INVALID')
  return data.map((entry: unknown) => {
    const c = record(entry)
    if (
      !c || typeof c['channel_id'] !== 'string' ||
      !UUID.test(c['channel_id']) ||
      typeof c['transport'] !== 'string' ||
      !/^[a-z0-9_-]{1,40}$/.test(c['transport'])
    ) throw new WazzupLabelError('WAZZUP_TOKEN_INVALID')
    return {
      id: c['channel_id'] as string,
      transport: c['transport'] as string,
      status: typeof c['status'] === 'string' && /^[a-z_]{1,40}$/.test(c['status']) ? c['status'] : null,
    }
  })
}
