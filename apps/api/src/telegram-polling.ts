import type { TelegramRuntimeConfig } from './telegram'

/**
 * Long-polling delivery for hosts that Telegram cannot reach (inbound connections time out).
 * Updates are fetched with outgoing `getUpdates` calls and replayed through the same
 * `/v1/telegram/webhook` route, so the secret check and every handler stay identical.
 */

export const POLL_TIMEOUT_SECONDS = 50
const ALLOWED_UPDATES = ['message', 'callback_query']

type Update = { update_id: number } & Record<string, unknown>

export type TelegramCall = <T>(method: string, payload: Record<string, unknown>) => Promise<T>

export type PollingOptions = {
  config: Pick<TelegramRuntimeConfig, 'botToken' | 'webhookSecret'>
  /** Delivers one update to the webhook route; resolves when it has been handled. */
  dispatch: (update: Update, secret: string) => Promise<void>
  call?: TelegramCall
  /** Delay after a failed poll, so an outage does not become a tight loop. */
  retryDelayMs?: number
  log?: (message: string) => void
}

export function telegramCall(token: string): TelegramCall {
  return async <T>(method: string, payload: Record<string, unknown>) => {
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      // Long enough for a long poll, short enough to notice a dead connection.
      signal: AbortSignal.timeout((POLL_TIMEOUT_SECONDS + 15) * 1000),
    })
    const body = (await response.json().catch(() => null)) as {
      ok?: boolean
      result?: T
      description?: string
    } | null
    if (!response.ok || !body?.ok)
      throw new Error(`Telegram ${method}: ${body?.description ?? response.status}`)
    return body.result as T
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Starts polling and returns a function that stops it after the current request. */
export function startTelegramPolling(options: PollingOptions): () => Promise<void> {
  const call = options.call ?? telegramCall(options.config.botToken)
  const retryDelayMs = options.retryDelayMs ?? 5_000
  const log = options.log ?? ((message: string) => console.warn(`[telegram] ${message}`))
  let running = true
  let offset: number | undefined

  const loop = (async () => {
    // getUpdates is refused while a webhook is set. Pending updates are kept, not dropped.
    try {
      await call('deleteWebhook', { drop_pending_updates: false })
    } catch (error) {
      log(`deleteWebhook failed: ${error instanceof Error ? error.message : 'unknown'}`)
    }
    log('long polling started')
    while (running) {
      let updates: Update[]
      try {
        updates = await call<Update[]>('getUpdates', {
          timeout: POLL_TIMEOUT_SECONDS,
          allowed_updates: ALLOWED_UPDATES,
          ...(offset !== undefined ? { offset } : {}),
        })
      } catch (error) {
        log(`getUpdates failed: ${error instanceof Error ? error.message : 'unknown'}`)
        if (running) await sleep(retryDelayMs)
        continue
      }
      for (const update of updates) {
        // Confirm before handling: a handler that keeps failing must not block later updates.
        offset = update.update_id + 1
        try {
          await options.dispatch(update, options.config.webhookSecret)
        } catch (error) {
          log(
            `update ${update.update_id} failed: ${error instanceof Error ? error.message : 'unknown'}`,
          )
        }
      }
    }
  })()

  return async () => {
    running = false
    await loop
  }
}
