import { createServer } from 'node:http'
import { MemoryTenantStore } from '@aera/ingestion'
import {
  DEMO_WORKSPACE_ID,
  IntegrationRuntime,
  provisionDemoWorkspace,
} from '@aera/integration-runtime'
import { JobQueue } from './queue'
import { scheduleSyncs, syncHandlers, Worker } from './worker'

const SYNC_INTERVAL_MS = Number(process.env['AERA_SYNC_INTERVAL_MS'] ?? 5 * 60_000)
const TICK_MS = 2_000
const port = Number(process.env['AERA_WORKER_PORT'] ?? 8788)

const runtime = new IntegrationRuntime({ store: new MemoryTenantStore() })
await provisionDemoWorkspace(runtime, { now: new Date() })
const queue = new JobQueue(() => Date.now())
const worker = new Worker(queue, syncHandlers(runtime))
const startedAt = Date.now()

setInterval(
  () => void scheduleSyncs(queue, runtime.store, [DEMO_WORKSPACE_ID], Date.now(), SYNC_INTERVAL_MS),
  30_000,
)
setInterval(() => void worker.tick(), TICK_MS)

createServer((req, res) => {
  if (req.url !== '/health') {
    res.writeHead(404).end()
    return
  }
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(
    JSON.stringify({
      status: 'ok',
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      jobs: queue.stats(),
    }),
  )
}).listen(port, '127.0.0.1', () =>
  console.warn(`[worker] health on http://127.0.0.1:${port}/health`),
)
