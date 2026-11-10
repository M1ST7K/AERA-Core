import { describe, expect, it, vi } from 'vitest'
import { parseRestConfig } from '@aera/connector-rest'
import type { Connection } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import { replaceAirtableGrantCredentials } from './sources'

const grantId = 'ag_11111111-1111-4111-8111-111111111111'

const validConfig = {
  template: 'airtable',
  oauthGrantId: grantId,
  baseUrl: 'https://api.airtable.com/v0',
  auth: { kind: 'oauth2', client: 'airtable' },
  staticHeaders: {},
  resources: [
    {
      key: 'records',
      entityType: 'customer',
      path: '/app11111111111111/tbl11111111111111',
      query: { returnFieldsByFieldId: 'true' },
      responseRoot: 'records',
      pagination: {
        kind: 'cursor',
        cursorParam: 'offset',
        nextCursorPath: 'offset',
        sizeParam: 'pageSize',
      },
      pageSize: 100,
      idPath: 'id',
      createdAtPath: 'createdTime',
    },
  ],
}

const member = (id: string, config: Record<string, unknown>) =>
  ({
    id,
    workspaceId: 'ws_airtable_preflight',
    providerKey: 'rest-api',
    health: { status: 'healthy' },
    config,
  }) as unknown as Connection

describe('Airtable all-member reauthorization preflight', () => {
  it('never writes a new shared token when one sibling has an invalid REST config', async () => {
    expect(parseRestConfig(validConfig).ok).toBe(true)
    const good = member('conn_ok', validConfig)
    const broken = member('conn_broken', {
      ...validConfig,
      resources: [{ ...validConfig.resources[0], pagination: { kind: 'unrecognized' } }],
    })
    expect(parseRestConfig(broken.config).ok).toBe(false)

    const save = vi.fn()
    const credentialStore = vi.fn(() => ({ save }))
    const bindConnector = vi.fn()
    const runtime = { credentialStore, bindConnector } as unknown as IntegrationRuntime
    const withCredentialLock = vi.fn(async (_key: string, fn: () => Promise<unknown>) => fn())
    const repo = {
      workspaceId: 'ws_airtable_preflight',
      listConnections: vi.fn(async () => [broken, good]),
      listSyncJobs: vi.fn(async () => []),
      withCredentialLock,
    } as unknown as WorkspaceRepository

    await expect(
      replaceAirtableGrantCredentials(
        repo,
        { runtime, restEgress: {} as never, now: () => new Date() },
        good,
        [broken.id, good.id],
        { accessToken: 'SYNTHETIC-new-token', refreshToken: 'SYNTHETIC-new-refresh' },
        'owner',
      ),
    ).rejects.toMatchObject({ code: 'SOURCE_GROUP_RECONNECT_REQUIRED' })

    expect(withCredentialLock).toHaveBeenCalledOnce()
    expect(credentialStore).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    expect(bindConnector).not.toHaveBeenCalled()
    // No audit, queue or vault writes are reachable before ALL siblings validate.
  })
})
