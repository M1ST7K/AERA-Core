import { describe, expect, it } from 'vitest'
import {
  WAZZUP_LABEL_AUTHORIZE,
  WAZZUP_LABEL_REDIRECT,
  WAZZUP_LABEL_SCOPE,
  WAZZUP_LABEL_TOKEN,
  wazzupLabelAuthorizeUrl,
  wazzupLabelCodeExchange,
  wazzupLabelConfigFromEnv,
  wazzupLabelRefresh,
  wazzupLabelTokensFromResponse,
} from './wazzup-label-oauth'

const config = {
  clientId: '00000000-0000-4000-8000-000000000001',
  redirectUri: WAZZUP_LABEL_REDIRECT,
  partnerEmail: 'partner@example.test',
  partnerPassword: 'local-fixture-no-production-credential',
}
const verifier = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJ'
const now = new Date('2026-11-12T12:00:00.000Z')

describe('Wazzup Label partner protocol (no network or real credentials)', () => {
  it('rejects partially configured or arbitrary callback/partner config and stays off by default', () => {
    expect(wazzupLabelConfigFromEnv({})).toBeUndefined()
    expect(() => wazzupLabelConfigFromEnv({ WAZZUP_LABEL_CLIENT_ID: config.clientId })).toThrow(
      /incomplete or invalid/,
    )
    expect(
      wazzupLabelConfigFromEnv({
        WAZZUP_LABEL_CLIENT_ID: config.clientId,
        WAZZUP_LABEL_REDIRECT_URI: WAZZUP_LABEL_REDIRECT,
        WAZZUP_LABEL_PARTNER_EMAIL: config.partnerEmail,
        WAZZUP_LABEL_PARTNER_PASSWORD: config.partnerPassword,
      }),
    ).toEqual(config)
    expect(() =>
      wazzupLabelConfigFromEnv({
        WAZZUP_LABEL_CLIENT_ID: config.clientId,
        WAZZUP_LABEL_REDIRECT_URI: 'https://evil.example/callback',
        WAZZUP_LABEL_PARTNER_EMAIL: config.partnerEmail,
        WAZZUP_LABEL_PARTNER_PASSWORD: config.partnerPassword,
      }),
    ).toThrow(/invalid/)
    expect(() =>
      wazzupLabelConfigFromEnv({
        WAZZUP_LABEL_CLIENT_ID: config.clientId,
        WAZZUP_LABEL_REDIRECT_URI: WAZZUP_LABEL_REDIRECT,
        WAZZUP_LABEL_PARTNER_EMAIL: config.partnerEmail,
        WAZZUP_LABEL_PARTNER_PASSWORD: 'secret\nheader',
      }),
    ).toThrow(/invalid/)
  })

  it('constructs PKCE-S256 consent on the fixed partner host with no secret in the URL', () => {
    const uri = wazzupLabelAuthorizeUrl(config, 'signed-state', verifier)
    const url = new URL(uri)
    expect(url.origin + url.pathname).toBe(WAZZUP_LABEL_AUTHORIZE)
    expect(url.searchParams.get('client_id')).toBe(config.clientId)
    expect(url.searchParams.get('redirect_uri')).toBe(WAZZUP_LABEL_REDIRECT)
    expect(url.searchParams.get('scope')).toBe(WAZZUP_LABEL_SCOPE)
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(uri).not.toContain(config.partnerEmail)
    expect(uri).not.toContain(config.partnerPassword)
    expect(uri).not.toContain(verifier)
    expect(() => wazzupLabelAuthorizeUrl(config, 'state', 'short')).toThrow(/invalid/)
    expect(() => wazzupLabelAuthorizeUrl(config, 'state\nInjected', verifier)).toThrow(/invalid/)
  })

  it('posts the exact Wazzup nested JSON token grants with server-only partner Basic', () => {
    const code = wazzupLabelCodeExchange(config, 'single-use-code', verifier)
    expect(code.url).toBe(WAZZUP_LABEL_TOKEN)
    expect(code.method).toBe('POST')
    expect(code.headers['content-type']).toBe('application/json')
    expect(code.headers['authorization']).toBe(
      'Basic ' + Buffer.from(config.partnerEmail + ':' + config.partnerPassword).toString('base64'),
    )
    expect(JSON.parse(code.body)).toEqual({
      grant_type: 'authorization_code',
      authorize_code_data: {
        code: 'single-use-code',
        redirect_uri: WAZZUP_LABEL_REDIRECT,
        client_id: config.clientId,
        code_verifier: verifier,
      },
    })
    expect(code.body).not.toContain(config.partnerPassword)
    expect(JSON.parse(wazzupLabelRefresh(config, 'rotating-refresh').body)).toEqual({
      grant_type: 'refresh_token',
      refresh_token_data: { refresh_token: 'rotating-refresh', client_id: config.clientId },
    })
    expect(() => wazzupLabelCodeExchange(config, '', verifier)).toThrow(/invalid/)
    expect(() => wazzupLabelRefresh(config, 'invalid\nrefresh')).toThrow(/invalid/)
  })

  it('accepts safe documented OAuth encodings without inventing a usable grant', () => {
    const grant = {
      data: {
        access_token: 'a'.repeat(5000),
        refresh_token: 'r'.repeat(5000),
        token_type: 'bearer',
        expires_in: '86400',
      },
    }
    expect(wazzupLabelTokensFromResponse(grant, now)).toEqual({
      accessToken: grant.data.access_token,
      refreshToken: grant.data.refresh_token,
      expiresAt: '2026-11-12T13:00:00.000Z',
    })
    expect(
      wazzupLabelTokensFromResponse(
        {
          data: { ...grant.data, token_type: 'BEARER', expires_in: undefined },
        },
        now,
      ).expiresAt,
    ).toBe('2026-11-12T12:05:00.000Z')
    for (const invalid of [
      { data: { ...grant.data, access_token: 'a'.repeat(8193) } },
      { data: { ...grant.data, refresh_token: 'r\nsecret' } },
      { data: { ...grant.data, token_type: 'Basic' } },
      { data: { ...grant.data, expires_in: '0' } },
      { data: { ...grant.data, expires_in: '1e8' } },
      { data: { ...grant.data, expires_in: 0 } },
      { data: { ...grant.data, expires_in: 31_536_001 } },
    ]) {
      expect(() => wazzupLabelTokensFromResponse(invalid, now)).toThrow(
        'Wazzup Label token response is invalid',
      )
    }
  })

  it('accepts nested tokens with conservative lifetime and rejects partial grants', () => {
    const grant = {
      data: {
        access_token: 'access',
        refresh_token: 'refresh',
        token_type: 'Bearer',
        expires_in: 86400,
      },
    }
    expect(wazzupLabelTokensFromResponse(grant, now)).toEqual({
      accessToken: 'access',
      refreshToken: 'refresh',
      expiresAt: '2026-11-12T13:00:00.000Z',
    })
    expect(
      wazzupLabelTokensFromResponse(
        {
          data: { ...grant.data, expires_in: 300 },
        },
        now,
      ).expiresAt,
    ).toBe('2026-11-12T12:05:00.000Z')
    for (const invalid of [
      {},
      { data: {} },
      { data: { ...grant.data, refresh_token: null } },
      { data: { ...grant.data, token_type: 'Basic' } },
      { data: { ...grant.data, expires_in: -10 } },
      { data: { ...grant.data, access_token: 'secret\nleak' } },
    ]) {
      expect(() => wazzupLabelTokensFromResponse(invalid, now)).toThrow(
        'Wazzup Label token response is invalid',
      )
    }
  })
})
