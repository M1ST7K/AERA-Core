import { describe, expect, it } from 'vitest'
import type { OAuthPresetConfig } from '@aera/connector-presets'
import type { OAuthClientConfig } from '@aera/connector-sdk'
import { oauthAuthorizeScope, oauthTokenEndpoint } from './oauth-generic'

const client: OAuthClientConfig = {
  clientId: 'client',
  clientSecret: 'secret',
  redirectUri: 'https://aera.example/oauth/callback',
  tokenUrl: 'https://accounts.zoho.com/oauth/v2/token',
  tokenUrls: ['https://accounts.zoho.eu/oauth/v2/token'],
  tokenRequest: 'form',
}

describe('generic OAuth routing primitives', () => {
  it('renders a Dataverse delegated scope from the validated environment value', () => {
    const oauth: OAuthPresetConfig = {
      client: 'dynamics365',
      authorize: { scopeTemplate: '{{environmentUrl}}/user_impersonation' },
    }

    expect(
      oauthAuthorizeScope(undefined, oauth, {
        environmentUrl: ' https://acme.crm.dynamics.com ',
      }),
    ).toBe('https://acme.crm.dynamics.com/user_impersonation')
  })

  it('fails closed when a dynamic scope cannot be fully resolved', () => {
    const oauth: OAuthPresetConfig = {
      client: 'dynamics365',
      authorize: { scopeTemplate: '{{environmentUrl}}/user_impersonation' },
    }

    expect(() => oauthAuthorizeScope(undefined, oauth, {})).toThrow(
      expect.objectContaining({ code: 'VALIDATION_FAILED' }),
    )
  })

  it('resolves a Zoho multi-DC token endpoint only through the server allowlist', () => {
    const oauth: OAuthPresetConfig = {
      client: 'zoho_crm',
      tokenEndpoint: { context: 'accountsServer', path: '/oauth/v2/token' },
    }

    expect(
      oauthTokenEndpoint(client, oauth, { accountsServer: 'https://accounts.zoho.eu' }),
    ).toBe('https://accounts.zoho.eu/oauth/v2/token')
    expect(() =>
      oauthTokenEndpoint(client, oauth, { accountsServer: 'https://evil.example' }),
    ).toThrow(expect.objectContaining({ code: 'PROVIDER_SCHEMA_CHANGED' }))
  })

  it('rejects callback token origins with path, query, credentials or non-HTTPS schemes', () => {
    const oauth: OAuthPresetConfig = {
      client: 'zoho_crm',
      tokenEndpoint: { context: 'accountsServer', path: '/oauth/v2/token' },
    }

    for (const accountsServer of [
      'https://accounts.zoho.eu/path',
      'https://accounts.zoho.eu/?dc=eu',
      'https://user@accounts.zoho.eu',
      'http://accounts.zoho.eu',
    ]) {
      expect(() => oauthTokenEndpoint(client, oauth, { accountsServer })).toThrow(
        expect.objectContaining({ code: 'PROVIDER_SCHEMA_CHANGED' }),
      )
    }
  })
})
