import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { ConnectorCredentials } from '@aera/connector-sdk'
import type { MangoCallState, MangoCallSummary } from './mango-office'

/**
 * Zadarma — the second cloud PBX next to MANGO OFFICE. API requests and webhook notifications
 * are both signed with the account's secret; see https://zadarma.com/ru/support/api/.
 */

export const ZADARMA_PROVIDER_KEY = 'zadarma'
export const ZADARMA_API_BASE_URL = 'https://api.zadarma.com'
/** Novofon is Zadarma's Russian brand: the same API and signatures on its own host. */
export const ZADARMA_HOSTS = {
  zadarma: ZADARMA_API_BASE_URL,
  novofon: 'https://api.novofon.com',
} as const
export type ZadarmaBrand = keyof typeof ZADARMA_HOSTS
export const isZadarmaBrand = (value: unknown): value is ZadarmaBrand =>
  value === 'zadarma' || value === 'novofon'

export type ZadarmaCredentials = { key: string; secret: string; brand?: ZadarmaBrand }

export class ZadarmaError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

export function zadarmaCredentials(value: ConnectorCredentials): ZadarmaCredentials {
  const key = typeof value['key'] === 'string' ? value['key'].trim() : ''
  const secret = typeof value['secret'] === 'string' ? value['secret'].trim() : ''
  if (!key || !secret) throw new ZadarmaError('ZADARMA_CREDENTIALS_MISSING')
  return { key, secret, brand: isZadarmaBrand(value['brand']) ? value['brand'] : 'zadarma' }
}

/** Zadarma's signature: base64 of the *hex* HMAC-SHA1 (PHP `hash_hmac` default output). */
export function zadarmaHmac(data: string, secret: string): string {
  return Buffer.from(
    createHmac('sha1', secret).update(data, 'utf8').digest('hex'),
    'utf8',
  ).toString('base64')
}

