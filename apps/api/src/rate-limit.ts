/** Fixed-window limiter keyed by caller; enough to stop abusive tracking bursts. */
export class RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>()

  constructor(
    private readonly now: () => Date,
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys = 10_000,
  ) {}

  /** Keys may be attacker-chosen, so the map is bounded; new keys are refused when it is full. */
  allow(key: string): boolean {
    const t = this.now().getTime()
    const w = this.windows.get(key)
    if (!w && this.windows.size >= this.maxKeys) {
      for (const [k, v] of this.windows) if (t - v.start >= this.windowMs) this.windows.delete(k)
      if (this.windows.size >= this.maxKeys) return false
    }
    if (!w || t - w.start >= this.windowMs) {
      this.windows.set(key, { start: t, count: 1 })
      return true
    }
    w.count += 1
    return w.count <= this.limit
  }

  /** Whole seconds until the caller's current window ends (at least 1). */
  retryAfterSeconds(key: string): number {
    const w = this.windows.get(key)
    if (!w) return 1
    return Math.max(1, Math.ceil((w.start + this.windowMs - this.now().getTime()) / 1000))
  }
}
