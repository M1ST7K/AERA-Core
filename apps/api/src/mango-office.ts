import { createHash, timingSafeEqual } from 'node:crypto'
import type { ConnectorCredentials } from '@aera/connector-sdk'

export const MANGO_OFFICE_PROVIDER_KEY = 'mango-office'
export const MANGO_API_BASE_URL = 'https://app.mango-office.ru'
export const MANGO_RECORDING_ENDPOINT = `${MANGO_API_BASE_URL}/vpbx/queries/recording/post/`
export const MANGO_BALANCE_ENDPOINT = `${MANGO_API_BASE_URL}/vpbx/account/balance`
export const MANGO_CALLBACK_ENDPOINT = `${MANGO_API_BASE_URL}/vpbx/commands/callback`
export const MANGO_USERS_ENDPOINT = `${MANGO_API_BASE_URL}/vpbx/config/users/request`
const MANGO_FILE_HOST = 'files.mango-office.ru'
const MAX_RECORDING_BYTES = 25 * 1024 * 1024

export type MangoOfficeCredentials = {
  apiKey: string
  apiSalt: string
}

export type MangoRecordAdded = {
  entryId: string
  productId: string | number | null
  userId: number
  timestamp: number | null
  recordingId: string
}

export type MangoRecording = {
  bytes: Uint8Array
  contentType: string
  url: URL
}

export class MangoOfficeError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

export function mangoCredentials(value: ConnectorCredentials): MangoOfficeCredentials {
  const apiKey = typeof value.apiKey === 'string' ? value.apiKey.trim() : ''
  const apiSalt = typeof value.apiSalt === 'string' ? value.apiSalt.trim() : ''
  if (!apiKey || !apiSalt) throw new MangoOfficeError('MANGO_CREDENTIALS_MISSING')
  return { apiKey, apiSalt }
}

/** MANGO OFFICE signs both API requests and notifications as sha256(api_key + json + api_salt). */
export function mangoSign(apiKey: string, json: string, apiSalt: string): string {
  return createHash('sha256').update(`${apiKey}${json}${apiSalt}`, 'utf8').digest('hex')
}

function equalHex(actual: string, expected: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(actual) || !/^[a-f0-9]{64}$/i.test(expected)) return false
  const a = Buffer.from(actual.toLowerCase(), 'ascii')
  const b = Buffer.from(expected.toLowerCase(), 'ascii')
  return a.length === b.length && timingSafeEqual(a, b)
}

function equalSecret(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b)
}

/** Parses the documented x-www-form-urlencoded MANGO Realtime envelope and verifies its sign. */
export function parseMangoRecordAdded(
  body: string,
  credentials: MangoOfficeCredentials,
): MangoRecordAdded {
  const form = new URLSearchParams(body)
  const apiKey = form.get('vpbx_api_key') ?? ''
  const sign = form.get('sign') ?? ''
  const json = form.get('json') ?? ''
  if (!equalSecret(apiKey, credentials.apiKey) || !json) {
    throw new MangoOfficeError('MANGO_WEBHOOK_AUTH_INVALID')
  }
  if (!equalHex(sign, mangoSign(credentials.apiKey, json, credentials.apiSalt))) {
    throw new MangoOfficeError('MANGO_WEBHOOK_SIGNATURE_INVALID')
  }
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch {
    throw new MangoOfficeError('MANGO_WEBHOOK_JSON_INVALID')
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new MangoOfficeError('MANGO_WEBHOOK_EVENT_INVALID')
  }
  const event = raw as Record<string, unknown>
  const entryId = typeof event.entry_id === 'string' ? event.entry_id.trim() : ''
  const recordingId = typeof event.recording_id === 'string' ? event.recording_id.trim() : ''
  const userId = event.user_id
  if (!entryId || !recordingId || typeof userId !== 'number' || !Number.isInteger(userId)) {
    throw new MangoOfficeError('MANGO_WEBHOOK_EVENT_INVALID')
  }
  const timestamp =
    typeof event.timestamp === 'number' && Number.isFinite(event.timestamp) ? event.timestamp : null
  const product = event.product_id
  const productId =
    typeof product === 'string' || typeof product === 'number'
      ? product
      : product == null
        ? null
        : null
  return { entryId, productId, userId, timestamp, recordingId }
}

/** One finished MANGO call (`summary` notification): only what the call log needs. */
export type MangoCallSummary = {
  entryId: string
  direction: 'inbound' | 'outbound'
  outcome: 'answered' | 'missed'
  /** The external party: the caller for inbound calls, the callee for outbound calls. */
  externalNumber: string | null
  occurredAt: string
  durationSeconds: number | null
}

