import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import { registerHealthRoutes } from './health'
import type { Env } from './http'

describe('operational health probes', () => {
  it('keeps liveness and readiness distinct on the demo composition', async () => {
    const boot = await bootstrapDemoApi({
      now: () => new Date('2026-10-05T14:00:00.000Z'),
      scrypt: { N: 2 ** 10, r: 8, p: 1 },
    })

    const live = await boot.app.request('/v1/health/live')
    expect(live.status).toBe(200)
    expect(await live.json()).toMatchObject({
      status: 'ok',
      check: 'live',
    })

    const ready = await boot.app.request('/v1/health/ready')
    expect(ready.status).toBe(200)
    expect(await ready.json()).toMatchObject({
      status: 'ok',
      check: 'ready',
      dependencies: { database: 'not_applicable' },
    })
  })

  it('returns 503 from readiness without leaking the dependency error', async () => {
    const app = new Hono<Env>().basePath('/v1')
    registerHealthRoutes(app, {
      readiness: async () => {
        throw new Error('postgres://secret-user:secret-password@db.internal/aera')
      },
    })

    const response = await app.request('/v1/health/ready')
    expect(response.status).toBe(503)
    const body = await response.text()
    expect(body).toContain('"status":"not_ready"')
    expect(body).toContain('"database":"error"')
    expect(body).not.toContain('secret-user')
    expect(body).not.toContain('secret-password')
    expect(body).not.toContain('db.internal')
  })

  it('liveness remains healthy even when readiness fails', async () => {
    const app = new Hono<Env>().basePath('/v1')
    registerHealthRoutes(app, {
      readiness: async () => {
        throw new Error('database unavailable')
      },
    })

    expect((await app.request('/v1/health/live')).status).toBe(200)
    expect((await app.request('/v1/health/ready')).status).toBe(503)
  })
})
