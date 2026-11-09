import { createHash, createHmac } from 'node:crypto'
import type { OAuthPresetConfig } from '@aera/connector-presets'
import { readPath, scalarString } from '@aera/connector-rest'
import {
  allowedOAuthTokenUrl,
  ConnectorError,
  tokenRequestAuth,
  tokensFromResponse,
  type OAuthClientConfig,
  type OAuthTokens,
} from '@aera/connector-sdk'

const MAX_CONTEXT_VALUE = 2_048
const MAX_SCOPE = 2_048
// eslint-disable-next-line no-control-regex
const UNSAFE_CONTEXT = /[\u0000-\u001f\u007f]/
const SCOPE_PLACEHOLDER = /\{\{([a-z][A-Za-z0-9_]{0,63})\}\}/g

/**
 * A per-consent 256-bit pseudorandom verifier, derivable only by the server. Domain separation
 * keeps it independent from the public state MAC; neither state nor database contains the verifier.
 * The random nonce in the signed state makes every authorization independent. This remains usable
 * after an API restart without adding plaintext temporary secrets to the state or database.
 */
export function oauthPkceVerifier(stateToken: string, secret: string): string {
  return createHmac('sha256', secret)
    .update('AERA-OAUTH-PKCE-V1\0')
    .update(stateToken)
    .digest('base64url')
}

export function oauthPkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url')
}

function checkedContext(value: unknown, label: string): string {
  const string = scalarString(value)
  if (!string || string.length > MAX_CONTEXT_VALUE || UNSAFE_CONTEXT.test(string))
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', `OAuth response has no usable ${label}`)
  return string
}

/**
 * Provider consent scope. A dynamic template can interpolate only values that the caller already
 * validated as non-secret preset fields before consent; missing/unsafe placeholders fail closed.
 */
export function oauthAuthorizeScope(
  defaultScope: string | undefined,
  oauth: OAuthPresetConfig | undefined,
  values: Readonly<Record<string, string>>,
): string | undefined {
  const template = oauth?.authorize?.scopeTemplate
  if (!template) return defaultScope
  if (template.length > MAX_SCOPE || UNSAFE_CONTEXT.test(template))
    throw new ConnectorError('VALIDATION_FAILED', 'OAuth scope template is invalid')
  let missing = false
  const rendered = template.replace(SCOPE_PLACEHOLDER, (_match, key: string) => {
    const value = values[key]?.trim()
    if (!value || UNSAFE_CONTEXT.test(value)) {
      missing = true
      return ''
    }
    return value
  })
  if (
    missing ||
    !rendered.trim() ||
    rendered.length > MAX_SCOPE ||
    UNSAFE_CONTEXT.test(rendered) ||
    rendered.includes('{{') ||
    rendered.includes('}}')
  )
    throw new ConnectorError('VALIDATION_FAILED', 'OAuth scope template could not be resolved')
  return rendered
}

/**
 * Effective granted OAuth scopes. RFC 6749 allows the token response to omit `scope` when it is
 * identical to the request; when it is present, the provider response is authoritative.
 */
export function oauthGrantedScopes(body: unknown, requestedScope?: string): string[] {
  const record =
    body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Readonly<Record<string, unknown>>)
      : {}
  const provided = record['scope']
  if (provided !== undefined && typeof provided !== 'string')
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'OAuth token response scope is invalid')
  const raw = provided ?? requestedScope
  if (raw === undefined) return []
  if (!raw.trim() || raw.length > MAX_SCOPE || UNSAFE_CONTEXT.test(raw))
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'OAuth token response scope is invalid')
  const scopes = raw
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean)
  if (
    scopes.length > 100 ||
    scopes.some((scope) => scope.length > 512 || UNSAFE_CONTEXT.test(scope))
  )
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'OAuth token response scope is invalid')
  return [...new Set(scopes)]
}

/** Callback field carrying the authorization code (`code` for ordinary OAuth providers). */
export function oauthCallbackCodeParam(oauth: OAuthPresetConfig | undefined): string {
  return oauth?.callback?.codeParam ?? 'code'
}

/** Provider callback values that are allowed to influence only server-side preset compilation. */
export function oauthCallbackValues(
  oauth: OAuthPresetConfig | undefined,
  body: Readonly<Record<string, unknown>>,
): Record<string, string> {
  const values: Record<string, string> = {}
  // The website forwards provider-specific redirect parameters under `params`.
  const params = body['params']
  const extra =
    params && typeof params === 'object' && !Array.isArray(params)
      ? (params as Readonly<Record<string, unknown>>)
      : {}
  for (const [target, source] of Object.entries(oauth?.callback?.values ?? {}))
    values[target] = checkedContext(body[source] ?? extra[source], `callback value ${source}`)
  return values
}

/**
 * Resolves the token endpoint for one authorization exchange. Multi-DC callbacks may name only an
 * HTTPS origin; the preset contributes the fixed path and the complete URL must be server-allowlisted.
 */
