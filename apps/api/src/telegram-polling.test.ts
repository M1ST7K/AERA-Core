import { describe, expect, it } from 'vitest'
import { startTelegramPolling, type TelegramCall } from './telegram-polling'

function fakeTelegram(batches: Array<Array<{ update_id: number }> | Error>) {
  const calls: Array<{ method: string; payload: Record<string, unknown> }> = []
  let stop: (() => void) | undefined
  const call = (async (method: string, payload: Record<string, unknown>) => {
    calls.push({ method, payload })
    if (method === 'deleteWebhook') return true
    const next = batches.shift()
    if (!next) {
      stop?.()
      return []
    }
    if (next instanceof Error) throw next
    return next
  }) as TelegramCall
  return { call, calls, onDrained: (fn: () => void) => (stop = fn) }
}

describe('telegram long polling', () => {
  it('removes the webhook, replays updates in order and confirms offsets', async () => {
    const tg = fakeTelegram([[{ update_id: 10 }, { update_id: 11 }], [{ update_id: 12 }]])
    const seen: Array<[number, string]> = []
    let resolveDone: () => void = () => {}
    const done = new Promise<void>((r) => (resolveDone = r))
    tg.onDrained(resolveDone)
    const stop = startTelegramPolling({
      config: { botToken: 't', webhookSecret: 'secret-value-123456' },
      call: tg.call,
      dispatch: async (update, secret) => {
        seen.push([update.update_id, secret])
      },
      log: () => {},
    })
    await done
    await stop()
    expect(tg.calls[0]).toEqual({
      method: 'deleteWebhook',
      payload: { drop_pending_updates: false },
    })
    expect(seen).toEqual([
      [10, 'secret-value-123456'],
      [11, 'secret-value-123456'],
      [12, 'secret-value-123456'],
    ])
    const offsets = tg.calls
      .filter((c) => c.method === 'getUpdates')
      .map((c) => c.payload['offset'])
    expect(offsets.slice(0, 3)).toEqual([undefined, 12, 13])
  })

  it('keeps polling after a failed request and after a failing handler', async () => {
    const tg = fakeTelegram([new Error('network'), [{ update_id: 1 }, { update_id: 2 }]])
    const handled: number[] = []
    let resolveDone: () => void = () => {}
    const done = new Promise<void>((r) => (resolveDone = r))
    tg.onDrained(resolveDone)
    const stop = startTelegramPolling({
      config: { botToken: 't', webhookSecret: 'secret-value-123456' },
      call: tg.call,
      retryDelayMs: 1,
      dispatch: async (update) => {
        if (update.update_id === 1) throw new Error('handler bug')
        handled.push(update.update_id)
      },
      log: () => {},
    })
    await done
    await stop()
    expect(handled).toEqual([2])
  })
})
