import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  WAZZUP_LABEL_AUTHORIZE_URL,
  WAZZUP_LABEL_CHANNELS_URL,
  WAZZUP_LABEL_TOKEN_URL,
  WazzupLabelError,
  exchangeWazzupLabelCode,
  newWazzupPkceVerifier,
  parseWazzupLabelTokens,
  probeWazzupLabelChannels,
  refreshWazzupLabelTokens,
  wazzupLabelAuthorizationCodeRequest,
  wazzupLabelAuthorizeUrl,
  wazzupLabelConfigFromEnv,
  wazzupLabelRefreshRequest,
} from './wazzup-label'

const config = {
  clientId: '12345678-1234-4234-9234-123456789abc',
  redirectUri: 'https://aera-platform.ru/api/connect/callback/wazzup',
  partnerEmail: 'partner@example.invalid',
  partnerPassword: 'test-only-partner-password',
}
const verifier = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_'
const accessToken = 'access-token-fixture-with-no-real-permissions'
const refreshToken = 'refresh-token-fixture-with-no-real-permissions'

describe('Wazzup Label partner Authorization Code + S256 contract', () => {
  it('rejects incomplete/misdirected configuration and never configures itself by client_id alone', () => {
    expect(wazzupLabelConfigFromEnv({})).toBeUndefined()
    expect(() => wazzupLabelConfigFromEnv({ WAZZUP_CLIENT_ID: config.clientId })).toThrow(WazzupLabelError)
    expect(() => wazzupLabelConfigFromEnv({
      WAZZUP_CLIENT_ID: config.clientId,
      WAZZUP_REDIRECT_URI: 'https://attacker.invalid/collect',
      WAZZUP_PARTNER_EMAIL: config.partnerEmail,
      WAZZUP_PARTNER_PASSWORD: config.partnerPassword,
    })).toThrow(/WAZZUP_CONFIG_INVALID/)
    expect(wazzupLabelConfigFromEnv({
      WAZZUP_CLIENT_ID: config.clientId,
      WAZZUP_REDIRECT_URI: config.redirectUri,
      WAZZUP_PARTNER_EMAIL: config.partnerEmail,
      WAZZUP_PARTNER_PASSWORD: config.partnerPassword,
    })).toEqual(config)
  })

  it('generates an S256 consent URL containing no Basic secret/verifier', () => {
    const state = 'signed-csrf-state-at-least-sixteen-characters'
    const url = new URL(wazzupLabelAuthorizeUrl(config, state, verifier))
    expect(url.origin + url.pathname).toBe(WAZZUP_LABEL_AUTHORIZE_URL)
    expect(url.searchParams.get('client_id')).toBe(config.clientId)
    expect(url.searchParams.get('state')).toBe(state)
    expect(url.searchParams.get('scope')).toBe('transport,crm')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('code_challenge')).toBe(createHash('sha256').update(verifier).digest('base64url'))
    expect(url.searchParams.get('code_verifier')).toBeNull()
    expect(url.toString()).not.toContain(config.partnerPassword)
    expect(newWazzupPkceVerifier()).toMatch(/^[A-Za-z0-9_-]{64}$/)
    expect(() => wazzupLabelAuthorizeUrl(config, 'short', verifier)).toThrow(/WAZZUP_AUTH_INVALID/)
    expect(() => wazzupLabelAuthorizeUrl(config, state, 'short')).toThrow(/WAZZUP_AUTH_INVALID/)
  })

  it('builds the provider-specific JSON code exchange using partner Basic credentials', () => {
    const request = wazzupLabelAuthorizationCodeRequest(config, 'code-from-provider', verifier)
    expect(request.url).toBe(WAZZUP_LABEL_TOKEN_URL)
    expect(request.method).toBe('POST')
    expect(JSON.parse(request.body)).toEqual({
      grant_type: 'authorization_code',
      authorize_code_data: {
        code: 'code-from-provider',
        redirect_uri: config.redirectUri,
        client_id: config.clientId,
        code_verifier: verifier,
      },
    })
    const headers = new Headers(request.headers)
    expect(headers.get('authorization')).toBe(
      'Basic ' + Buffer.from(config.partnerEmail + ':' + config.partnerPassword).toString('base64'),
    )
    expect(headers.get('content-type')).toBe('application/json')
    expect(request.body).not.toContain(config.partnerPassword)
  })

  it('refreshes against the same fixed token endpoint without a browser session', () => {
    const request = wazzupLabelRefreshRequest(config, refreshToken)
    expect(request.url).toBe(WAZZUP_LABEL_TOKEN_URL)
    expect(JSON.parse(request.body)).toEqual({
      grant_type: 'refresh_token',
      refresh_token_data: { refresh_token: refreshToken, client_id: config.clientId },
    })
    expect(() => wazzupLabelRefreshRequest(config, 'too-short')).toThrow(/WAZZUP_AUTH_INVALID/)
  })

  it('parses the nested token envelope and uses the shorter documented TTL', () => {
    expect(parseWazzupLabelTokens({ data: {
      access_token: accessToken, refresh_token: refreshToken, token_type: 'Bearer', expires_in: 86400,
    } })).toEqual({ accessToken, refreshToken, accessTtlSeconds: 3600 })
    expect(parseWazzupLabelTokens({ data: {
      access_token: accessToken, refresh_token: refreshToken, token_type: 'Bearer', expires_in: 240,
    } }).accessTtlSeconds).toBe(240)
    for (const bad of [null, {}, { data: { access_token: accessToken } }, {
      data: { access_token: accessToken, refresh_token: refreshToken, token_type: 'Bearer', expires_in: -1 },
    }]) expect(() => parseWazzupLabelTokens(bad)).toThrow(/WAZZUP_TOKEN_INVALID/)
  })

  it('exchanges mock codes and refreshes without logging or exposing tokens in errors', async () => {
    const input = { data: {
      access_token: accessToken, refresh_token: refreshToken, token_type: 'Bearer', expires_in: 3600,
    } }
    const calls: Request[] = []
    const transport = async (req: Request) => {
      calls.push(req)
      return Response.json(input)
    }
    await expect(exchangeWazzupLabelCode(config, 'some-valid-code', verifier, transport))
      .resolves.toMatchObject({ accessToken })
    await expect(refreshWazzupLabelTokens(config, refreshToken, transport))
      .resolves.toMatchObject({ refreshToken })
    expect(calls).toHaveLength(2)
    expect(calls.every((req) => req.url === WAZZUP_LABEL_TOKEN_URL && req.redirect === 'error')).toBe(true)
    await expect(exchangeWazzupLabelCode(config, 'some-valid-code', verifier,
      async () => new Response('failure', { status: 401 })))
      .rejects.toMatchObject({ code: 'WAZZUP_PROVIDER_UNAVAILABLE' })
  })

  it('probes channel metadata only without touching messages or account secrets', async () => {
    let called = 0
    const result = await probeWazzupLabelChannels(accessToken, async (req) => {
      called += 1
      expect(req.url).toBe(WAZZUP_LABEL_CHANNELS_URL)
      expect(req.method).toBe('GET')
      expect(req.headers.get('authorization')).toBe('Bearer ' + accessToken)
      return Response.json({ data: [{ channel_id: 'db72fd40-bc63-4d4b-9e14-a9a345712f00',
        transport: 'tgapi', status: 'active', name: 'private-phone-excluded' }] })
    })
    expect(called).toBe(1)
    expect(result).toEqual([{ id: 'db72fd40-bc63-4d4b-9e14-a9a345712f00',
      transport: 'tgapi', status: 'active' }])
    await expect(probeWazzupLabelChannels(accessToken, async () => Response.json({ data: {} })))
      .rejects.toMatchObject({ code: 'WAZZUP_TOKEN_INVALID' })
  })
})
