import type { OAuthPresetConfig } from '@aera/connector-presets'
import { readPath, scalarString } from '@aera/connector-rest'
import {
  ConnectorError,
  tokenRequestAuth,
  tokensFromResponse,
  type OAuthClientConfig,
  type OAuthTokens,
} from '@aera/connector-sdk'

const MAX_CONTEXT_VALUE = 2_048
// eslint-disable-next-line no-control-regex
const UNSAFE_CONTEXT = /[\u0000-\u001f\u007f]/

function checkedContext(value: unknown, label: string): string {
  const string = scalarString(value)
  if (!string || string.length > MAX_CONTEXT_VALUE || UNSAFE_CONTEXT.test(string))
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', `OAuth response has no usable ${label}`)
  return string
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
  for (const [target, source] of Object.entries(oauth?.callback?.values ?? {}))
    values[target] = checkedContext(body[source], `callback value ${source}`)
  return values
}

/**
 * Builds an authorization-code token request without assuming OAuth's conventional parameter
 * names. HTTP Basic client authentication remains delegated to the shared SDK helper.
 */
export function buildAuthorizationCodeRequest(
  client: OAuthClientConfig,
  oauth: OAuthPresetConfig | undefined,
  code: string,
): { params: Record<string, string>; headers: Record<string, string> } {
  const spec = oauth?.tokenRequest
  const params: Record<string, string> = { [spec?.codeParam ?? 'code']: code }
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
  return values
}
