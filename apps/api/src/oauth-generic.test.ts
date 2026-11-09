import { describe, expect, it } from 'vitest'
import type { OAuthPresetConfig } from '@aera/connector-presets'
import type { OAuthClientConfig } from '@aera/connector-sdk'
import {
  buildAuthorizationCodeRequest,
  oauthCallbackCodeParam,
  oauthCallbackValues,
  oauthTokenResponseValues,
  oauthTokensFromPresetResponse,
  oauthPkceVerifier,
  oauthPkceChallenge,
} from './oauth-generic'

const client: OAuthClientConfig = {
  clientId: 'app-123',
  clientSecret: 'secret-456',
  redirectUri: 'https://aera.example/oauth/callback',
  tokenUrl: 'https://business-api.tiktok.com/open_api/v1.3/oauth2/access_token/',
  tokenRequest: 'form',
}

const oauth: OAuthPresetConfig = {
  client: 'tiktok_ads',
  callback: {
    codeParam: 'auth_code',
    values: { companyId: 'realmId' },
  },
  tokenRequest: {
    codeParam: 'auth_code',
    clientIdParam: 'app_id',
    clientSecretParam: 'secret',
    grantTypeParam: false,
    redirectUriParam: false,
  },
  tokenResponse: {
    accessTokenPath: 'data.access_token',
    refreshTokenPath: false,
    expiresInPath: false,
    values: { apiBaseUrl: 'data.api_domain' },
  },
}

describe('generic OAuth provider variations', () => {
  it('uses S256 and keeps a per-state verifier derivable only with the server key', () => {
    expect(oauthPkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    )
    const verifier = oauthPkceVerifier('signed-state-with-random-nonce', 'server-key')
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(oauthPkceVerifier('signed-state-with-random-nonce', 'server-key')).toBe(verifier)
    expect(oauthPkceVerifier('different-state', 'server-key')).not.toBe(verifier)
    expect(oauthPkceVerifier('signed-state-with-random-nonce', 'different-key')).not.toBe(verifier)
    expect(
      buildAuthorizationCodeRequest(client, undefined, 'code', verifier).params['code_verifier'],
    ).toBe(verifier)
  })
  it('uses provider-specific callback fields without exposing them as customer values', () => {
    expect(oauthCallbackCodeParam(oauth)).toBe('auth_code')
    expect(oauthCallbackValues(oauth, { realmId: '934145738291' })).toEqual({
      companyId: '934145738291',
    })
  })

  it('builds a provider-specific authorization-code exchange', () => {
    expect(buildAuthorizationCodeRequest(client, oauth, 'one-time-code')).toEqual({
      params: {
        auth_code: 'one-time-code',
        app_id: 'app-123',
        secret: 'secret-456',
      },
      headers: {},
    })
  })

  it('normalizes nested non-refreshable tokens and response context', () => {
    const body = {
      data: {
        access_token: 'advertiser-token',
        api_domain: 'https://tenant.example.com',
      },
    }
    expect(oauthTokensFromPresetResponse(oauth, body, new Date('2026-10-15T10:00:00Z'))).toEqual({
      accessToken: 'advertiser-token',
    })
    expect(oauthTokenResponseValues(oauth, body)).toEqual({
      apiBaseUrl: 'https://tenant.example.com',
    })
  })
  it('extracts only a single account label from a trusted Pipedrive OAuth domain', () => {
    const config: OAuthPresetConfig = {
      client: 'pipedrive',
      tokenResponse: {
        originSubdomains: { company: { path: 'api_domain', domain: 'pipedrive.com' } },
      },
    }
    expect(
      oauthTokenResponseValues(config, { api_domain: 'https://acme.pipedrive.com' }),
    ).toEqual({ company: 'acme' })
    for (const api_domain of [
      'http://acme.pipedrive.com',
      'https://acme.pipedrive.com.evil.example',
      'https://acme.pipedrive.com@evil.example',
      'https://team.eu.pipedrive.com',
      'https://pipedrive.com',
      'https://acme.pipedrive.com:8443',
      'https://acme.pipedrive.com/v1',
      'https://acme.pipedrive.com?destination=evil',
      'https://acme.pipedrive.com#fragment',
      'https://-bad.pipedrive.com',
    ]) {
      expect(() => oauthTokenResponseValues(config, { api_domain })).toThrow(
        'OAuth account origin is invalid',
      )
    }
    expect(() => oauthTokenResponseValues(config, {})).toThrow()
  })
})
