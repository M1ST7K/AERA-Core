import { serve } from '@hono/node-server'
import { TelemetryRegistry } from '@aera/telemetry'
import { bootstrapDemoApi, bootstrapProductionApi } from './bootstrap'
import { loadApiConfig } from './config'

const config = loadApiConfig(process.env)
const telemetry = new TelemetryRegistry()

let close: (() => Promise<void>) | undefined
let app

if (config.mode === 'production') {
  const ctx = await bootstrapProductionApi(config.production, {
    ...(config.buildSha ? { buildSha: config.buildSha } : {}),
    telemetry,
    ...(config.telemetryToken ? { telemetryToken: config.telemetryToken } : {}),
  })
  app = ctx.app
  close = ctx.close
} else {
  const ctx = await bootstrapDemoApi({
    ...(config.buildSha ? { buildSha: config.buildSha } : {}),
    corsOrigins: config.corsOrigins,
    restEgress: config.restEgress,
    oauthRedirectUris: config.oauthRedirectUris,
    ...(config.credentialsKeyBase64 ? { credentialsKeyBase64: config.credentialsKeyBase64 } : {}),
    ...(config.hubSpotOAuth ? { hubSpotOAuth: config.hubSpotOAuth } : {}),
    ...(config.yandexDirectOAuth ? { yandexDirectOAuth: config.yandexDirectOAuth } : {}),
    telemetry,
    ...(config.telemetryToken ? { telemetryToken: config.telemetryToken } : {}),
  })
  app = ctx.app
}

const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  console.warn(
    `[api] AERA API listening on http://${info.address}:${info.port}/v1 (${
      config.mode === 'production' ? 'production, no demo session' : 'local demo workspace'
    })`,
  )
})

async function shutdown() {
  server.close()
  if (close) await close()
}

process.once('SIGTERM', () => void shutdown())
process.once('SIGINT', () => void shutdown())
