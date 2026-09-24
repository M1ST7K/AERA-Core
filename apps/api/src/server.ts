import { createPgliteDb, DrizzleTenantStore } from '@aera/db'
import { serve } from '@hono/node-server'
import { bootstrapDemoApi } from './bootstrap'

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
const credentialsKeyBase64 = process.env['AERA_CREDENTIALS_KEY']

// AERA_STORE=pglite runs the demo on an in-process PostgreSQL (PGlite) with real migrations.
const store =
  process.env['AERA_STORE'] === 'pglite'
    ? new DrizzleTenantStore((await createPgliteDb()).db)
    : undefined

const { app } = await bootstrapDemoApi({
  ...(store ? { store } : {}),
  corsOrigins,
  ...(credentialsKeyBase64 ? { credentialsKeyBase64 } : {}),
})

serve({ fetch: app.fetch, port, hostname: process.env['AERA_API_HOST'] ?? '127.0.0.1' }, (info) => {
  console.warn(
    `[api] AERA API listening on http://${info.address}:${info.port}/v1 (demo workspace provisioned)`,
  )
})
