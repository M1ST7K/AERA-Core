import { describe, expect, it } from 'vitest'
import {
  needsRefresh,
  oauthCredentials,
  readOAuthTokens,
  tokensFromResponse,
  usableOAuthTokens,
} from './index'

describe('OAuth provider variations', () => {
  const now = new Date('2026-10-15T10:00:00.000Z')

  it('accepts a nested access token with no refresh token or declared expiry', () => {
    const tokens = tokensFromResponse(
      { data: { access_token: 'long-lived-advertiser-token' } },
      now,
      undefined,
      {
        accessTokenPath: 'data.access_token',
        refreshTokenPath: false,
        expiresInPath: false,
      },
    )

    expect(tokens).toEqual({ accessToken: 'long-lived-advertiser-token' })
    expect(oauthCredentials(tokens)).toEqual({ accessToken: 'long-lived-advertiser-token' })
    expect(readOAuthTokens({ accessToken: 'long-lived-advertiser-token' })).toEqual(tokens)
    expect(needsRefresh(tokens, new Date('2036-10-15T10:00:00.000Z'))).toBe(false)
  })

  it('keeps standard OAuth token responses backward compatible', () => {
    const tokens = tokensFromResponse(
      { access_token: 'access', refresh_token: 'refresh', expires_in: 7200 },
      now,
    )
    expect(tokens).toEqual({
      accessToken: 'access',
      refreshToken: 'refresh',
      expiresAt: '2026-10-15T12:00:00.000Z',
    })
  })

  it('requires reconnect instead of trying to refresh a non-refreshable rejected token', async () => {
    let refreshCalls = 0
    await expect(
      usableOAuthTokens({
        key: 'workspace:connection',
        current: { accessToken: 'long-lived-token' },
        store: {
          load: async () => ({ accessToken: 'long-lived-token' }),
          save: async () => undefined,
        },
        now: () => now,
        rejected: 'long-lived-token',
        refresh: async () => {
          refreshCalls += 1
          return { accessToken: 'unexpected' }
        },
      }),
    ).rejects.toMatchObject({ code: 'AUTH_EXPIRED' })
    expect(refreshCalls).toBe(0)
  })
})
