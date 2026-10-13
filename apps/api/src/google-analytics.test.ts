import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { JsonResponse, SafeRequest } from '@aera/connector-rest'
import { listGoogleAnalyticsProperties } from './google-analytics'

const response = (body: unknown, status = 200): JsonResponse => ({
  status,
  body,
  headers: {},
  bytes: JSON.stringify(body).length,
  durationMs: 1,
})

test('lists, normalizes, de-duplicates and sorts GA4 properties without exposing credentials', async () => {
  const requests: SafeRequest[] = []
  const pages = [
    response({
      accountSummaries: [
        {
          account: 'accounts/20',
          displayName: 'Zulu account',
          propertySummaries: [
            { property: 'properties/300', displayName: 'Store', propertyType: 'PROPERTY_TYPE_ORDINARY' },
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

  assert.deepEqual(properties, [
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
  assert.equal(requests.length, 2)
  assert.equal(requests[0]!.url.origin, 'https://analyticsadmin.googleapis.com')
  assert.equal(requests[0]!.url.pathname, '/v1beta/accountSummaries')
  assert.equal(requests[0]!.url.searchParams.get('pageSize'), '200')
  assert.equal(requests[1]!.url.searchParams.get('pageToken'), 'next')
  assert.equal(requests[0]!.headers.authorization, 'Bearer server-secret-access-token')
  assert.equal(JSON.stringify(properties).includes('server-secret-access-token'), false)
})

test('fails closed when Google does not return a successful discovery response', async () => {
  await assert.rejects(
    () =>
      listGoogleAnalyticsProperties({
        accessToken: 'token',
        policy: { allowlist: [] },
        transport: async () => response({ error: 'nope' }, 403),
      }),
    /GOOGLE_ANALYTICS_DISCOVERY_FAILED/,
  )
})
