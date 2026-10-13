import { describe, expect, it } from 'vitest'
import {
  createPgliteDb,
  investigationParticipants,
  investigations,
  workspaces,
} from './index'

async function seedWorkspace(db: Awaited<ReturnType<typeof createPgliteDb>>['db'], id: string) {
  await db.insert(workspaces).values({
    id,
    name: id,
    status: 'active',
    baseCurrency: 'RUB',
    timezone: 'UTC',
    locale: 'ru-RU',
    isDemo: false,
    maxBusinessConnections: 1,
    maxUsers: 5,
    maxLocations: 1,
    historyDays: 365,
    aiEnabled: false,
    advancedInsights: false,
    exportEnabled: false,
    expectedBusinessSources: 1,
  })
}

describe('Investigation persistence schema', () => {
  it('enforces workspace-scoped child references at the database boundary', async () => {
    const { db, close } = await createPgliteDb()
    try {
      await seedWorkspace(db, 'ws-a')
      await seedWorkspace(db, 'ws-b')
      await db.insert(investigations).values({
        id: 'inv-a',
        workspaceId: 'ws-a',
        title: 'Investigate revenue drop',
        ownerUserId: 'user-a',
        createdBy: 'user-a',
      })

      await expect(
        db.insert(investigationParticipants).values({
          workspaceId: 'ws-b',
          investigationId: 'inv-a',
          userId: 'user-b',
          addedBy: 'user-a',
        }),
      ).rejects.toThrow()

      await expect(
        db.insert(investigationParticipants).values({
          workspaceId: 'ws-a',
          investigationId: 'inv-a',
          userId: 'user-b',
          addedBy: 'user-a',
        }),
      ).resolves.toBeDefined()
    } finally {
      await close()
    }
  })

  it('enforces status timestamp invariants instead of trusting application code', async () => {
    const { db, close } = await createPgliteDb()
    try {
      await seedWorkspace(db, 'ws-status')

      await expect(
        db.insert(investigations).values({
          id: 'inv-bad-archived',
          workspaceId: 'ws-status',
          title: 'Invalid archived row',
          status: 'archived',
          ownerUserId: 'user-a',
          createdBy: 'user-a',
        }),
      ).rejects.toThrow()

      await expect(
        db.insert(investigations).values({
          id: 'inv-good-resolved',
          workspaceId: 'ws-status',
          title: 'Resolved row',
          status: 'resolved',
          ownerUserId: 'user-a',
          createdBy: 'user-a',
          resolvedAt: '2026-10-13T09:00:00.000Z',
        }),
      ).resolves.toBeDefined()
    } finally {
      await close()
    }
  })
})
