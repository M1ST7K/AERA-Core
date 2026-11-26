import { WAZZUP_LABEL_TOKEN } from './wazzup-label-oauth'
import {
  type WazzupLabelWebhookSubscription,
  WazzupLabelWebhookError,
} from './wazzup-label-webhooks'

/**
 * An owner-triggered reconciliation of OUR saved subscriptions only.
 * Wazzup may have other integrations on the same customer account:
 * never patch/delete an ID not already bound to this AERA connection.
 */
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
const ID = /^[a-f0-9-]{8,64}$/i
const CALLBACK =
  /^https:\/\/api\.aera-platform\.ru\/v1\/webhooks\/wazzup-label\/ws_[A-Za-z0-9_-]{3,128}\/conn_[A-Za-z0-9_-]{3,128}$/
const MAX_BYTES = 32 * 1024
type Subscription = { id: string; event: Event; url: string; authorization_header?: string | null }
const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
const fail = (): never => {
  throw new WazzupLabelWebhookError()
}
async function json(response: Response): Promise<Record<string, unknown>> {
  if (response.status !== 200 && response.status !== 201) return fail()
  if (!/^application\/json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? ''))
    return fail()
  const size = response.headers.get('content-length')
  if (size && (!/^\d+$/.test(size) || Number(size) > MAX_BYTES)) return fail()
  if (!response.body) return fail()
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let count = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      count += value.byteLength
      if (count > MAX_BYTES) return fail()
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  const bytes = new Uint8Array(count)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return fail()
  }
  return record(parsed) ?? fail()
}
function rows(body: Record<string, unknown>): Subscription[] {
  const data = body['data']
  if (!Array.isArray(data) || data.length > 256) return fail()
  const ids = new Set<string>()
  return data.map((value) => {
    const item = record(value)
    const id = item?.['id']
    const event = item?.['event']
    const url = item?.['url']
    if (
      typeof id !== 'string' ||
      !ID.test(id) ||
      ids.has(id) ||
      typeof event !== 'string' ||
      typeof url !== 'string' ||
      url.length > 2048
    )
      return fail()
    ids.add(id)
    // The listing can legitimately contain foreign event types.
    return {
      id,
      event: event as Event,
      url,
      ...(typeof item?.['authorization_header'] === 'string'
        ? { authorization_header: item['authorization_header'] as string }
        : {}),
    }
  })
}
function validateInput(
  token: string,
  callback: string,
  authorization: string,
  saved: readonly WazzupLabelWebhookSubscription[],
) {
  if (
    token.length < 1 ||
    token.length > 4096 ||
    /[^\x21-\x7e]/.test(token) ||
    !CALLBACK.test(callback) ||
    !/^Bearer [A-Za-z0-9_-]{43}$/.test(authorization) ||
    saved.length < 1 ||
    saved.length > EVENTS.length
  )
    return fail()
  const events = new Set<string>()
  const ids = new Set<string>()
  for (const sub of saved) {
    if (
      !ID.test(sub.id) ||
      !EVENTS.includes(sub.event as Event) ||
      events.has(sub.event) ||
      ids.has(sub.id)
    )
      return fail()
    events.add(sub.event)
    ids.add(sub.id)
  }
}
async function request(
  fetcher: typeof fetch,
  token: string,
  method: 'GET' | 'PATCH' | 'POST',
  body?: unknown,
) {
  const response = await fetcher(WEBHOOK_URL, {
    method,
    headers: {
      authorization: 'Bearer ' + token,
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  })
  return rows(await json(response))
}
function expectExact(
  rowsReceived: readonly Subscription[],
  expected: readonly {
    id?: string
    event: Event
    url: string
    authorization_header: string
  }[],
) {
  if (rowsReceived.length !== expected.length) return fail()
  const seen = new Set<string>()
  for (const expectedRow of expected) {
    const found = rowsReceived.find((row) => row.event === expectedRow.event)
    if (
      !found ||
      seen.has(found.id) ||
      (expectedRow.id && found.id !== expectedRow.id) ||
      found.url !== expectedRow.url ||
      found.authorization_header !== expectedRow.authorization_header
    )
      return fail()
    seen.add(found.id)
  }
}
/**
 * Refreshes auth header on saved IDs via PATCH; creates only currently missing
 * event types. No side effects for other customer integrations.
 * If a provider response is ambiguous, abort without guessing ownership.
 */
export async function reconcileWazzupLabelWebhooks(
  accessToken: string,
  callbackUrl: string,
  callbackAuthorization: string,
  saved: readonly WazzupLabelWebhookSubscription[],
  fetcher: typeof fetch = fetch,
): Promise<readonly WazzupLabelWebhookSubscription[]> {
  validateInput(accessToken, callbackUrl, callbackAuthorization, saved)
  try {
    const remote = await request(fetcher, accessToken, 'GET')
    for (const sub of saved) {
      const found = remote.find((row) => row.id === sub.id)
      if (!found || found.event !== sub.event || found.url !== callbackUrl) return fail()
    }
    const ownedEvents = new Set(saved.map((sub) => sub.event))
    const missing = EVENTS.filter((event) => !ownedEvents.has(event))
    // A subscription that was created but not persisted due to a network/DB
    // outage is not safe to adopt without independently verified ownership.
    if (remote.some((row) => row.url === callbackUrl && !saved.some((sub) => sub.id === row.id)))
      return fail()
    const edits = saved.map((sub) => ({
      id: sub.id,
      event: sub.event,
      url: callbackUrl,
      authorization_header: callbackAuthorization,
    }))
    const patched = await request(fetcher, accessToken, 'PATCH', { data: edits })
    expectExact(patched, edits)
    const created = missing.length
      ? await request(fetcher, accessToken, 'POST', {
          data: missing.map((event) => ({
            event,
            url: callbackUrl,
            authorization_header: callbackAuthorization,
          })),
        })
      : []
    expectExact(
      created,
      missing.map((event) => ({
        event,
        url: callbackUrl,
        authorization_header: callbackAuthorization,
      })),
    )
    const answer = [...patched, ...created]
    if (answer.length !== EVENTS.length) return fail()
    return EVENTS.map((event) => {
      const found = answer.find((row) => row.event === event)
      if (!found) return fail()
      return { event, id: found.id }
    })
  } catch {
    // Never serialize OAuth tokens, callback secret or provider response.
    return fail()
  }
}
