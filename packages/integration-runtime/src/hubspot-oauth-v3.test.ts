import { describe, expect, it } from 'vitest'
import { oauthClientsFromEnv, oauthProviderSpec } from './registry'

const env = {
  HUBSPOT_CLIENT_ID: 'hs-client',
  HUBSPOT_CLIENT_SECRET: 'fixture-only',
  HUBSPOT_REDIRECT_URI: 'https://aera-platform.ru/api/connect/callback/hubspot',
}

describe('HubSpot Projects OAuth token endpoint', () => {
  it('uses the date-versioned OAuth endpoint for initial grants and refresh', () => {
    const client = oauthClientsFromEnv(env, { production: true }).hubspot
    expect(client).toMatchObject({
      clientId: 'hs-client',
      tokenRequest: 'form',
      tokenUrl: 'https://api.hubapi.com/oauth/2026-03/token',
    })
    expect(oauthProviderSpec('hubspot').authorizeUrl).toBe(
      'https://app.hubspot.com/oauth/authorize',
    )
    expect(oauthProviderSpec('hubspot').tokenUrl).not.toContain('/oauth/v1/')
  })

  it('does not configure a client with missing or partial secrets', () => {
    expect(oauthClientsFromEnv({}, { production: true }).hubspot).toBeUndefined()
    expect(() =>
      oauthClientsFromEnv({ HUBSPOT_CLIENT_ID: 'hs-client' }, { production: true }),
    ).toThrow('must be set together')
  })
})
