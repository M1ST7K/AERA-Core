import { describe, expect, it } from 'vitest'
import type { CredentialStore } from './contract'
import { ConnectorError, oauthCredentials, usableOAuthTokens, type OAuthTokens } from './index'

/**
 * Two processes (API and worker) sharing one vault entry. Each has its own in-memory singleflight,
 * modelled here by a distinct `key`, so only the store's `exclusive` lock can serialise them.
 */
describe('OAuth refresh across processes', () => {
  const now = new Date('2026-11-06T10:00:00.000Z')
  const expired: OAuthTokens = {
    accessToken: 'access-0',
    refreshToken: 'refresh-0',
    expiresAt: '2026-11-06T09:00:00.000Z',
  }

  function rotatingProvider() {
    const spent = new Set<string>()
    let issued = 0
    const calls: string[] = []
    const refresh = async (refreshToken: string): Promise<OAuthTokens> => {
      calls.push(refreshToken)
      await new Promise((resolve) => setTimeout(resolve, 5))
      // A rotating refresh token is single-use: the provider revokes the grant on reuse.
      if (spent.has(refreshToken)) throw new ConnectorError('VALIDATION_FAILED', 'invalid_grant')
      spent.add(refreshToken)
      issued += 1
      return {
        accessToken: `access-${issued}`,
        refreshToken: `refresh-${issued}`,
        expiresAt: '2026-11-06T11:00:00.000Z',
      }
    }
    return { refresh, calls }
  }

  function sharedVault(withLock: boolean) {
    let stored: Record<string, string> = oauthCredentials(expired)
    let tail: Promise<unknown> = Promise.resolve()
    const store: CredentialStore = {
      load: async () => ({ ...stored }),
      save: async (credentials) => {
        stored = { ...credentials }
      },
      ...(withLock
        ? {
            exclusive: <T>(fn: () => Promise<T>) => {
              const run = tail.then(fn, fn)
              tail = run.catch(() => undefined)
              return run
            },
          }
        : {}),
    }
    return { store, read: () => stored }
  }

  const refreshIn = (
    process: string,
    store: CredentialStore,
    refresh: (refreshToken: string) => Promise<OAuthTokens>,
  ) =>
    usableOAuthTokens({
      key: `${process}:workspace:connection`,
      current: expired,
      store,
      now: () => now,
      refresh,
    })

  it('spends a rotating refresh token once when API and worker refresh together', async () => {
    const provider = rotatingProvider()
    const vault = sharedVault(true)
    const [api, worker] = await Promise.all([
      refreshIn('api', vault.store, provider.refresh),
      refreshIn('worker', vault.store, provider.refresh),
    ])
    expect(provider.calls).toEqual(['refresh-0'])
    expect(api.accessToken).toBe('access-1')
    expect(worker.accessToken).toBe('access-1')
    expect(vault.read()['refreshToken']).toBe('refresh-1')
  })

  it('without the lock the second process loses the grant (the race this guards)', async () => {
    const provider = rotatingProvider()
    const vault = sharedVault(false)
    const results = await Promise.allSettled([
      refreshIn('api', vault.store, provider.refresh),
      refreshIn('worker', vault.store, provider.refresh),
    ])
    expect(provider.calls).toEqual(['refresh-0', 'refresh-0'])
    expect(results.some((r) => r.status === 'rejected')).toBe(true)
  })
})
