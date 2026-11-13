import type { AuthService } from '@aera/auth'
import type { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { bearer, HttpError, type Env } from './http'
import type { TeamTenantStore } from './team'

/**
 * Live updates for the cabinet: a Server-Sent Events stream per workspace member. Events only say
 * what changed («a chat got a message», «a call is ringing»); the page then reads the details
 * through the normal routes with the member's own permissions. In-process: one API instance.
 */

export type LiveEvent =
  | { type: 'inbox'; conversationId: string }
  | { type: 'call' }
  | { type: 'records'; collection: string }

type Listener = (event: LiveEvent) => void

const MAX_PER_WORKSPACE = 100
const MAX_TOTAL = 5000

export class LiveHub {
  private readonly listeners = new Map<string, Set<Listener>>()
  private total = 0

  /** null when the hub is full; the page then keeps polling. */
  subscribe(workspaceId: string, listener: Listener): (() => void) | null {
    const set = this.listeners.get(workspaceId) ?? new Set<Listener>()
    if (set.size >= MAX_PER_WORKSPACE || this.total >= MAX_TOTAL) return null
    set.add(listener)
    this.listeners.set(workspaceId, set)
    this.total += 1
    let active = true
    return () => {
      if (!active) return
      active = false
      set.delete(listener)
      this.total -= 1
      if (set.size === 0) this.listeners.delete(workspaceId)
    }
  }

  publish(workspaceId: string, event: LiveEvent): void {
    for (const listener of this.listeners.get(workspaceId) ?? []) {
      try {
        listener(event)
      } catch {
        // One broken stream must not stop the others.
      }
    }
  }

  count(workspaceId: string): number {
    return this.listeners.get(workspaceId)?.size ?? 0
  }
}

export function registerLiveRoutes(
  app: Hono<Env>,
  deps: {
    auth: AuthService
    store: TeamTenantStore
    hub: LiveHub
    heartbeatMs?: number
    /** A stream ends after this; the browser reconnects with a fresh token. */
    lifetimeMs?: number
  },
) {
  const heartbeatMs = deps.heartbeatMs ?? 25_000
  const lifetimeMs = deps.lifetimeMs ?? 10 * 60_000

  app.get('/workspaces/:workspaceId/live', async (c) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    const workspaceId = c.req.param('workspaceId') ?? ''
    const membership = (await deps.store.listMemberships(userId)).find(
      (item) => item.workspaceId === workspaceId && item.status === 'active',
    )
    if (!membership) throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    const queue: LiveEvent[] = []
    let wake: (() => void) | null = null
    const unsubscribe = deps.hub.subscribe(workspaceId, (event) => {
      // Many messages in a burst collapse: the page re-reads anyway.
      if (queue.length < 50) queue.push(event)
      wake?.()
    })
    if (!unsubscribe) throw new HttpError(503, 'LIVE_BUSY', 'errors.internal')
    c.header('Cache-Control', 'no-store')
    c.header('X-Accel-Buffering', 'no')
    return streamSSE(c, async (stream) => {
      const ends = Date.now() + lifetimeMs
      stream.onAbort(() => {
        unsubscribe()
        wake?.()
      })
      try {
        await stream.writeSSE({ event: 'ready', data: '{}', retry: 3000 })
        while (!stream.aborted && Date.now() < ends) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, Math.min(heartbeatMs, Math.max(0, ends - Date.now())))
            wake = () => {
              clearTimeout(timer)
              resolve()
            }
            if (queue.length) wake()
          })
          wake = null
          if (stream.aborted) break
          if (!queue.length) {
            await stream.write(': ping\n\n')
            continue
          }
          const batch = queue.splice(0)
          const seen = new Set<string>()
          for (const event of batch) {
            const data = JSON.stringify(event)
            if (seen.has(data)) continue
            seen.add(data)
            await stream.writeSSE({ event: event.type, data })
          }
        }
      } finally {
        unsubscribe()
      }
    })
  })
}
