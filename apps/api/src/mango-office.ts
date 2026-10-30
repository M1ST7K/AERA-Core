import { createHash, timingSafeEqual } from 'node:crypto'
import type { ConnectorCredentials } from '@aera/connector-sdk'

export const MANGO_OFFICE_PROVIDER_KEY = 'mango-office'
export const MANGO_RECORDING_ENDPOINT = 'https://app.mango-office.ru/vpbx/queries/recording/post/'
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

/** Parses the documented x-www-form-urlencoded MANGO Realtime envelope and verifies its sign. */
export function parseMangoRecordAdded(
  body: string,
  credentials: MangoOfficeCredentials,
): MangoRecordAdded {
  const form = new URLSearchParams(body)
  const apiKey = form.get('vpbx_api_key') ?? ''
  const sign = form.get('sign') ?? ''
  const json = form.get('json') ?? ''
  if (!apiKey || apiKey !== credentials.apiKey || !json) {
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
    typeof product === 'string' || typeof product === 'number' ? product : product == null ? null : null
  return { entryId, productId, userId, timestamp, recordingId }
}

/** Opaque queue reference: it contains identifiers only; API key, salt and per-request sign never persist. */
export function mangoRecordingRef(connectionId: string, recordingId: string): string {
  const url = new URL('mango-recording://recording')
  url.searchParams.set('connectionId', connectionId)
  url.searchParams.set('recordingId', recordingId)
  return url.toString()
}

export function parseMangoRecordingRef(value: string): {
  connectionId: string
  recordingId: string
} | null {
  try {
    const url = new URL(value)
    if (url.protocol !== 'mango-recording:' || url.hostname !== 'recording') return null
    const connectionId = url.searchParams.get('connectionId')?.trim() ?? ''
    const recordingId = url.searchParams.get('recordingId')?.trim() ?? ''
    if (!connectionId || !recordingId || connectionId.length > 160 || recordingId.length > 512)
      return null
    return { connectionId, recordingId }
  } catch {
    return null
  }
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
  const json = JSON.stringify({ recording_id: recordingId, action: 'download' })
  const form = new URLSearchParams({
    vpbx_api_key: credentials.apiKey,
    sign: mangoSign(credentials.apiKey, json, credentials.apiSalt),
    json,
  })
  const first = await fetcher(MANGO_RECORDING_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    redirect: 'manual',
    signal: AbortSignal.timeout(30_000),
  })
  if (first.status === 429 || first.status >= 500) throw new MangoOfficeError('MANGO_DOWNLOAD_RETRYABLE')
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
