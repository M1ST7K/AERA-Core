import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { registerAppConfigRoute } from './app-config'
import type { Env } from './http'

describe('GET /app-config', () => {
  it('returns only the Blueprint Desktop compatibility fields and disables caching', async () => {
    const app = new Hono<Env>().basePath('/v1')
    registerAppConfigRoute(app, {
      minimumDesktopVersion: '0.2.0',
      latestDesktopVersion: '0.4.1',
      maintenance: true,
    })

    const response = await app.request('/v1/app-config')
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toContain('no-store')
    expect(response.headers.get('pragma')).toBe('no-cache')
    expect(await response.json()).toEqual({
      minimumDesktopVersion: '0.2.0',
      latestDesktopVersion: '0.4.1',
      maintenance: true,
    })
  })
})
