import type { IncomingMessage, ServerResponse } from 'node:http'

type WorkerHealthOptions = {
  production: boolean
  commitSha: string | null
  startedAt: number
  now?: () => number
  readiness?: () => Promise<void>
}

function payload(
  options: WorkerHealthOptions,
  check: 'live' | 'ready',
  database?: 'ok' | 'error' | 'not_applicable',
) {
  return {
    status: database === 'error' ? ('not_ready' as const) : ('ok' as const),
    check,
    environment: options.production ? ('production' as const) : ('demo' as const),
    commitSha: options.commitSha,
    queue: 'persistent-sync-jobs' as const,
    uptimeSeconds: Math.max(
      0,
      Math.round(((options.now ?? Date.now)() - options.startedAt) / 1000),
    ),
    ...(database ? { dependencies: { database } } : {}),
  }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

export function createWorkerHealthHandler(options: WorkerHealthOptions) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'GET') {
      res.writeHead(405, { allow: 'GET' }).end()
      return
    }

    // Keep /health as a compatibility liveness alias; deploy/readiness gates must use /health/ready.
    if (req.url === '/health' || req.url === '/health/live') {
      json(res, 200, payload(options, 'live'))
      return
    }

    if (req.url !== '/health/ready') {
      res.writeHead(404).end()
      return
    }

    if (!options.readiness) {
      json(res, 200, payload(options, 'ready', 'not_applicable'))
      return
    }

    try {
      await options.readiness()
      json(res, 200, payload(options, 'ready', 'ok'))
    } catch {
      // Never expose SQL, hostnames, credentials or driver diagnostics from an unauthenticated probe.
      json(res, 503, payload(options, 'ready', 'error'))
    }
  }
}
