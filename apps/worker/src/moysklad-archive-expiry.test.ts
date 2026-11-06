import { describe, expect, it, vi } from 'vitest'
import { MoyskladArchiveExpiryPurger } from './moysklad-archive-expiry'

describe('MoySklad encrypted archive TTL cleanup', () => {
  it('passes a UTC wall-clock time to the durable store even when archive intake is disabled', async () => {
    const purgeExpired = vi.fn(async () => 2)
    const purger = new MoyskladArchiveExpiryPurger(
      { purgeExpired },
      () => new Date('2026-11-06T10:00:00.000Z'),
    )
    expect(await purger.tick()).toBe(2)
    expect(purgeExpired).toHaveBeenCalledExactlyOnceWith('2026-11-06T10:00:00.000Z')
    expect(await purger.tick()).toBe(2)
    expect(purgeExpired).toHaveBeenCalledTimes(2)
  })

  it('skips overlapping sweeps but retries after a failed attempt', async () => {
    let resolve!: (value: number) => void
    const purgeExpired = vi.fn(() => new Promise<number>((r) => { resolve = r }))
    const purger = new MoyskladArchiveExpiryPurger(
      { purgeExpired },
      () => new Date('2026-11-06T10:00:00.000Z'),
    )
    const started = purger.tick()
    expect(await purger.tick()).toBe(0)
    expect(purgeExpired).toHaveBeenCalledTimes(1)
    resolve(3)
    expect(await started).toBe(3)
    purgeExpired.mockRejectedValueOnce(new Error('temporary db failure'))
    await expect(purger.tick()).rejects.toThrow('temporary db failure')
    expect(purgeExpired).toHaveBeenCalledTimes(2)
    purgeExpired.mockResolvedValueOnce(1)
    expect(await purger.tick()).toBe(1)
  })
})
