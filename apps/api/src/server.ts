import { serve } from '@hono/node-server'
import { bootstrapDemoApi, bootstrapProductionApi } from './bootstrap'
import { loadApiConfig } from './config'
import { configureTelegramExperience } from './telegram-experience'
import { configureTelegramBot } from './telegram'

const config = loadApiConfig(process.env)

let close: (() => Promise<void>) | undefined
let app

if (config.mode === 'production') {
  const ctx = await bootstrapProductionApi(config.production, {
    ...(config.buildSha ? { buildSha: config.buildSha } : {}),
    ...(config.telegram ? { telegram: config.telegram } : {}),
  })
  app = ctx.app
  close = ctx.close
} else {
  const ctx = await bootstrapDemoApi({
    ...(config.buildSha ? { buildSha: config.buildSha } : {}),
    corsOrigins: config.corsOrigins,
    restEgress: config.restEgress,
    ...(config.credentialsKeyBase64 ? { credentialsKeyBase64: config.credentialsKeyBase64 } : {}),
    ...(config.telegram ? { telegram: config.telegram } : {}),
  })
  app = ctx.app
}

const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  console.warn(
    `[api] AERA API listening on http://${info.address}:${info.port}/v1 (${
      config.mode === 'production' ? 'production, no demo session' : 'local demo workspace'
    })`,
  )
  if (config.telegram)
    void configureTelegramBot(config.telegram)
      .then(() => configureTelegramExperience(config.telegram!))
      .catch((error: unknown) =>
        console.error(
          '[telegram] configuration failed:',
          error instanceof Error ? error.message : error,
        ),
      )
})

async function shutdown() {
  server.close()
  if (close) await close()
}

process.once('SIGTERM', () => void shutdown())
process.once('SIGINT', () => void shutdown())
