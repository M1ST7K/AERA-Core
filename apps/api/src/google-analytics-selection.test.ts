import { describe, expect, it } from 'vitest'
import {
  GOOGLE_ANALYTICS_SELECTION_TTL_MS,
  PendingGoogleAnalyticsSelections,
} from './oauth'

const at = new Date('2026-10-13T10:00:00.000Z')

function grant() {
  return {
    workspaceId: 'ws_1',
    userId: 'user_1',
    values: { currency: 'RUB' },
    credentials: { accessToken: 'access', refreshToken: 'refresh', expiresAt: 'x' },
    properties: [
      {
        accountId: '10',
        accountName: 'Account',
        propertyId: '111',
        propertyName: 'Website',
        propertyType: null,
      },
    ],
  }
}

describe('Google Analytics selection reservation lifecycle', () => {
  it('releases a failed activation reservation so the same selection can be retried', () => {
    const selections = new PendingGoogleAnalyticsSelections()
    const created = selections.create(grant(), at)

    expect(selections.reserve(created.selectionId, 'user_1', '111', at)?.workspaceId).toBe('ws_1')
    expect(selections.reserve(created.selectionId, 'user_1', '111', at)).toBeNull()
    expect(selections.release(created.selectionId, 'user_1')).toBe(true)

    expect(selections.reserve(created.selectionId, 'user_1', '111', at)?.workspaceId).toBe('ws_1')
    expect(selections.commit(created.selectionId, 'user_1')).toBe(true)
    expect(selections.peek(created.selectionId, 'user_1', at)).toBeNull()
  })

  it('cannot be reserved by another user, for another property, or after expiry', () => {
    const selections = new PendingGoogleAnalyticsSelections()
    const created = selections.create(grant(), at)

    expect(selections.reserve(created.selectionId, 'user_2', '111', at)).toBeNull()
    expect(selections.reserve(created.selectionId, 'user_1', '999', at)).toBeNull()
    expect(
      selections.reserve(
        created.selectionId,
        'user_1',
        '111',
        new Date(at.getTime() + GOOGLE_ANALYTICS_SELECTION_TTL_MS),
      ),
    ).toBeNull()
  })
})
