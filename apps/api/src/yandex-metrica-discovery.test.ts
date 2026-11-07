import { describe, expect, it } from 'vitest'
import type { SafeRequest } from '@aera/connector-rest'
import {
  listYandexMetricaCounters,
  PendingYandexMetricaSelections,
  YANDEX_METRICA_SELECTION_TTL_MS,
} from './yandex-metrica-discovery'

const at = new Date('2026-11-08T12:00:00Z')

describe('Yandex Metrica post-OAuth counter selection', () => {
  it('uses the fixed API host and header-only token, returns only safe metadata', async () => {
    const requests: SafeRequest[] = []
    const counters = await listYandexMetricaCounters({
      accessToken: 'synthetic-metrica-access',
      policy: {} as never,
      transport: async (req) => {
        requests.push(req)
        return {
          status: 200,
          headers: {},
          bytes: 0,
          durationMs: 1,
          body: {
            rows: 2,
            counters: [
              { id: 12345, name: 'Storefront', site: 'store.example' },
              { id: 67890, name: 'Campaigns', site: 'campaigns.example' },
            ],
          },
        }
      },
    })
    expect(counters).toEqual([
      { id: '12345', name: 'Storefront', site: 'store.example' },
      { id: '67890', name: 'Campaigns', site: 'campaigns.example' },
    ])
    expect(requests).toHaveLength(1)
    expect(requests[0]?.url.hostname).toBe('api-metrika.yandex.net')
    expect(requests[0]?.url.pathname).toBe('/management/v1/counters')
    expect(requests[0]?.headers?.authorization).toBe('OAuth synthetic-metrica-access')
    expect(requests[0]?.url.href).not.toContain('synthetic-metrica-access')
  })

  it('does not release a foreign, expired or unknown counter selection', () => {
    const grants = new PendingYandexMetricaSelections()
    const grant = grants.create(
      {
        workspaceId: 'ws_a',
        userId: 'owner',
        credentials: { accessToken: 'private-token' },
        grantedScopes: ['metrika:read'],
        counters: [{ id: '12345', name: 'Storefront', site: 'store.example' }],
      },
      at,
    )
    expect(Date.parse(grant.expiresAt) - at.getTime()).toBe(YANDEX_METRICA_SELECTION_TTL_MS)
    expect(grant.selectionId).not.toContain('private')
    expect(grants.peek(grant.selectionId, 'attacker', at)).toBeNull()
    expect(grants.reserve(grant.selectionId, 'attacker', '12345', at)).toBeNull()
    expect(grants.reserve(grant.selectionId, 'owner', '99999', at)).toBeNull()
    expect(grants.reserve(grant.selectionId, 'owner', '12345', at)?.workspaceId).toBe('ws_a')
    expect(grants.reserve(grant.selectionId, 'owner', '12345', at)).toBeNull()
    expect(grants.release(grant.selectionId, 'owner')).toBe(true)
    expect(grants.reserve(grant.selectionId, 'owner', '12345', at)).not.toBeNull()
    expect(grants.commit(grant.selectionId, 'owner')).toBe(true)
    expect(grants.peek(grant.selectionId, 'owner', at)).toBeNull()

    const expired = grants.create(
      {
        workspaceId: 'ws_a',
        userId: 'owner',
        credentials: {},
        grantedScopes: [],
        counters: [{ id: '12345', name: 'Storefront', site: null }],
      },
      at,
    )
    expect(
      grants.peek(
        expired.selectionId,
        'owner',
        new Date(at.getTime() + YANDEX_METRICA_SELECTION_TTL_MS),
      ),
    ).toBeNull()
  })

  it('rejects duplicate, invalid or overflowing counter lists', async () => {
    for (const payload of [
      {
        rows: 2,
        counters: [
          { id: 1, name: 'One' },
          { id: 1, name: 'Two' },
        ],
      },
      { rows: 1, counters: [{ id: 0, name: 'Bad id' }] },
      { rows: 201, counters: [{ id: 1, name: 'Too many' }] },
      { rows: 1, counters: [{ id: 12, name: '' }] },
    ]) {
      await expect(
        listYandexMetricaCounters({
          accessToken: 'token',
          policy: {} as never,
          transport: async () => ({
            status: 200,
            headers: {},
            bytes: 0,
            durationMs: 1,
            body: payload,
          }),
        }),
      ).rejects.toThrow('METRICA_COUNTERS_INVALID')
    }
  })
})
