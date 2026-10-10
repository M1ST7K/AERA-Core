import { describe, expect, it } from 'vitest'
import type { AuthUser, StoredSession } from '@aera/auth'
import { createPgliteDb, DrizzleAuthStore } from './index'
import { authSessions } from './schema'

const user: AuthUser = {
  id: 'usr_session_metadata_test',
  email: 'session-metadata@example.invalid',
  displayName: 'Session Metadata',
  createdAt: '2026-10-11T00:00:00.000Z',
  emailVerifiedAt: '2026-10-11T00:00:00.000Z',
  disabledAt: null,
}

function session(id: string): StoredSession {
  return {
    id,
    userId: user.id,
    accessHash: `access-${id}`,
    accessExpiresAt: '2026-10-11T01:00:00.000Z',
    refreshHash: `refresh-${id}`,
    previousRefreshHash: null,
    refreshExpiresAt: '2026-11-11T00:00:00.000Z',
    client: 'desktop/0.1.0',
    createdAt: '2026-10-11T00:00:00.000Z',
    lastUsedAt: '2026-10-11T00:00:00.000Z',
    revokedAt: null,
    revokedReason: null,
  }
}

describe('auth session metadata persistence', () => {
  it(
    'stores and hydrates display-only device metadata',
    async () => {
      const pg = await createPgliteDb()
      try {
        const store = new DrizzleAuthStore(pg.db)
        await store.ensureUser(user)
        await store.insertSession({
          ...session('ses_with_metadata'),
          deviceId: 'dev_test_123',
          userAgent: 'AERA Desktop Test/1.0',
        })

        const stored = await store.getSession('ses_with_metadata')
        expect(stored?.deviceId).toBe('dev_test_123')
        expect(stored?.userAgent).toBe('AERA Desktop Test/1.0')

        const listed = await store.listSessions(user.id)
        expect(listed).toHaveLength(1)
        expect(listed[0]?.deviceId).toBe('dev_test_123')
        expect(listed[0]?.userAgent).toBe('AERA Desktop Test/1.0')
      } finally {
        await pg.close()
      }
    },
    15_000,
  )

  it(
    'keeps pre-0013 sessions valid when no metadata row exists',
    async () => {
      const pg = await createPgliteDb()
      try {
        const store = new DrizzleAuthStore(pg.db)
        await store.ensureUser(user)
        await pg.db.insert(authSessions).values(session('ses_legacy'))

        const stored = await store.getSession('ses_legacy')
        expect(stored?.id).toBe('ses_legacy')
        expect(stored?.deviceId).toBeUndefined()
        expect(stored?.userAgent).toBeUndefined()
      } finally {
        await pg.close()
      }
    },
    15_000,
  )
})