/** Live call state from MANGO `call` notifications, used for the incoming-call pop-up. */
export type MangoCallState = {
  entryId: string
  callId: string
  state: 'ringing' | 'connected' | 'ended'
  direction: 'inbound' | 'outbound'
  /** The PBX employee's extension on this leg, if any. */
  extension: string | null
  externalNumber: string | null
  seq: number
  at: string
}

export type MangoNotification =
  | { kind: 'record_added'; event: MangoRecordAdded }
  | { kind: 'summary'; event: MangoCallSummary }
  | { kind: 'call'; event: MangoCallState }
  /** Valid, signed, but not used by AERA (internal calls, other notification types). */
  | { kind: 'ignored'; reason: string }

/** MANGO timestamps are Unix seconds; tolerate milliseconds too. */
function mangoTime(value: unknown): number | null {
  const raw = typeof value === 'string' && value.trim() ? Number(value) : value
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null
  return raw > 1e12 ? Math.round(raw) : Math.round(raw * 1000)
}

function partyNumber(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const number = (value as Record<string, unknown>)['number']
  if (typeof number === 'number' && Number.isFinite(number)) return String(number)
  return typeof number === 'string' && number.trim() ? number.trim().slice(0, 64) : null
}

function verifiedMangoJson(
  body: string,
  credentials: MangoOfficeCredentials,
): Record<string, unknown> {
  const form = new URLSearchParams(body)
  const apiKey = form.get('vpbx_api_key') ?? ''
  const sign = form.get('sign') ?? ''
  const json = form.get('json') ?? ''
  if (!equalSecret(apiKey, credentials.apiKey) || !json) {
    throw new MangoOfficeError('MANGO_WEBHOOK_AUTH_INVALID')
  }
  if (!equalHex(sign, mangoSign(credentials.apiKey, json, credentials.apiSalt))) {
    throw new MangoOfficeError('MANGO_WEBHOOK_SIGNATURE_INVALID')
  }
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch {
    throw new MangoOfficeError('MANGO_WEBHOOK_JSON_INVALID')
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new MangoOfficeError('MANGO_WEBHOOK_EVENT_INVALID')
  }
  return raw as Record<string, unknown>
}

/**
 * Parses MANGO `summary` (call finished). `call_direction`: 1 inbound, 2 outbound, 0 internal.
 * A call counts as answered when `entry_result` is 1 or it has a talk time; otherwise missed.
 */
export function mangoCallSummary(event: Record<string, unknown>): MangoNotification {
  const entryId = typeof event['entry_id'] === 'string' ? event['entry_id'].trim() : ''
  if (!entryId || entryId.length > 512) throw new MangoOfficeError('MANGO_WEBHOOK_EVENT_INVALID')
  const directionCode = Number(event['call_direction'])
  if (directionCode !== 1 && directionCode !== 2) {
    return { kind: 'ignored', reason: 'internal_or_unknown_direction' }
  }
  const direction = directionCode === 1 ? 'inbound' : 'outbound'
  const created = mangoTime(event['create_time'])
  const talk = mangoTime(event['talk_time'])
  const end = mangoTime(event['end_time'])
  const at = created ?? end
  if (at === null) throw new MangoOfficeError('MANGO_WEBHOOK_EVENT_INVALID')
  const answered = Number(event['entry_result']) === 1 || talk !== null
  return {
    kind: 'summary',
    event: {
      entryId,
      direction,
      outcome: answered ? 'answered' : 'missed',
      externalNumber: partyNumber(direction === 'inbound' ? event['from'] : event['to']),
      occurredAt: new Date(at).toISOString(),
      durationSeconds:
        talk !== null && end !== null && end >= talk ? Math.round((end - talk) / 1000) : null,
    },
  }
}

function partyExtension(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const extension = (value as Record<string, unknown>)['extension']
  const text = typeof extension === 'number' ? String(extension) : extension
  return typeof text === 'string' && /^\d{1,10}$/.test(text.trim()) ? text.trim() : null
}

/**
 * Parses MANGO `call` (state change of one call leg). Inbound: an outside number calls an
 * employee extension; outbound: an employee extension calls an outside number. Internal calls
 * and legs still in the IVR/queue are ignored.
 */
