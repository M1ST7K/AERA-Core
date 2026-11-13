import { describe, expect, it } from 'vitest'
import { verifyBitrixOAuthTenant } from './bitrix24-oauth-tenant'

const portal = 'b24-ncybzo.bitrix24.ru'
const official = {
  access_token: 'fixture-access-token',
  refresh_token: 'fixture-refresh-token',
  expires_in: 3600,
  domain: 'oauth.bitrix24.tech',
  server_endpoint: 'https://oauth.bitrix24.tech/rest/',
  client_endpoint: `https://${portal}/rest/`,
  member_id: 'a223c6b3710f85df22e9377d6c4f7553',
  scope: 'crm, user',
  status: 'F',
}

describe('Bitrix24 OAuth tenant proof (real vendor response schema)', () => {
  it('uses client_endpoint, NOT the authorization server domain, as the portal identity', () => {
    expect(verifyBitrixOAuthTenant(official, portal)).toEqual({
      portal,
      memberId: official.member_id,
      scopes: ['crm', 'user'],
    })
    // Bitrix cloud documentation also mentions the older oauth.bitrix.info issuer.
    expect(
      verifyBitrixOAuthTenant(
        {
          ...official,
          domain: 'oauth.bitrix.info',
          server_endpoint: 'https://oauth.bitrix.info/rest/',
          status: 'S',
        },
        portal,
      ).portal,
    ).toBe(portal)
  })

  it('rejects a different portal, spoofed subdomain and attacker-controlled endpoint', () => {
    const endpoints = [
      'https://other.bitrix24.ru/rest/',
      `https://${portal}.attacker.invalid/rest/`,
      `http://${portal}/rest/`,
      `https://${portal}/rest/../admin`,
      `https://${portal}/rest/?auth=secret`,
      `https://${portal}:444/rest/`,
      `https://user:pass@${portal}/rest/`,
    ]
    for (const client_endpoint of endpoints)
      expect(() => verifyBitrixOAuthTenant({ ...official, client_endpoint }, portal)).toThrow(
        'BITRIX_OAUTH_TENANT_UNVERIFIED',
      )
    expect(() => verifyBitrixOAuthTenant(official, 'other.bitrix24.ru')).toThrow(
      'BITRIX_OAUTH_TENANT_UNVERIFIED',
    )
  })

  it('rejects missing account identity, untrusted issuer, inconsistent issuer and non CRM scope', () => {
    const bad = [
      { member_id: undefined },
      { member_id: 'x' },
      { domain: portal },
      { domain: 'oauth.bitrix24.tech.attacker.invalid' },
      { server_endpoint: 'https://attacker.invalid/rest/' },
      { server_endpoint: 'https://oauth.bitrix.info/rest/' },
      { scope: 'user' },
      { scope: 'crm,admin!' },
      { scope: '' },
      { status: 'UNKNOWN' },
      { status: 'T' },
    ]
    for (const fields of bad)
      expect(() => verifyBitrixOAuthTenant({ ...official, ...fields }, portal)).toThrow(
        'BITRIX_OAUTH_TENANT_UNVERIFIED',
      )
    expect(() => verifyBitrixOAuthTenant(null, portal)).toThrow('BITRIX_OAUTH_TENANT_UNVERIFIED')
    expect(() => verifyBitrixOAuthTenant({ error: 'invalid_grant' }, portal)).toThrow(
      'BITRIX_OAUTH_TENANT_UNVERIFIED',
    )
  })

  it('does not leak credentials or returned endpoint in error messages', () => {
    try {
      verifyBitrixOAuthTenant(
        {
          ...official,
          client_endpoint: 'https://evil.invalid/?refresh_token=secret',
        },
        portal,
      )
      throw new Error('expected verification to fail')
    } catch (error) {
      const message = String(error)
      expect(message).toContain('BITRIX_OAUTH_TENANT_UNVERIFIED')
      expect(message).not.toContain('secret')
      expect(message).not.toContain('evil.invalid')
    }
  })
})
