import { createServer } from 'node:http'
import { once } from 'node:events'
import { afterEach, describe, expect, it } from 'vitest'
import { createWorkerHealthHandler } from './health'

const servers: Array<ReturnType<typeof createServer>> = []

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          if (!server.listening) return resolve()
          server.close(() => resolve())
        }),
    ),
  )
})

async function listen(readiness?: () => Promise<void>) {
  const server = createServer(
    createWorkerHealthHandler({
      production: true,
      commitSha: 'a'.repeat(40),
      startedAt: 0,
      now: () => 10_000,
      ...(readiness ? { readiness } : {}),
    }),
  )
  servers.push(server)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('health test server has no TCP port')
  return `http://127.0.0.1:${address.port}`
}

describe('worker health probes', () => {
  it('keeps liveness healthy when the database readiness check fails', async () => {
    const base = await listen(async () => {
      throw new Error('postgres://secret:password@db.internal/aera')
    })

    const live = await fetch(`${base}/health/live`)
    expect(live.status).toBe(200)
    expect(await live.json()).toMatchObject({ status: 'ok', check: 'live' })

    const ready = await fetch(`${base}/health/ready`)
    expect(ready.status).toBe(503)
    const body = await ready.text()
    expect(body).toContain('"status":"not_ready"')
    expect(body).toContain('"database":"error"')
    expect(body).not.toContain('secret')
    expect(body).not.toContain('password')
    expect(body).not.toContain('db.internal')
  })

  it('reports readiness only after the dependency check succeeds', async () => {
    let probes = 0
    const base = await listen(async () => {
      probes += 1
    })

    const ready = await fetch(`${base}/health/ready`)
    expect(ready.status).toBe(200)
    expect(await ready.json()).toMatchObject({
      status: 'ok',
      check: 'ready',
      dependencies: { database: 'ok' },
      commitSha: 'a'.repeat(40),
    })
    expect(probes).toBe(1)
  })

  it('preserves /health as a liveness compatibility alias', async () => {
    const base = await listen()
    const response = await fetch(`${base}/health`)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ status: 'ok', check: 'live' })
  })
})
