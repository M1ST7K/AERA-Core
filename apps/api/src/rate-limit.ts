/** Fixed-window limiter keyed by caller; enough to stop abusive tracking bursts. */
export class RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>()

  constructor(
    private readonly now: () => Date,
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys = 10_000,
  ) {}

  /** Keys may be attacker-chosen, so the map is bounded; expired then oldest keys are evicted. */
  allow(key: string): boolean {
    const t = this.now().getTime()
    const w = this.windows.get(key)
    if (!w && this.windows.size >= this.maxKeys) {
      for (const [k, v] of this.windows) if (t - v.start >= this.windowMs) this.windows.delete(k)
      while (this.windows.size >= this.maxKeys) {
        const oldest = this.windows.keys().next().value
        if (oldest === undefined) break
        this.windows.delete(oldest)
      }
    }
    if (!w || t - w.start >= this.windowMs) {
      this.windows.delete(key)
      this.windows.set(key, { start: t, count: 1 })
      return true
    }
    w.count += 1
    return w.count <= this.limit
  }
}
