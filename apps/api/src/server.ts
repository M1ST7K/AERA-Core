import { serve } from '@hono/node-server'
import type { AuthService, PasswordResetMailer } from '@aera/auth'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import { bootstrapDemoApi, bootstrapProductionApi } from './bootstrap'
import { loadApiConfig } from './config'
import { registerGoogleAnalyticsBrowserRoutes } from './google-analytics-browser'
import {
  ConsolePasswordResetMailer,
  ResendPasswordResetMailer,
  SmtpPasswordResetMailer,
} from './password-reset-email'
import { registerPasswordResetRoutes } from './password-reset'
import { loadRevenueControlPaymentProviderConfig } from './revenue-control-payment-config'
import { configureTelegramExperience } from './telegram-experience'
import { configureTelegramBot } from './telegram'
import { startTelegramPolling } from './telegram-polling'
import { loadYooKassaConfig } from './yookassa-config'

const config = loadApiConfig(process.env)

let close: (() => Promise<void>) | undefined
let stopPolling: (() => Promise<void>) | undefined
let app
let auth: AuthService
let runtime: IntegrationRuntime
let passwordResetMailer: PasswordResetMailer | undefined

if (config.mode === 'production') {
  const yookassa = loadYooKassaConfig(process.env)
  const revenuePayments = loadRevenueControlPaymentProviderConfig(process.env)
  const ctx = await bootstrapProductionApi(config.production, {
    ...(config.buildSha ? { buildSha: config.buildSha } : {}),
    ...(config.telegram ? { telegram: config.telegram } : {}),
    ...(config.oauth ? { oauth: config.oauth } : {}),
    // YooKassa is historical-only. Presence here keeps old webhook/reconciliation data readable;
    // bootstrapProductionApi explicitly disables its legacy checkout route.
    ...(yookassa ? { yookassa } : {}),
    ...(revenuePayments.tbank ? { tbank: revenuePayments.tbank } : {}),
    ...(revenuePayments.cloudPayments
      ? { cloudPayments: revenuePayments.cloudPayments }
      : {}),
  })
  app = ctx.app
  auth = ctx.auth
  runtime = ctx.runtime
  close = ctx.close
  const email = config.production.email
  passwordResetMailer =
    email?.provider === 'resend'
      ? new ResendPasswordResetMailer({
          apiKey: email.apiKey,
          from: email.from,
          baseUrl: email.verifyUrl,
        })
      : email?.provider === 'smtp'
        ? new SmtpPasswordResetMailer({
            host: email.host,
            port: email.port,
            username: email.username,
            password: email.password,
            from: email.from,
            baseUrl: email.verifyUrl,
          })
        : undefined
} else {
  const ctx = await bootstrapDemoApi({
    ...(config.buildSha ? { buildSha: config.buildSha } : {}),
    corsOrigins: config.corsOrigins,
    restEgress: config.restEgress,
    ...(config.credentialsKeyBase64 ? { credentialsKeyBase64: config.credentialsKeyBase64 } : {}),
    ...(config.telegram ? { telegram: config.telegram } : {}),
    ...(config.oauth ? { oauth: config.oauth } : {}),
  })
  app = ctx.app
  auth = ctx.auth
  runtime = ctx.runtime
  passwordResetMailer = new ConsolePasswordResetMailer('http://localhost:3000')
}

registerPasswordResetRoutes(app, {
  auth,
  ...(passwordResetMailer ? { mailer: passwordResetMailer } : {}),
})
registerGoogleAnalyticsBrowserRoutes(app, {
  auth,
  runtime,
  ...(config.oauth ? { oauth: config.oauth } : {}),
  trace: (event) => console.warn('[ga4-oauth]', JSON.stringify(event)),
})

async function retryTelegramSetup(
  label: string,
  task: () => Promise<unknown>,
  attempts = 5,
): Promise<void> {
  let lastError: unknown
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await task()
      if (attempt > 1) console.warn(`[telegram] ${label} setup recovered on attempt ${attempt}`)
      return
    } catch (error) {
      lastError = error
      if (attempt < attempts)
        await new Promise((resolve) => setTimeout(resolve, Math.min(attempt * 1_500, 6_000)))
    }
  }
  throw lastError
}

const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  console.warn(
    `[api] AERA API listening on http://${info.address}:${info.port}/v1 (${
      config.mode === 'production' ? 'production, no demo session' : 'local demo workspace'
    })`,
  )
  if (config.telegram) {
    const telegram = config.telegram
    void (async () => {
      try {
        await retryTelegramSetup('base', () => configureTelegramBot(telegram))
      } catch (error) {
        console.error(
          '[telegram] base configuration failed after retries:',
          error instanceof Error ? error.message : error,
        )
      }

      try {
        await retryTelegramSetup('experience', () => configureTelegramExperience(telegram))
      } catch (error) {
        console.error(
          '[telegram] experience configuration failed after retries:',
          error instanceof Error ? error.message : error,
        )
      }

      if (telegram.updateMode !== 'polling' || !app) return
      const api = app
      stopPolling = startTelegramPolling({
        config: telegram,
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
    })().catch((error: unknown) =>
      console.error('[telegram] startup failed:', error instanceof Error ? error.message : error),
    )
  }
})

async function shutdown() {
  server.close()
  if (stopPolling) await stopPolling()
  if (close) await close()
}

process.once('SIGTERM', () => void shutdown())
process.once('SIGINT', () => void shutdown())
