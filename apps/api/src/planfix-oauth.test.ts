import { describe, expect, it } from 'vitest'
import { compileOAuthPreset, presetById, type ApiPreset } from '@aera/connector-presets'
import { oauthClientsFromEnv, oauthProviderSpec } from '@aera/integration-runtime'
import {
  oauthAuthorizeScope,
  oauthTokenResponseValues,
  buildAuthorizationCodeRequest,
} from './oauth-generic'

describe('Planfix OAuth server contract (not live acceptance)', () => {
  const redirect = 'https://aera-platform.ru/api/connect/callback/planfix'

  it('configures one exact HTTPS redirect and Planfix-only global OAuth endpoints', () => {
    const provider = oauthProviderSpec('planfix')
    expect(provider).toMatchObject({
      prefix: 'PLANFIX',
      authorizeUrl: 'https://auth.planfix.com/oauth/authorize',
      tokenUrl: 'https://auth.planfix.com/oauth/token',
      tokenRequest: 'form',
      clientAuth: 'basic',
      pkce: true,
      needsPortal: false,
    })
    const clients = oauthClientsFromEnv(
      {
        PLANFIX_CLIENT_ID: 'aera-client',
        PLANFIX_CLIENT_SECRET: 'only-in-server-vault',
        PLANFIX_REDIRECT_URI: redirect,
      },
      { production: true },
    )
    expect(clients.planfix?.redirectUri).toBe(redirect)
    expect(clients.planfix?.tokenUrl).toBe('https://auth.planfix.com/oauth/token')
    expect(clients.planfix?.clientAuth).toBe('basic')
  })

  it('builds a confidential authorization-code token request with PKCE and no secret in body', () => {
    const client = oauthClientsFromEnv(
      {
        PLANFIX_CLIENT_ID: 'aera-client',
        PLANFIX_CLIENT_SECRET: 'vault-value',
        PLANFIX_REDIRECT_URI: redirect,
      },
      { production: true },
    ).planfix!
    const preset = presetById('planfix') as ApiPreset
    const request = buildAuthorizationCodeRequest(
      client,
      preset.oauth,
      'authorization-code',
      'server-only-verifier',
    )
    expect(request.params).toMatchObject({
      code: 'authorization-code',
      grant_type: 'authorization_code',
      redirect_uri: redirect,
      code_verifier: 'server-only-verifier',
    })
    expect(request.params).not.toHaveProperty('client_secret')
    expect(request.headers.authorization).toMatch(/^Basic /)
  })

  it('resolves OAuth account identity from token response instead of browser input', () => {
    const preset = presetById('planfix') as ApiPreset
    const scope = oauthAuthorizeScope(oauthProviderSpec('planfix').scope, preset.oauth, {})
    expect(scope).toBe('openid task_readonly contact_readonly')
    expect(
      oauthTokenResponseValues(preset.oauth, {
        account_url: 'https://aera.planfix.nl',
      }),
    ).toEqual({ account: 'https://aera.planfix.nl' })
    expect(compileOAuthPreset(preset, { account: '1' }).config.baseUrl).toBe(
      'https://1.planfix.ru/rest',
    )
  })
})