export function oauthTokenEndpoint(
  client: OAuthClientConfig,
  oauth: OAuthPresetConfig | undefined,
  context: Readonly<Record<string, string>> = {},
): string {
  const spec = oauth?.tokenEndpoint
  if (!spec) {
    const fixed = allowedOAuthTokenUrl(client)
    if (!fixed)
      throw new ConnectorError('VALIDATION_FAILED', 'OAuth token endpoint is not configured')
    if (!oauth?.tokenPathValue) return fixed
    // Only a bounded positive integer joins the fixed endpoint: never a path, host or query.
    const segment = context[oauth.tokenPathValue]
    if (!segment || !/^[1-9]\d{0,19}$/.test(segment))
      throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'OAuth callback has no token path value')
    return `${fixed.replace(/\/+$/, '')}/${segment}`
  }
  const rawOrigin = context[spec.context]
  if (!rawOrigin)
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'OAuth callback has no token server')
  let origin: URL
  try {
    origin = new URL(rawOrigin)
  } catch {
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'OAuth callback token server is invalid')
  }
  if (
    origin.protocol !== 'https:' ||
    origin.username ||
    origin.password ||
    origin.pathname !== '/' ||
    origin.search ||
    origin.hash ||
    !spec.path.startsWith('/') ||
    spec.path.startsWith('//') ||
    spec.path.includes('..') ||
    /[?#\\\s]/.test(spec.path)
  )
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'OAuth callback token server is invalid')
  const candidate = new URL(spec.path, `${origin.origin}/`).toString()
  const allowed = allowedOAuthTokenUrl(client, candidate)
  if (!allowed)
    throw new ConnectorError(
      'PROVIDER_SCHEMA_CHANGED',
      'OAuth callback token server is not allowed',
    )
  return allowed
}

/**
 * Builds an authorization-code token request without assuming OAuth's conventional parameter
 * names. HTTP Basic client authentication remains delegated to the shared SDK helper.
 */
export function buildAuthorizationCodeRequest(
  client: OAuthClientConfig,
  oauth: OAuthPresetConfig | undefined,
  code: string,
  pkceVerifier?: string,
): { params: Record<string, string>; headers: Record<string, string> } {
  const spec = oauth?.tokenRequest
  const params: Record<string, string> = { [spec?.codeParam ?? 'code']: code }
  if (pkceVerifier) params['code_verifier'] = pkceVerifier
  if (spec?.expiringOffline) params['expiring'] = '1'
  if (spec?.grantTypeParam !== false)
    params[spec?.grantTypeParam ?? 'grant_type'] = 'authorization_code'
  if (spec?.redirectUriParam !== false)
    params[spec?.redirectUriParam ?? 'redirect_uri'] = client.redirectUri

  if (client.clientAuth === 'basic') return tokenRequestAuth(client, params)
  params[spec?.clientIdParam ?? 'client_id'] = client.clientId
  params[spec?.clientSecretParam ?? 'client_secret'] = client.clientSecret
  return { params, headers: {} }
}

/** Normalizes provider-specific token response paths into the shared OAuth token model. */
export function oauthTokensFromPresetResponse(
  oauth: OAuthPresetConfig | undefined,
  body: unknown,
  now: Date,
): OAuthTokens {
  const response = oauth?.tokenResponse
  return tokensFromResponse(body, now, undefined, {
    ...(response?.accessTokenPath ? { accessTokenPath: response.accessTokenPath } : {}),
    ...(response?.refreshTokenPath !== undefined
      ? { refreshTokenPath: response.refreshTokenPath }
      : {}),
    ...(response?.expiresInPath !== undefined ? { expiresInPath: response.expiresInPath } : {}),
  })
}

/** Token-response values such as Salesforce `instance_url` or Zoho `api_domain`. */
export function oauthTokenResponseValues(
  oauth: OAuthPresetConfig | undefined,
  body: unknown,
): Record<string, string> {
  const values: Record<string, string> = {}
  for (const [target, path] of Object.entries(oauth?.tokenResponse?.values ?? {}))
    values[target] = checkedContext(readPath(body, path), `token response value ${path}`)
  for (const [target, rule] of Object.entries(oauth?.tokenResponse?.originSubdomains ?? {})) {
    const origin = checkedContext(readPath(body, rule.path), `token response origin ${rule.path}`)
    let parsed: URL
    try {
      parsed = new URL(origin)
    } catch {
      throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'OAuth account origin is invalid')
    }
    const suffix = `.${rule.domain}`
    const hostname = parsed.hostname.toLowerCase()
    const account = hostname.endsWith(suffix) ? hostname.slice(0, -suffix.length) : ''
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      parsed.port ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash ||
      !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(account)
    )
      throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'OAuth account origin is invalid')
    values[target] = account
  }
  return values
}
