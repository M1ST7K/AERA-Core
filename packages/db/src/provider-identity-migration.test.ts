import { MVP_ENTITLEMENTS } from '@aera/domain'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPgliteDb, DrizzleTenantStore } from './index'
import { connections } from './schema'

const NOW = '2026-11-07T12:00:00.000Z'
const row = (id: string, workspaceId: string, template: string, baseUrl: string, path: string) => ({
  id,
  workspaceId,
  kind: 'auxiliary' as const,
  position: 100,
  providerKey: 'rest-api',
  providerVersion: '1',
  displayName: id,
  accountDescriptor: baseUrl,
  category: 'analytics',
  capabilities: {},
  status: 'syncing' as const,
  createdAt: NOW,
  config: {
    template,
    baseUrl,
    resources: [{ path, key: 'data', entityType: 'marketing_performance' }],
  },
})

describe('migration 0081: active source identity for provider-specific paths and origins', () => {
  let pg: Awaited<ReturnType<typeof createPgliteDb>>
  beforeAll(async () => {
    pg = await createPgliteDb()
    const store = new DrizzleTenantStore(pg.db)
    for (const id of ['ws_identity_one', 'ws_identity_two'])
      await store.createWorkspace({
        id,
        name: id,
        baseCurrency: 'RUB',
        timezone: 'UTC',
        locale: 'ru',
        isDemo: false,
        entitlements: MVP_ENTITLEMENTS,
      })
  }, 60_000)
  afterAll(async () => {
    await pg?.close()
  })

  it('rejects concurrent GA4 same-property consent, but not another property/workspace or disconnected history', async () => {
    const shared = [
      'google-analytics',
      'https://analyticsdata.googleapis.com/v1beta',
      '/properties/123:runReport',
    ] as const
    const attempts = await Promise.allSettled([
      pg.db.insert(connections).values(row('ga4_first', 'ws_identity_one', ...shared)),
      pg.db.insert(connections).values(row('ga4_second', 'ws_identity_one', ...shared)),
    ])
    expect(attempts.filter((x) => x.status === 'fulfilled')).toHaveLength(1)
    expect(attempts.filter((x) => x.status === 'rejected')).toHaveLength(1)
    await pg.db
      .insert(connections)
      .values(
        row(
          'ga4_other_property',
          'ws_identity_one',
          'google-analytics',
          shared[1],
          '/properties/456:runReport',
        ),
      )
    await pg.db.insert(connections).values(row('ga4_other_workspace', 'ws_identity_two', ...shared))
    await pg.db
      .update(connections)
      .set({ status: 'disconnected' })
      .where(eq(connections.id, 'ga4_other_property'))
    await pg.db
      .insert(connections)
      .values(
        row(
          'ga4_reconnected',
          'ws_identity_one',
          'google-analytics',
          shared[1],
          '/properties/456:runReport',
        ),
      )
  })

  it('rejects same Shopify shop despite API version change, allows another shop', async () => {
    await pg.db
      .insert(connections)
      .values(
        row(
          'shop_one',
          'ws_identity_one',
          'shopify',
          'https://store.myshopify.com/admin/api/2026-10',
          '/graphql.json',
        ),
      )
    await expect(
      pg.db
        .insert(connections)
        .values(
          row(
            'shop_dup',
            'ws_identity_one',
            'shopify',
            'https://STORE.myshopify.com/admin/api/2026-11',
            '/graphql.json',
          ),
        ),
    ).rejects.toThrow()
    await pg.db
      .insert(connections)
      .values(
        row(
          'shop_two',
          'ws_identity_one',
          'shopify',
          'https://other.myshopify.com/admin/api/2026-10',
          '/graphql.json',
        ),
      )
  })

  it('keeps shared-host HubSpot accounts separate until provider account discovery exists', async () => {
    const a = row(
      'hub_one',
      'ws_identity_two',
      'hubspot',
      'https://api.hubapi.com',
      '/crm/v3/objects/deals',
    )
    const b = row(
      'hub_two',
      'ws_identity_two',
      'hubspot',
      'https://api.hubapi.com',
      '/crm/v3/objects/deals',
    )
    await pg.db.insert(connections).values(a)
    await pg.db.insert(connections).values(b)
    const existing = await pg.db.select().from(connections)
    expect(existing.some((x) => x.id === 'hub_one')).toBe(true)
    expect(existing.some((x) => x.id === 'hub_two')).toBe(true)
  })
})