export function mangoCallState(event: Record<string, unknown>): MangoNotification {
  const entryId = typeof event['entry_id'] === 'string' ? event['entry_id'].trim() : ''
  const callId = typeof event['call_id'] === 'string' ? event['call_id'].trim() : ''
  if (!entryId || !callId || entryId.length > 512 || callId.length > 512)
    return { kind: 'ignored', reason: 'incomplete_call' }
  const raw = typeof event['call_state'] === 'string' ? event['call_state'] : ''
  const state =
    raw === 'Appeared'
      ? 'ringing'
      : raw === 'Connected' || raw === 'OnHold'
        ? 'connected'
        : raw === 'Disconnected'
          ? 'ended'
          : null
  if (!state) return { kind: 'ignored', reason: 'unknown_call_state' }
  const fromExtension = partyExtension(event['from'])
  const toExtension = partyExtension(event['to'])
  const fromNumber = partyNumber(event['from'])
  const toNumber = partyNumber(event['to'])
  let direction: MangoCallState['direction']
  let extension: string | null
  let externalNumber: string | null
  if (toExtension && !fromExtension) {
    direction = 'inbound'
    extension = toExtension
    externalNumber = fromNumber
  } else if (fromExtension && !toExtension) {
    direction = 'outbound'
    extension = fromExtension
    externalNumber = toNumber
  } else {
    return { kind: 'ignored', reason: toExtension ? 'internal_call' : 'not_on_employee' }
  }
  const at = mangoTime(event['timestamp']) ?? Date.now()
  const seq = Number(event['seq'])
  return {
    kind: 'call',
    event: {
      entryId,
      callId,
      state,
      direction,
      extension,
      externalNumber,
      seq: Number.isFinite(seq) ? seq : 0,
      at: new Date(at).toISOString(),
    },
  }
}

/**
 * Verifies and classifies one MANGO Realtime notification. MANGO posts every type to
 * `<webhook>/events/<type>`; the path is only a hint, the signed payload decides.
 */
export function parseMangoNotification(
  body: string,
  credentials: MangoOfficeCredentials,
  pathHint = '',
): MangoNotification {
  const event = verifiedMangoJson(body, credentials)
  const hint = pathHint.replace(/^\/+|\/+$/g, '').toLowerCase()
  if (
    typeof event['recording_id'] === 'string' &&
    (hint === '' || hint.startsWith('events/record'))
  ) {
    return { kind: 'record_added', event: parseMangoRecordAdded(body, credentials) }
  }
  if (
    hint === 'events/summary' ||
    (hint === '' && 'call_direction' in event && 'create_time' in event)
  ) {
    return mangoCallSummary(event)
  }
  if (hint === 'events/call' || (hint === '' && 'call_state' in event && 'call_id' in event)) {
    return mangoCallState(event)
  }
  return { kind: 'ignored', reason: hint ? `unsupported:${hint.slice(0, 40)}` : 'unsupported' }
}

/** Opaque queue reference: identifiers only; API key, salt, signatures and temporary URLs never persist. */
export function mangoRecordingRef(
  workspaceId: string,
  connectionId: string,
  recordingId: string,
): string {
  const url = new URL('mango-recording://recording')
  url.searchParams.set('workspaceId', workspaceId)
  url.searchParams.set('connectionId', connectionId)
  url.searchParams.set('recordingId', recordingId)
  return url.toString()
}

export function parseMangoRecordingRef(value: string): {
  workspaceId: string
  connectionId: string
  recordingId: string
} | null {
  try {
    const url = new URL(value)
    if (url.protocol !== 'mango-recording:' || url.hostname !== 'recording') return null
    const workspaceId = url.searchParams.get('workspaceId')?.trim() ?? ''
    const connectionId = url.searchParams.get('connectionId')?.trim() ?? ''
    const recordingId = url.searchParams.get('recordingId')?.trim() ?? ''
    if (
      !workspaceId ||
      !connectionId ||
      !recordingId ||
      workspaceId.length > 160 ||
      connectionId.length > 160 ||
      recordingId.length > 512
    )
      return null
    return { workspaceId, connectionId, recordingId }
  } catch {
    return null
  }
}

async function signedMangoPost(
  endpoint: string,
  credentials: MangoOfficeCredentials,
  payload: Record<string, unknown>,
  fetcher: typeof fetch,
): Promise<Response> {
  const json = JSON.stringify(payload)
  const form = new URLSearchParams({
    vpbx_api_key: credentials.apiKey,
    sign: mangoSign(credentials.apiKey, json, credentials.apiSalt),
    json,
  })
  return fetcher(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    redirect: 'manual',
    signal: AbortSignal.timeout(30_000),
  })
}

/** Read-only credentials check. No call/customer data is changed. */
export async function probeMangoCredentials(
  credentials: MangoOfficeCredentials,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const response = await signedMangoPost(MANGO_BALANCE_ENDPOINT, credentials, {}, fetcher)
  if (!response.ok) {
    throw new MangoOfficeError(
      response.status === 429 || response.status >= 500
        ? 'MANGO_PROBE_RETRYABLE'
        : `MANGO_PROBE_HTTP_${response.status}`,
    )
  }
}

function mangoResult(payload: unknown): number | null {
  const value = (payload as { result?: unknown } | null)?.result
  return typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : null
}

/**
 * Click-to-call: MANGO rings the employee's extension first, then dials the client from the
 * company line. `commandId` is ours, so a retried request is recognisable in MANGO logs.
 */
