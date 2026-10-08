import { serve } from '@hono/node-server'
import { bootstrapDemoApi, bootstrapProductionApi } from './bootstrap'
import { loadApiConfig } from './config'
import { configureTelegramExperience } from './telegram-experience'
import { configureTelegramBot } from './telegram'
import { startTelegramPolling } from './telegram-polling'

const config = loadApiConfig(process.env)

let close: (() => Promise<void>) | undefined
let stopPolling: (() => Promise<void>) | undefined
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
      .then(() => {
        if (config.telegram?.updateMode !== 'polling' || !app) return
        const api = app
        stopPolling = startTelegramPolling({
          config: config.telegram,
          // Same route, same secret check, same handlers as a webhook delivery.
          dispatch: async (update, secret) => {
            await api.request('/v1/telegram/webhook', {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-telegram-bot-api-secret-token': secret,
              },
              body: JSON.stringify(update),
            })
          },
        })
      })
      .catch((error: unknown) =>
        console.error(
          '[telegram] configuration failed:',
          error instanceof Error ? error.message : error,
        ),
      )
})

async function shutdown() {
  server.close()
  if (stopPolling) await stopPolling()
  if (close) await close()
}

process.once('SIGTERM', () => void shutdown())
process.once('SIGINT', () => void shutdown())
