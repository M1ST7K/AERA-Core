import type { Hono } from 'hono'
import { API_BUILD_VERSION } from './app'
import type { Env } from './http'

type ProbeStatus = 'ok' | 'not_ready'

type HealthProbe = {
  status: ProbeStatus
  check: 'live' | 'ready'
  version: string
  commitSha: string | null
  uptimeSeconds: number
  dependencies?: Record<string, 'ok' | 'error' | 'not_applicable'>
}

export function registerHealthRoutes(
  app: Hono<Env>,
  options: {
    now?: () => Date
    buildSha?: string
    readiness?: () => Promise<void>
  } = {},
): void {
  const now = options.now ?? (() => new Date())
  const startedAt = now()
  const base = () => ({
    version: API_BUILD_VERSION,
    commitSha: options.buildSha ?? null,
    uptimeSeconds: Math.max(0, Math.round((now().getTime() - startedAt.getTime()) / 1000)),
  })

  app.get('/health/live', (c) =>
    c.json<HealthProbe>({
      status: 'ok',
      check: 'live',
      ...base(),
    }),
  )

  app.get('/health/ready', async (c) => {
    if (!options.readiness) {
      return c.json<HealthProbe>({
        status: 'ok',
        check: 'ready',
        ...base(),
        dependencies: { database: 'not_applicable' },
      })
    }

    try {
      await options.readiness()
      return c.json<HealthProbe>({
        status: 'ok',
        check: 'ready',
        ...base(),
        dependencies: { database: 'ok' },
      })
    } catch {
      // Operational probes must not expose driver errors, SQL text, hostnames or credentials.
      return c.json<HealthProbe>(
        {
          status: 'not_ready',
          check: 'ready',
          ...base(),
          dependencies: { database: 'error' },
        },
        503,
      )
    }
  })
}
