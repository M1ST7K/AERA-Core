import { randomBytes } from 'node:crypto'

export type Session = { token: string; userId: string; expiresAt: number }

/**
 * Opaque server-side sessions. Tokens carry no claims; revocation is immediate.
 * Production swaps this for the identity provider session store (ADR-008).
 */
export class SessionStore {
  private readonly sessions = new Map<string, Session>()

  constructor(
    private readonly now: () => Date,
    private readonly ttlMs = 8 * 3_600_000,
  ) {}

  issue(userId: string): Session {
    const session = {
      token: randomBytes(32).toString('base64url'),
      userId,
      expiresAt: this.now().getTime() + this.ttlMs,
    }
    this.sessions.set(session.token, session)
    return session
  }

  resolve(token: string | undefined): Session | null {
    if (!token) return null
    const session = this.sessions.get(token)
    if (!session) return null
    if (session.expiresAt <= this.now().getTime()) {
      this.sessions.delete(token)
      return null
    }
    return session
  }

  revoke(token: string): void {
    this.sessions.delete(token)
  }
}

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
}
