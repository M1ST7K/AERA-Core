import { lookup as dnsLookup, type LookupAddress } from 'node:dns'
import { request as httpRequest, type IncomingHttpHeaders, type RequestOptions } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { LookupFunction } from 'node:net'
import { createGunzip, createInflate, type Gunzip, type Inflate } from 'node:zlib'
import {
  assertAddressAllowed,
  assertUrlAllowed,
  EgressError,
  isAllowlisted,
  type EgressPolicy,
} from './egress'

export const MAX_RESPONSE_BYTES = 5 * 1024 * 1024
export const MAX_REDIRECTS = 3

export type HttpFailure =
  'EGRESS_BLOCKED' | 'TIMEOUT' | 'NETWORK' | 'TOO_LARGE' | 'REDIRECT_BLOCKED' | 'INVALID_JSON'

/** Carries no headers, bodies or query strings, so it is safe to log and to show to users. */
export class RestHttpError extends Error {
  constructor(
    readonly failure: HttpFailure,
    readonly detail?: string,
  ) {
    super(detail ? `${failure}: ${detail}` : failure)
    this.name = 'RestHttpError'
  }
}

export type JsonResponse = {
  status: number
  headers: IncomingHttpHeaders
  body: unknown
  bytes: number
  durationMs: number
}

export type SafeRequest = {
  url: URL
  /** GET by default; POST carries a JSON body built from a validated template. */
  method?: 'GET' | 'POST'
  body?: string
  /** Body encoding of a POST: JSON (default) or a form (OAuth token endpoints). */
  contentType?: 'json' | 'form'
  /** `text`: a 2xx body is returned as a string (bounded TSV reports), not parsed as JSON. */
  responseType?: 'json' | 'text'
  /** Constructed server-side; callers never forward incoming request headers. */
  headers: Readonly<Record<string, string>>
  policy: EgressPolicy
  timeoutMs: number
  maxBytes?: number
  /** Test seam for DNS; production uses the system resolver. */
  resolve?: (hostname: string) => Promise<LookupAddress[]>
}

const systemResolve = (hostname: string) =>
  new Promise<LookupAddress[]>((resolve, reject) =>
    dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) =>
      error ? reject(error) : resolve(addresses),
    ),
  )

/**
 * Every address a hostname resolves to is validated inside the socket's own lookup, so the
 * address that is connected to is the one that was checked (no DNS-rebinding window).
 */
function guardedLookup(
  allowlisted: boolean,
  policy: EgressPolicy,
  resolve: (hostname: string) => Promise<LookupAddress[]>,
): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname).then(
      (addresses) => {
        try {
          if (addresses.length === 0) throw new EgressError('ADDRESS_NOT_ALLOWED')
          for (const a of addresses) assertAddressAllowed(a.address, allowlisted, policy)
        } catch (error) {
          callback(error as NodeJS.ErrnoException, '', 0)
          return
        }
        if ((options as { all?: boolean }).all)
          (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, addresses)
        else callback(null, addresses[0]!.address, addresses[0]!.family)
      },
      (error: NodeJS.ErrnoException) => callback(error, '', 0),
    )
  }
}

function once(
  input: SafeRequest,
  url: URL,
  deadline: number,
  hardLimit = MAX_RESPONSE_BYTES,
): Promise<{
  status: number
  headers: IncomingHttpHeaders
  raw: Buffer
}> {
  assertUrlAllowed(url, input.policy)
  const allowlisted = isAllowlisted(url, input.policy)
  const maxBytes = Math.min(input.maxBytes ?? MAX_RESPONSE_BYTES, hardLimit)
  const remaining = deadline - Date.now()
  if (remaining <= 0) return Promise.reject(new RestHttpError('TIMEOUT'))
  const method = input.method ?? 'GET'
  const payload = method === 'POST' ? Buffer.from(input.body ?? '{}', 'utf8') : undefined
  const options: RequestOptions = {
    method,
    headers: {
      ...input.headers,
      // Some providers refuse uncompressed responses; decompressed size is bounded below.
      'accept-encoding': 'gzip, deflate',
      connection: 'close',
      ...(payload
        ? {
            'content-type':
              input.contentType === 'form'
                ? 'application/x-www-form-urlencoded'
                : 'application/json',
            'content-length': String(payload.length),
          }
        : {}),
    },
    lookup: guardedLookup(allowlisted, input.policy, input.resolve ?? systemResolve),
    agent: false,
  }
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest
  return new Promise((resolve, reject) => {
    const req = send(url, options, (res) => {
      const declared = Number(res.headers['content-length'] ?? 0)
      if (declared > maxBytes) {
        req.destroy()
        reject(new RestHttpError('TOO_LARGE'))
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      const encoding = String(res.headers['content-encoding'] ?? '')
        .toLowerCase()
        .trim()
      let decoder: Gunzip | Inflate | null = null
      if (encoding === 'gzip' || encoding === 'x-gzip') decoder = createGunzip()
      else if (encoding === 'deflate') decoder = createInflate()
      else if (encoding && encoding !== 'identity') {
        req.destroy()
        reject(new RestHttpError('NETWORK', 'UNSUPPORTED_ENCODING'))
        return
      }
      const stream = decoder ? res.pipe(decoder) : res
      // The limit applies to decoded bytes, so a compression bomb stops at maxBytes.
      stream.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > maxBytes) {
          req.destroy()
          decoder?.destroy()
          reject(new RestHttpError('TOO_LARGE'))
          return
        }
        chunks.push(chunk)
      })
      stream.on('end', () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers, raw: Buffer.concat(chunks) }),
      )
      stream.on('error', () => reject(new RestHttpError('NETWORK')))
      if (decoder) res.on('error', () => reject(new RestHttpError('NETWORK')))
    })
    const timer = setTimeout(() => {
      req.destroy()
      reject(new RestHttpError('TIMEOUT'))
    }, remaining)
    req.on('close', () => clearTimeout(timer))
    req.on('error', (error: Error) => {
      clearTimeout(timer)
      if (error instanceof EgressError) reject(new RestHttpError('EGRESS_BLOCKED', error.reason))
      else if (error instanceof RestHttpError) reject(error)
      else reject(new RestHttpError('NETWORK', (error as NodeJS.ErrnoException).code))
    })
    req.end(payload)
  })
}

