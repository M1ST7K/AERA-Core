import { WAZZUP_LABEL_TOKEN } from './wazzup-label-oauth'

/** Official Label customer Bearer webhook subscription (not partner Basic). */
const WEBHOOK_URL = new URL('/v2/webhooks', new URL(WAZZUP_LABEL_TOKEN).origin).toString()
/** Every event AERA handles (checklist 02–03, 10, 19, 20); nothing it would ignore. */
const EVENTS = [
  'message.add',
  'message.status_update',
  'message.edit',
  'message.delete',
  'channel.status_update',
  'channel.qr_update',
  'messages_dump.status_update',
] as const
type Event = (typeof EVENTS)[number]
const MAX_RESPONSE_BYTES = 32 * 1024
const UUID = /^[a-f0-9-]{8,64}$/i
const validToken = (token: string) =>
  token.length >= 1 &&
  token.length <= 4096 &&
  !Array.from(token).some((char) => char.charCodeAt(0) < 33 || char.charCodeAt(0) > 126)
const CALLBACK =
  /^https:\/\/api\.aera-platform\.ru\/v1\/webhooks\/wazzup-label\/ws_[A-Za-z0-9_-]{3,128}\/conn_[A-Za-z0-9_-]{3,128}$/

export type WazzupLabelWebhookSubscription = Readonly<{
  event: Event
  id: string
}>

export class WazzupLabelWebhookError extends Error {
  constructor() {
    super('WAZZUP_LABEL_WEBHOOK_FAILED')
    this.name = 'WazzupLabelWebhookError'
  }
}

function fail(): never {
  throw new WazzupLabelWebhookError()
}

function record(value: unknown): Readonly<Record<string, unknown>> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null
}

async function boundedJson(response: Response): Promise<unknown> {
  if (
    ![200, 201].includes(response.status) ||
    !/^application\/json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? '')
  )
    return fail()
  const size = response.headers.get('content-length')
  if (size && (!/^\d+$/.test(size) || Number(size) > MAX_RESPONSE_BYTES)) return fail()
  if (!response.body) return fail()
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let bytes = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_RESPONSE_BYTES) return fail()
      chunks.push(Buffer.from(value))
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  try {
    return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')) as unknown
  } catch {
    return fail()
  }
}

/** Must be called only after authenticated customer OAuth and before claiming a channel. */
export async function subscribeWazzupLabelWebhooks(
  accessToken: string,
  callbackUrl: string,
  callbackAuthorization: string,
  fetcher: typeof fetch = fetch,
): Promise<readonly WazzupLabelWebhookSubscription[]> {
  if (
    !validToken(accessToken) ||
    !CALLBACK.test(callbackUrl) ||
    !/^Bearer [A-Za-z0-9_-]{43}$/.test(callbackAuthorization)
  )
    return fail()
  const body = JSON.stringify({
    data: EVENTS.map((event) => ({
      event,
      url: callbackUrl,
      authorization_header: callbackAuthorization,
    })),
  })
  let response: Response
  try {
    response = await fetcher(WEBHOOK_URL, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + accessToken,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body,
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    })
    const payload = record(await boundedJson(response))
    const data = payload?.['data']
    if (!Array.isArray(data) || data.length !== EVENTS.length) return fail()
    const ids = new Set<string>()
    const events = new Set<string>()
    const result = data.map((raw) => {
      const entry = record(raw)
      const id = entry?.['id']
      const event = entry?.['event']
      if (
        typeof id !== 'string' ||
        !UUID.test(id) ||
        ids.has(id) ||
        !EVENTS.includes(event as Event) ||
        events.has(String(event)) ||
        entry?.['url'] !== callbackUrl ||
        entry?.['authorization_header'] !== callbackAuthorization
      )
        return fail()
      ids.add(id)
      events.add(event as string)
      return { id, event: event as Event }
    })
    if (events.size !== EVENTS.length) return fail()
    return result
  } catch {
    // Never leak a callback secret or customer access token in an HTTP error.
    return fail()
  }
}

/** Best-effort external removal; local vault revocation always takes priority. */
export async function deleteWazzupLabelWebhooks(
  accessToken: string,
  subscriptions: readonly WazzupLabelWebhookSubscription[],
  fetcher: typeof fetch = fetch,
): Promise<boolean> {
  if (
    !validToken(accessToken) ||
    subscriptions.length > EVENTS.length ||
    subscriptions.some((s) => !UUID.test(s.id) || !EVENTS.includes(s.event))
  )
    return false
  if (subscriptions.length === 0) return true
  try {
    const response = await fetcher(WEBHOOK_URL, {
      method: 'DELETE',
      headers: {
        authorization: 'Bearer ' + accessToken,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ data: subscriptions.map((s) => ({ id: s.id })) }),
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    })
    return response.status === 200 || response.status === 204
  } catch {
    return false
  }
}
