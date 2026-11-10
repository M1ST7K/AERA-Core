import { describe, expect, it, vi } from 'vitest'
import { MVP_ENTITLEMENTS, type Workspace } from '@aera/domain'
import { MemoryTenantStore } from './repository'

const BASE = 'app11111111111111'
const OTHER_BASE = 'app22222222222222'
const workspace = (id: string): Workspace => ({
  id, name: id, baseCurrency: 'RUB', timezone: 'UTC',
  locale: 'ru-RU', isDemo: false, entitlements: MVP_ENTITLEMENTS,
})

describe('Airtable provider-wide request budget', () => {
  it('serializes the same physical base even across workspace repositories', async () => {
    vi.useFakeTimers()
    try {
      const store = new MemoryTenantStore()
      await store.createWorkspace(workspace('ws_rate_a'))
      await store.createWorkspace(workspace('ws_rate_b'))
      const a = await store.forWorkspace('ws_rate_a')
      const b = await store.forWorkspace('ws_rate_b')
      const events: string[] = []
      const first = a.withAirtableRequestGate(BASE, async () => {
        events.push('a')
        return { status: 200 }
      })
      const second = b.withAirtableRequestGate(BASE, async () => {
        events.push('b')
        return { status: 200 }
      })
      await vi.advanceTimersByTimeAsync(229)
      expect(events).toEqual(['a'])
      await vi.advanceTimersByTimeAsync(1)
      expect(events).toEqual(['a', 'b'])
      await vi.advanceTimersByTimeAsync(230)
      await expect(Promise.all([first, second])).resolves.toEqual([
        { status: 200 }, { status: 200 },
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not serialize distinct Airtable bases as one global lock', async () => {
    vi.useFakeTimers()
    try {
      const store = new MemoryTenantStore()
      await store.createWorkspace(workspace('ws_rate_other'))
      const repo = await store.forWorkspace('ws_rate_other')
      const events: string[] = []
      const first = repo.withAirtableRequestGate(BASE, async () => {
        events.push('base-a')
        return { status: 200 }
      })
      const second = repo.withAirtableRequestGate(OTHER_BASE, async () => {
        events.push('base-b')
        return { status: 200 }
      })
      await vi.advanceTimersByTimeAsync(1)
      expect(events).toEqual(['base-a', 'base-b'])
      await vi.advanceTimersByTimeAsync(230)
      await Promise.all([first, second])
    } finally {
      vi.useRealTimers()
    }
  })

  it('retains the same-base lock through the 30-second Airtable 429 cooldown', async () => {
    vi.useFakeTimers()
    try {
      const store = new MemoryTenantStore()
      await store.createWorkspace(workspace('ws_rate_backoff'))
      const repo = await store.forWorkspace('ws_rate_backoff')
      const events: string[] = []
      const first = repo.withAirtableRequestGate(BASE, async () => {
        events.push('rate-limited')
        return { status: 429 }
      })
      const second = repo.withAirtableRequestGate(BASE, async () => {
        events.push('retry')
        return { status: 200 }
      })
      await vi.advanceTimersByTimeAsync(30_229)
      expect(events).toEqual(['rate-limited'])
      await vi.advanceTimersByTimeAsync(1)
      expect(events).toEqual(['rate-limited', 'retry'])
      await vi.advanceTimersByTimeAsync(230)
      await expect(Promise.all([first, second])).resolves.toEqual([
        { status: 429 }, { status: 200 },
      ])
    } finally {
      vi.useRealTimers()
    }
  })
})