export async function startMangoCallback(
  credentials: MangoOfficeCredentials,
  input: { commandId: string; extension: string; toNumber: string },
  fetcher: typeof fetch = fetch,
): Promise<void> {
  let response: Response
  try {
    response = await signedMangoPost(
      MANGO_CALLBACK_ENDPOINT,
      credentials,
      {
        command_id: input.commandId,
        from: { extension: input.extension },
        to_number: input.toNumber,
      },
      fetcher,
    )
  } catch {
    throw new MangoOfficeError('MANGO_UNREACHABLE')
  }
  if (!response.ok) {
    throw new MangoOfficeError(
      response.status === 401 || response.status === 403
        ? 'MANGO_AUTH_FAILED'
        : 'MANGO_CALL_FAILED',
    )
  }
  const result = mangoResult(await response.json().catch(() => null))
  // 1000 = accepted. Anything else (unknown extension, no money, line busy) is a refusal.
  if (result !== 1000) throw new MangoOfficeError('MANGO_CALL_REJECTED')
}

export type MangoUser = { name: string; email: string | null; extension: string }

/** PBX employees with their extensions; used to match AERA users by e-mail. */
export async function listMangoUsers(
  credentials: MangoOfficeCredentials,
  fetcher: typeof fetch = fetch,
): Promise<MangoUser[]> {
  let response: Response
  try {
    response = await signedMangoPost(MANGO_USERS_ENDPOINT, credentials, {}, fetcher)
  } catch {
    throw new MangoOfficeError('MANGO_UNREACHABLE')
  }
  if (!response.ok) throw new MangoOfficeError('MANGO_USERS_FAILED')
  const payload = (await response.json().catch(() => null)) as { users?: unknown } | null
  const users = Array.isArray(payload?.users) ? payload.users : []
  return users.slice(0, 500).flatMap((raw: unknown) => {
    const row = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    const general = (row['general'] ?? {}) as Record<string, unknown>
    const extension = partyExtension(row['telephony'])
    if (!extension) return []
    const email = typeof general['email'] === 'string' ? general['email'].trim().toLowerCase() : ''
    return [
      {
        name: typeof general['name'] === 'string' ? general['name'].slice(0, 200) : extension,
        email: email.includes('@') ? email.slice(0, 254) : null,
        extension,
      },
    ]
  })
}

function allowedAudioType(value: string | null): string | null {
  const type = value?.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return type === 'audio/mpeg' || type === 'audio/mp3' ? 'audio/mpeg' : null
}

/**
 * Downloads one MANGO recording without persisting the one-time redirect. Every attempt gets a
 * fresh signature from credentials decrypted just-in-time by the caller.
 */
export async function downloadMangoRecording(
  credentials: MangoOfficeCredentials,
  recordingId: string,
  fetcher: typeof fetch = fetch,
): Promise<MangoRecording> {
  const first = await signedMangoPost(
    MANGO_RECORDING_ENDPOINT,
    credentials,
    { recording_id: recordingId, action: 'download' },
    fetcher,
  )
  if (first.status === 429 || first.status >= 500)
    throw new MangoOfficeError('MANGO_DOWNLOAD_RETRYABLE')
  if (first.status !== 302) throw new MangoOfficeError(`MANGO_DOWNLOAD_HTTP_${first.status}`)
  const location = first.headers.get('location')
  if (!location) throw new MangoOfficeError('MANGO_DOWNLOAD_LOCATION_MISSING')
  let fileUrl: URL
  try {
    fileUrl = new URL(location)
  } catch {
    throw new MangoOfficeError('MANGO_DOWNLOAD_LOCATION_INVALID')
  }
  if (fileUrl.protocol !== 'https:' || fileUrl.hostname !== MANGO_FILE_HOST) {
    throw new MangoOfficeError('MANGO_DOWNLOAD_REDIRECT_BLOCKED')
  }
  const file = await fetcher(fileUrl, {
    method: 'GET',
    redirect: 'manual',
    signal: AbortSignal.timeout(120_000),
  })
  if (file.status === 429 || file.status >= 500) throw new MangoOfficeError('MANGO_FILE_RETRYABLE')
  if (!file.ok) throw new MangoOfficeError(`MANGO_FILE_HTTP_${file.status}`)
  const contentLength = Number(file.headers.get('content-length') ?? '')
  if (Number.isFinite(contentLength) && contentLength > MAX_RECORDING_BYTES) {
    throw new MangoOfficeError('MANGO_FILE_TOO_LARGE')
  }
  const contentType = allowedAudioType(file.headers.get('content-type'))
  if (!contentType) throw new MangoOfficeError('MANGO_FILE_NOT_AUDIO')
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (bytes.byteLength < 1 || bytes.byteLength > MAX_RECORDING_BYTES) {
    throw new MangoOfficeError('MANGO_FILE_SIZE_INVALID')
  }
  return { bytes, contentType, url: fileUrl }
}
