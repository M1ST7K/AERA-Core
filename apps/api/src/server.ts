import { serve } from '@hono/node-server'
import { bootstrapDemoApi, bootstrapProductionApi } from './bootstrap'

const DEFAULT_ORIGINS = [
  'http://localhost:1420',
  'http://tauri.localhost',
  'https://tauri.localhost',
  'tauri://localhost',
]

const port = Number(process.env['AERA_API_PORT'] ?? 8787)
const corsOrigins = (process.env['AERA_API_CORS_ORIGINS'] ?? DEFAULT_ORIGINS.join(','))
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean)
const environment = process.env['AERA_ENV'] ?? 'local'
if (!['production', 'local', 'development', 'test'].includes(environment))
  throw new Error(`Unknown AERA_ENV "${environment}"; refusing to start with demo data`)
const production = environment === 'production'

let close: (() => Promise<void>) | undefined
let app

if (production) {
  const databaseUrl = process.env['DATABASE_URL']
  const credentialsKeyBase64 = process.env['AERA_CREDENTIALS_KEY']
  if (!databaseUrl) throw new Error('DATABASE_URL is required in production')
  if (!credentialsKeyBase64) throw new Error('AERA_CREDENTIALS_KEY is required in production')
  const ctx = await bootstrapProductionApi({
    databaseUrl,
    credentialsKeyBase64,
    corsOrigins,
  })
  app = ctx.app
  close = ctx.close
} else {
  const credentialsKeyBase64 = process.env['AERA_CREDENTIALS_KEY']
  const ctx = await bootstrapDemoApi({
    corsOrigins,
    ...(credentialsKeyBase64 ? { credentialsKeyBase64 } : {}),
  })
  app = ctx.app
}

const server = serve(
  { fetch: app.fetch, port, hostname: process.env['AERA_API_HOST'] ?? '127.0.0.1' },
  (info) => {
    console.warn(
      `[api] AERA API listening on http://${info.address}:${info.port}/v1 (${
        production ? 'production, no demo session' : 'demo workspace'
      })`,
    )
  },
)

async function shutdown() {
  server.close()
  if (close) await close()
}

process.once('SIGTERM', () => void shutdown())
process.once('SIGINT', () => void shutdown())
