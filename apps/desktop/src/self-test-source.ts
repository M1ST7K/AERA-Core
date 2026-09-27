import type { ActivateRestSourceDto } from '@aera/contracts'
import { API_URL, api } from './api'

const SELF_TEST_PATH = '/self-test/orders'

export function selfTestSourceDraft(): ActivateRestSourceDto {
  return {
    displayName: 'AERA Self-Test',
    connection: {
      baseUrl: API_URL,
      auth: { kind: 'bearer' },
    },
    // The public self-test endpoint ignores Authorization, but the generic REST connector
    // intentionally requires an explicit auth scheme. Keep this synthetic token non-sensitive.
    secrets: { token: 'aera-self-test-public-fixture' },
    resources: [
      {
        key: 'orders',
        entityType: 'order',
        path: SELF_TEST_PATH,
        responseRoot: 'items',
        pagination: { kind: 'none' },
        pageSize: 50,
        idPath: 'id',
        createdAtPath: 'created_at',
        updatedAtPath: 'updated_at',
      },
    ],
    fieldMaps: {
      orders: {
        amount: { path: 'amount', unit: 'major' },
        currency: { path: 'currency' },
        status: { path: 'status' },
      },
    },
    statusMaps: {
      order: {
        created: 'created',
        committed: 'committed',
        completed: 'completed',
        cancelled: 'cancelled',
      },
    },
    links: [],
  }
}

export async function connectSelfTestSource(workspaceId: string) {
  const draft = selfTestSourceDraft()
  const tested = await api.testRestSource(workspaceId, {
    connection: draft.connection,
    secrets: draft.secrets,
    path: SELF_TEST_PATH,
  })
  if (!tested.reachable || tested.authAccepted === false)
    throw new Error(`Self-test source is unavailable: ${tested.code}`)

  const validation = await api.validateRestSource(workspaceId, draft)
  if (!validation.valid)
    throw new Error(
      `Self-test mapping is invalid: ${validation.issues
        .filter((issue) => issue.severity === 'error')
        .map((issue) => `${issue.resource}.${issue.field}:${issue.code}`)
        .join(', ')}`,
    )

  return api.activateRestSource(workspaceId, draft)
}
