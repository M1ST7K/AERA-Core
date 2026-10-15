import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  connections,
  createPgliteDb,
  syncJobs,
  trialGrants,
  workspaceMemberships,
  workspaceOnboarding,
  workspaces,
  type PgliteDb,
} from './index'

let db: PgliteDb
let close: () => Promise<void>
const at = '2026-10-11T17:30:00.000Z'

beforeEach(async () => {
  ;({ db, close } = await createPgliteDb())
})

afterEach(async () => {
  await close()
})

async function createOwnedWorkspace(id: string, granteeUserId: string) {
  await db.insert(workspaces).values({
    id,
    name: id,
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru-RU',
  })
  await db.insert(workspaceMemberships).values({
    id: `mem_${id}`,
    workspaceId: id,
    userId: granteeUserId,
    role: 'owner',
    status: 'active',
    joinedAt: at,
    createdAt: at,
  })
}

async function addConnection(
  workspaceId: string,
  id: string,
  kind: 'business' | 'auxiliary' = 'business',
) {
  await db.insert(connections).values({
    id,
    workspaceId,
    kind,
    position: kind === 'business' ? 1 : 100,
    providerKey: kind === 'business' ? 'mock-crm' : 'aera-tracking',
    providerVersion: '1',
    displayName: id,
    accountDescriptor: id,
    category: kind === 'business' ? 'crm' : 'web_analytics',
    capabilities: {},
    status: 'healthy',
    createdAt: at,
  })
}

async function finishSync(
  workspaceId: string,
  connectionId: string,
  jobId: string,
  recordsFetched: number,
) {
  await db.insert(syncJobs).values({
    id: jobId,
    workspaceId,
    connectionId,
    kind: 'initial',
    state: 'running',
    startedAt: at,
  })
  await db
    .update(syncJobs)
    .set({
      state: 'succeeded',
      recordsFetched,
      recordsNormalized: recordsFetched,
      finishedAt: at,
    })
    .where(eq(syncJobs.id, jobId))
}

describe('onboarding + TrialGrant authority', () => {
  it('creates server onboarding for an active owner and advances on a business connection', async () => {
    await createOwnedWorkspace('ws_a', 'user_a')
    let [onboarding] = await db
      .select()
      .from(workspaceOnboarding)
      .where(eq(workspaceOnboarding.workspaceId, 'ws_a'))
    expect(onboarding).toMatchObject({
      granteeUserId: 'user_a',
      stage: 'workspace_created',
      firstBusinessConnectionId: null,
    })

    await addConnection('ws_a', 'conn_a')
    ;[onboarding] = await db
      .select()
      .from(workspaceOnboarding)
      .where(eq(workspaceOnboarding.workspaceId, 'ws_a'))
    expect(onboarding).toMatchObject({
      stage: 'business_connection_connected',
      firstBusinessConnectionId: 'conn_a',
    })
  })

  it('does not grant a trial when a business sync returns no provider records', async () => {
    await createOwnedWorkspace('ws_empty', 'user_empty')
    await addConnection('ws_empty', 'conn_empty')
    await finishSync('ws_empty', 'conn_empty', 'job_empty', 0)

    const grants = await db
      .select()
      .from(trialGrants)
      .where(eq(trialGrants.granteeUserId, 'user_empty'))
    expect(grants).toHaveLength(0)
    const [onboarding] = await db
      .select()
      .from(workspaceOnboarding)
      .where(eq(workspaceOnboarding.workspaceId, 'ws_empty'))
    expect(onboarding?.stage).toBe('business_connection_connected')
  })

  it('does not grant a trial from an auxiliary source even when it receives records', async () => {
    await createOwnedWorkspace('ws_aux', 'user_aux')
    await addConnection('ws_aux', 'conn_aux', 'auxiliary')
    await finishSync('ws_aux', 'conn_aux', 'job_aux', 4)

    expect(
      await db.select().from(trialGrants).where(eq(trialGrants.granteeUserId, 'user_aux')),
    ).toHaveLength(0)
    const [onboarding] = await db
      .select()
      .from(workspaceOnboarding)
      .where(eq(workspaceOnboarding.workspaceId, 'ws_aux'))
    expect(onboarding?.stage).toBe('workspace_created')
  })

  it('grants exactly seven days after the first successful business data sync', async () => {
    await createOwnedWorkspace('ws_trial', 'user_trial')
    await addConnection('ws_trial', 'conn_trial')
    await finishSync('ws_trial', 'conn_trial', 'job_trial', 3)

    const [grant] = await db
      .select()
      .from(trialGrants)
      .where(eq(trialGrants.granteeUserId, 'user_trial'))
    expect(grant).toMatchObject({
      workspaceId: 'ws_trial',
      trigger: 'FIRST_INTEGRATION_ACTIVATED',
      sourceConnectionId: 'conn_trial',
      sourceSyncJobId: 'job_trial',
    })
    expect(new Date(grant!.expiresAt).getTime() - new Date(grant!.grantedAt).getTime()).toBe(
      7 * 24 * 60 * 60 * 1000,
    )

    const [onboarding] = await db
      .select()
      .from(workspaceOnboarding)
      .where(eq(workspaceOnboarding.workspaceId, 'ws_trial'))
    expect(onboarding).toMatchObject({
      stage: 'activated',
      activatedConnectionId: 'conn_trial',
      activatedSyncJobId: 'job_trial',
    })
  })

  it('is idempotent across repeated syncs and immutable after grant', async () => {
    await createOwnedWorkspace('ws_retry', 'user_retry')
    await addConnection('ws_retry', 'conn_retry')
    await finishSync('ws_retry', 'conn_retry', 'job_retry_1', 2)
    await finishSync('ws_retry', 'conn_retry', 'job_retry_2', 5)

    const grants = await db
      .select()
      .from(trialGrants)
      .where(eq(trialGrants.granteeUserId, 'user_retry'))
    expect(grants).toHaveLength(1)
    expect(grants[0]?.sourceSyncJobId).toBe('job_retry_1')
    await expect(
      db
        .update(trialGrants)
        .set({ expiresAt: '2026-12-01T00:00:00.000Z' })
        .where(eq(trialGrants.id, grants[0]!.id)),
    ).rejects.toThrow()
  })

  it('does not issue a second trial when the same grantee activates another workspace', async () => {
    await createOwnedWorkspace('ws_first', 'user_same')
    await addConnection('ws_first', 'conn_first')
    await finishSync('ws_first', 'conn_first', 'job_first', 1)

    await createOwnedWorkspace('ws_second', 'user_same')
    await addConnection('ws_second', 'conn_second')
    await finishSync('ws_second', 'conn_second', 'job_second', 1)

    const grants = await db
      .select()
      .from(trialGrants)
      .where(eq(trialGrants.granteeUserId, 'user_same'))
    expect(grants).toHaveLength(1)
    expect(grants[0]?.workspaceId).toBe('ws_first')

    const [secondOnboarding] = await db
      .select()
      .from(workspaceOnboarding)
      .where(eq(workspaceOnboarding.workspaceId, 'ws_second'))
    expect(secondOnboarding).toMatchObject({
      stage: 'activated',
      activatedConnectionId: 'conn_second',
      activatedSyncJobId: 'job_second',
    })
  })
})
