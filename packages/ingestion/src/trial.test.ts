import { describe, expect, it } from 'vitest'
import { MemoryTenantStore } from './repository'

const claim = (userId: string, workspaceId: string, startedAt: string) => ({
  id: `trial_${userId}_${workspaceId}`,
  userId,
  workspaceId,
  startedAt,
  endsAt: new Date(Date.parse(startedAt) + 7 * 24 * 60 * 60 * 1000).toISOString(),
  source: 'FIRST_INTEGRATION_ACTIVATED' as const,
  createdAt: startedAt,
})

describe('trial grants', () => {
  it('is idempotent for the same workspace', async () => {
    const store = new MemoryTenantStore()
    const input = claim('user_1', 'ws_1', '2026-09-29T10:00:00.000Z')

    const first = await store.claimTrialGrant(input)
    const second = await store.claimTrialGrant({ ...input, id: 'trial_duplicate' })

    expect(first.outcome).toBe('CREATED')
    expect(second.outcome).toBe('EXISTING_WORKSPACE')
    expect(second.grant.id).toBe(first.grant.id)
  })

  it('does not allow the same user to mint another trial by creating a new workspace', async () => {
    const store = new MemoryTenantStore()
    const first = await store.claimTrialGrant(
      claim('user_1', 'ws_1', '2026-09-29T10:00:00.000Z'),
    )
    const second = await store.claimTrialGrant(
      claim('user_1', 'ws_2', '2026-09-30T10:00:00.000Z'),
    )

    expect(first.outcome).toBe('CREATED')
    expect(second.outcome).toBe('USER_ALREADY_USED')
    expect(second.grant.workspaceId).toBe('ws_1')
  })

  it('allows different users to receive independent grants', async () => {
    const store = new MemoryTenantStore()
    const a = await store.claimTrialGrant(claim('user_a', 'ws_a', '2026-09-29T10:00:00.000Z'))
    const b = await store.claimTrialGrant(claim('user_b', 'ws_b', '2026-09-29T10:00:00.000Z'))

    expect(a.outcome).toBe('CREATED')
    expect(b.outcome).toBe('CREATED')
  })

  it('marks expiry once without rewriting the original end time', async () => {
    const store = new MemoryTenantStore()
    const first = await store.claimTrialGrant(
      claim('user_1', 'ws_1', '2026-09-29T10:00:00.000Z'),
    )

    expect(await store.markTrialEnded('ws_1', first.grant.endsAt)).toBe(true)
    expect(await store.markTrialEnded('ws_1', '2026-10-10T10:00:00.000Z')).toBe(false)
    expect((await store.getTrialGrantForWorkspace('ws_1'))?.endedAt).toBe(first.grant.endsAt)
  })
})
