import type { AppConfigDto } from '@aera/contracts/app-config'
import type { Hono } from 'hono'
import type { Env } from './http'

export function registerAppConfigRoute(app: Hono<Env>, config: AppConfigDto): void {
  app.get('/app-config', (c) => {
    c.header('cache-control', 'no-store, max-age=0')
    c.header('pragma', 'no-cache')
    return c.json<AppConfigDto>(config)
  })
}