/**
 * Google Analytics Data API omits `rows` when a successful runReport has no matching rows.
 * Normalize only that exact official response shape; every other provider remains fail-closed.
 */
export function normalizeProviderJson(url: URL, body: unknown): unknown {
  if (
    url.hostname !== 'analyticsdata.googleapis.com' ||
    !/^\/v1beta\/properties\/[1-9]\d*:runReport$/.test(url.pathname) ||
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body)
  )
    return body

  const report = body as Record<string, unknown>
  const rowCount = report['rowCount']
  if (
    report['kind'] === 'analyticsData#runReport' &&
    !Object.hasOwn(report, 'rows') &&
    (rowCount === undefined || rowCount === 0)
  )
    return { ...report, rows: [] }
  return body
}

/**
 * GET (or POST to a list endpoint) a JSON document from a user-configured endpoint. Redirects are
 * followed only within the same origin (so credentials never travel to another host), at most
 * three times, and never for POST.
 */
export async function safeGetJson(input: SafeRequest): Promise<JsonResponse> {
  const started = Date.now()
  const deadline = started + input.timeoutMs
  let url = input.url
  for (let hop = 0; ; hop += 1) {
    let response: Awaited<ReturnType<typeof once>>
    try {
      response = await once(input, url, deadline)
    } catch (error) {
      if (error instanceof EgressError) throw new RestHttpError('EGRESS_BLOCKED', error.reason)
      throw error
    }
    const location = response.headers.location
    if (response.status >= 300 && response.status < 400 && location) {
      const next = new URL(location, url)
      if (next.origin !== url.origin || hop >= MAX_REDIRECTS || input.method === 'POST')
        throw new RestHttpError('REDIRECT_BLOCKED')
      url = next
      continue
    }
    const text = response.raw.toString('utf8')
    let body: unknown = null
    if (response.status >= 200 && response.status < 300 && input.responseType === 'text') {
      body = text.length === 0 ? null : text
    } else if (response.status >= 200 && response.status < 300) {
      try {
        body = text.length === 0 ? null : normalizeProviderJson(url, JSON.parse(text))
      } catch {
        throw new RestHttpError('INVALID_JSON')
      }
    } else if (
      response.status >= 400 &&
      url.hostname === 'api.direct.yandex.com' &&
      url.pathname.startsWith('/json/v501/') &&
      response.raw.length <= 16_384
    ) {
      // Successful Direct Reports responses are TSV; unsuccessful ones are JSON.
      // Preserve ONLY its numeric code, never its potentially sensitive raw error body.
      try {
        const candidate = JSON.parse(text) as unknown
        if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
          const error = (candidate as Record<string, unknown>)['error']
          if (error && typeof error === 'object' && !Array.isArray(error)) {
            const code = (error as Record<string, unknown>)['error_code']
            if (typeof code === 'number' && Number.isSafeInteger(code))
              body = { error: { error_code: code } }
          }
        }
      } catch {
        /* Preserve HTTP status, no provider text reaches the connector. */
      }
    }
    return {
      status: response.status,
      headers: response.headers,
      body,
      bytes: response.raw.length,
      durationMs: Date.now() - started,
    }
  }
}

/** Binary downloads (call recordings) may be larger than API documents. */
export const MAX_BINARY_BYTES = 25 * 1024 * 1024

/** `url` is where the file was finally served from, after any redirects. */
export type BinaryResponse = { status: number; contentType: string | null; bytes: Buffer; url: URL }

/**
 * GET a self-contained file link (a signed recording URL). No credentials are sent, so redirects
 * may cross origins, but every hop passes the same egress checks and at most three are followed.
 */
export async function safeGetBytes(
  input: Omit<SafeRequest, 'method' | 'body' | 'contentType' | 'responseType' | 'headers'>,
): Promise<BinaryResponse> {
  const deadline = Date.now() + input.timeoutMs
  const request: SafeRequest = {
    ...input,
    headers: {},
    maxBytes: input.maxBytes ?? MAX_BINARY_BYTES,
  }
  let url = input.url
  for (let hop = 0; ; hop += 1) {
    let response: Awaited<ReturnType<typeof once>>
    try {
      response = await once(request, url, deadline, MAX_BINARY_BYTES)
    } catch (error) {
      if (error instanceof EgressError) throw new RestHttpError('EGRESS_BLOCKED', error.reason)
      throw error
    }
    const location = response.headers.location
    if (response.status >= 300 && response.status < 400 && location) {
      if (hop >= MAX_REDIRECTS) throw new RestHttpError('REDIRECT_BLOCKED')
      url = new URL(location, url)
      continue
    }
    const type = response.headers['content-type']
    return {
      status: response.status,
      contentType: typeof type === 'string' ? type.split(';')[0]!.trim().toLowerCase() : null,
      bytes: response.raw,
      url,
    }
  }
}
