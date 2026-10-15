import type { JsonResponse, SafeRequest } from '@aera/connector-rest'
import { expect, it } from 'vitest'
import { listGoogleAnalyticsProperties } from './google-analytics'

const response = (body: unknown, status = 200): JsonResponse => ({
  status,
  body,
  headers: {},
  bytes: JSON.stringify(body).length,
  durationMs: 1,
})

it('lists, normalizes, keeps the first duplicate and sorts GA4 properties without credentials', async () => {
  const requests: SafeRequest[] = []
  const pages = [
    response({
      accountSummaries: [
        {
          account: 'accounts/20',
          displayName: 'Zulu account',
          propertySummaries: [
            {
              property: 'properties/300',
              displayName: 'Store',
              propertyType: 'PROPERTY_TYPE_ORDINARY',
            },
          ],
        },
      ],
      nextPageToken: 'next',
    }),
    response({
      accountSummaries: [
        {
          account: 'accounts/10',
          displayName: 'Alpha account',
          propertySummaries: [
            { property: 'properties/200', displayName: 'Website' },
            { property: 'properties/300', displayName: 'Duplicate should lose' },
            { property: 'properties/not-a-number', displayName: 'Invalid' },
          ],
        },
      ],
    }),
  ]
  const transport = async (request: SafeRequest) => {
    requests.push(request)
    return pages.shift()!
  }

  const properties = await listGoogleAnalyticsProperties({
    accessToken: 'server-secret-access-token',
    policy: { allowlist: [] },
    transport,
  })

  expect(properties).toEqual([
    {
      accountId: '10',
      accountName: 'Alpha account',
      propertyId: '200',
      propertyName: 'Website',
      propertyType: null,
    },
    {
      accountId: '20',
      accountName: 'Zulu account',
      propertyId: '300',
      propertyName: 'Store',
      propertyType: 'PROPERTY_TYPE_ORDINARY',
    },
  ])
  expect(requests).toHaveLength(2)
  expect(requests[0]!.url.origin).toBe('https://analyticsadmin.googleapis.com')
  expect(requests[0]!.url.pathname).toBe('/v1beta/accountSummaries')
  expect(requests[0]!.url.searchParams.get('pageSize')).toBe('200')
  expect(requests[1]!.url.searchParams.get('pageToken')).toBe('next')
  expect(requests[0]!.headers.authorization).toBe('Bearer server-secret-access-token')
  expect(JSON.stringify(properties)).not.toContain('server-secret-access-token')
})

it('fails closed when Google does not return a successful discovery response', async () => {
  await expect(
    listGoogleAnalyticsProperties({
      accessToken: 'token',
      policy: { allowlist: [] },
      transport: async () => response({ error: 'nope' }, 403),
    }),
  ).rejects.toThrow(/GOOGLE_ANALYTICS_DISCOVERY_FAILED/)
})
