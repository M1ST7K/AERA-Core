import { describe, expect, it, vi } from 'vitest'
import { MVP_ENTITLEMENTS, type Workspace } from '@aera/domain'
import { MemoryTenantStore } from './repository'

const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)
const workspace = (id: string): Workspace => ({
  id, name: id, baseCurrency: 'RUB', timezone: 'UTC',
  locale: 'ru-RU', isDemo: false, entitlements: MVP_ENTITLEMENTS,
})

describe('provider-neutral distributed read cadence', () => {
  it('serializes the same credential across workspaces; different credentials are independent', async () => {
    vi.useFakeTimers()
    try {
      const store = new MemoryTenantStore()
      await store.createWorkspace(workspace('gate_a'))
      await store.createWorkspace(workspace('gate_b'))
      const a = await store.forWorkspace('gate_a')
      const b = await store.forWorkspace('gate_b')
      const events: string[] = []
      const first = a.withScopedProviderRequestGate(HASH_A, 1_100, async () => {
        events.push('first')
        return { status: 200 }
      })
      const second = b.withScopedProviderRequestGate(HASH_A, 1_100, async () => {
        events.push('second')
        return { status: 200 }
      })
      const unrelated = b.withScopedProviderRequestGate(HASH_B, 100, async () => {
        events.push('unrelated')
        return { status: 200 }
      })
      await vi.advanceTimersByTimeAsync(1)
      expect(events).toEqual(['first', 'unrelated'])
      await vi.advanceTimersByTimeAsync(1_099)
      expect(events).toEqual(['first', 'unrelated', 'second'])
      await vi.advanceTimersByTimeAsync(1_100)
      await expect(Promise.all([first, second, unrelated])).resolves.toEqual([
        { status: 200 }, { status: 200 }, { status: 200 },
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('preserves 429 cooldown under the same cross-tenant gate', async () => {
    vi.useFakeTimers()
    try {
      const store = new MemoryTenantStore()
      await store.createWorkspace(workspace('gate_c'))
      const repo = await store.forWorkspace('gate_c')
      const events: string[] = []
      const first = repo.withScopedProviderRequestGate(HASH_A, 1_100, async () => {
        events.push('429')
        return { status: 429 }
      })
      const second = repo.withScopedProviderRequestGate(HASH_A, 1_100, async () => {
        events.push('200')
        return { status: 200 }
      })
      await vi.advanceTimersByTimeAsync(61_099)
      expect(events).toEqual(['429'])
      await vi.advanceTimersByTimeAsync(1)
      expect(events).toEqual(['429', '200'])
      await vi.advanceTimersByTimeAsync(1_100)
      await Promise.all([first, second])
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects raw tokens and unreasonable intervals before touching the provider', async () => {
    const store = new MemoryTenantStore()
    await store.createWorkspace(workspace('gate_d'))
    const repo = await store.forWorkspace('gate_d')
    expect(() => repo.withScopedProviderRequestGate(
      'tbank-secret-token', 1_100, async () => ({ status: 200 }),
    )).toThrow()
    expect(() => repo.withScopedProviderRequestGate(
      HASH_A, 0, async () => ({ status: 200 }),
    )).toThrow()
  })
})