/** PHP `http_build_query` over sorted keys (RFC 1738: spaces as `+`). */
export function zadarmaQuery(params: Record<string, string>): string {
  return Object.keys(params)
    .sort()
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(params[key] ?? '')}`)
    .join('&')
    .replace(/%20/g, '+')
}

/** `Authorization: key:sign`, sign = hmac(method + query + md5(query)). */
export function zadarmaAuthorization(
  credentials: ZadarmaCredentials,
  method: string,
  params: Record<string, string>,
): string {
  const query = zadarmaQuery(params)
  const md5 = createHash('md5').update(query, 'utf8').digest('hex')
  return `${credentials.key}:${zadarmaHmac(`${method}${query}${md5}`, credentials.secret)}`
}

async function zadarmaGet(
  credentials: ZadarmaCredentials,
  method: string,
  params: Record<string, string>,
  fetcher: typeof fetch,
): Promise<Record<string, unknown>> {
  const query = zadarmaQuery(params)
  let response: Response
  try {
    const host = ZADARMA_HOSTS[credentials.brand ?? 'zadarma']
    response = await fetcher(`${host}${method}${query ? `?${query}` : ''}`, {
      method: 'GET',
      headers: { authorization: zadarmaAuthorization(credentials, method, params) },
      signal: AbortSignal.timeout(10_000),
    })
  } catch {
    throw new ZadarmaError('ZADARMA_UNREACHABLE')
  }
  const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null
  if (response.status === 401 || response.status === 403)
    throw new ZadarmaError('ZADARMA_AUTH_FAILED')
  if (!response.ok || !payload || payload['status'] !== 'success') {
    throw new ZadarmaError(
      response.status === 429 || response.status >= 500 ? 'ZADARMA_RETRYABLE' : 'ZADARMA_REJECTED',
    )
  }
  return payload
}

/** Checks the key and secret with a read-only balance request. */
export async function probeZadarmaCredentials(
  credentials: ZadarmaCredentials,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  await zadarmaGet(credentials, '/v1/info/balance/', {}, fetcher)
}

/** Click-to-call: Zadarma rings the employee's extension first, then dials the client. */
export async function startZadarmaCallback(
  credentials: ZadarmaCredentials,
  input: { extension: string; toNumber: string },
  fetcher: typeof fetch = fetch,
): Promise<void> {
  await zadarmaGet(
    credentials,
    '/v1/request/callback/',
    { from: input.extension, to: input.toNumber },
    fetcher,
  )
}

export type ZadarmaNotification =
  | { kind: 'echo'; value: string }
  | { kind: 'events'; call: MangoCallState | null; summary: MangoCallSummary | null }
  | { kind: 'ignored'; reason: string }

/** Which fields each event signs, per the Zadarma notification docs. */
const SIGNED: Record<string, string[]> = {
  NOTIFY_START: ['caller_id', 'called_did', 'call_start'],
  NOTIFY_INTERNAL: ['caller_id', 'called_did', 'call_start'],
  NOTIFY_ANSWER: ['caller_id', 'destination', 'call_start'],
  NOTIFY_END: ['caller_id', 'called_did', 'call_start'],
  NOTIFY_OUT_START: ['internal', 'destination', 'call_start'],
  NOTIFY_OUT_END: ['internal', 'destination', 'call_start'],
}

const EXTENSION = /^\d{1,10}$/

/** `YYYY-MM-DD HH:MM:SS` in the PBX's time zone (Moscow unless the account changed it). */
function callStart(value: string, fallback: Date): string {
  const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/.exec(value.trim())
  const at = match ? Date.parse(`${match[1]}T${match[2]}+03:00`) : NaN
  return Number.isFinite(at) ? new Date(at).toISOString() : fallback.toISOString()
}

function number(value: string | null): string | null {
  const digits = (value ?? '').replace(/\D/g, '')
  return digits.length >= 5 ? digits.slice(0, 15) : null
}

/**
 * Verifies and reads one Zadarma notification (form-encoded body, `Signature` header). The live
 * pop-up gets ringing/connected/ended states; finished calls also yield a call-log summary.
 */
export function parseZadarmaNotification(
  body: string,
  signature: string | undefined,
  credentials: ZadarmaCredentials,
  now: Date,
): ZadarmaNotification {
  const form = new URLSearchParams(body)
  const event = form.get('event') ?? ''
  const fields = SIGNED[event]
  if (!fields) return { kind: 'ignored', reason: event ? 'event_not_used' : 'no_event' }
  const expected = zadarmaHmac(
    fields.map((key) => form.get(key) ?? '').join(''),
    credentials.secret,
  )
  const actual = Buffer.from(signature ?? '', 'utf8')
  const wanted = Buffer.from(expected, 'utf8')
  if (actual.length !== wanted.length || !timingSafeEqual(actual, wanted))
    throw new ZadarmaError('ZADARMA_WEBHOOK_SIGNATURE_INVALID')
  const callId = (form.get('pbx_call_id') ?? '').slice(0, 200)
  if (!callId) throw new ZadarmaError('ZADARMA_WEBHOOK_EVENT_INVALID')
  const outbound = event.startsWith('NOTIFY_OUT_')
  const internal = form.get('internal')
  const extension = internal && EXTENSION.test(internal) ? internal : null
  const external = number(outbound ? form.get('destination') : form.get('caller_id'))
  const at = now.toISOString()
  const state: MangoCallState['state'] =
    event === 'NOTIFY_END' || event === 'NOTIFY_OUT_END'
      ? 'ended'
      : event === 'NOTIFY_ANSWER'
        ? 'connected'
        : 'ringing'
  const seq =
    { NOTIFY_START: 1, NOTIFY_OUT_START: 1, NOTIFY_INTERNAL: 2, NOTIFY_ANSWER: 3 }[event] ?? 9
  // The first incoming leg has no extension yet; the pop-up waits for NOTIFY_INTERNAL.
  const call: MangoCallState | null =
    extension || state === 'ended'
      ? {
          entryId: callId,
          callId: `zadarma:${callId}`,
          state,
          direction: outbound ? 'outbound' : 'inbound',
          extension,
          externalNumber: external,
          seq,
          at,
        }
      : null
  if (state !== 'ended') return { kind: 'events', call, summary: null }
  const duration = Number(form.get('duration'))
  const answered = form.get('disposition') === 'answered'
  return {
    kind: 'events',
    call,
    summary: {
      entryId: callId,
      direction: outbound ? 'outbound' : 'inbound',
      outcome: answered ? 'answered' : 'missed',
      externalNumber: external,
      occurredAt: callStart(form.get('call_start') ?? '', now),
      durationSeconds: Number.isFinite(duration) && duration >= 0 ? Math.round(duration) : null,
    },
  }
}
