import { lookup as dnsLookup, type LookupAddress } from 'node:dns'
import { request as httpRequest, type IncomingHttpHeaders, type RequestOptions } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { LookupFunction } from 'node:net'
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
): Promise<{
  status: number
  headers: IncomingHttpHeaders
  raw: Buffer
}> {
  assertUrlAllowed(url, input.policy)
  const allowlisted = isAllowlisted(url, input.policy)
  const maxBytes = Math.min(input.maxBytes ?? MAX_RESPONSE_BYTES, MAX_RESPONSE_BYTES)
  const remaining = deadline - Date.now()
  if (remaining <= 0) return Promise.reject(new RestHttpError('TIMEOUT'))
  const options: RequestOptions = {
    method: 'GET',
    headers: { ...input.headers, 'accept-encoding': 'identity', connection: 'close' },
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
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > maxBytes) {
          req.destroy()
          reject(new RestHttpError('TOO_LARGE'))
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers, raw: Buffer.concat(chunks) }),
      )
      res.on('error', () => reject(new RestHttpError('NETWORK')))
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
    req.end()
  })
}

/**
 * GET a JSON document from a user-configured endpoint. Redirects are followed only within the
 * same origin (so credentials never travel to another host), at most three times.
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
      if (next.origin !== url.origin || hop >= MAX_REDIRECTS)
        throw new RestHttpError('REDIRECT_BLOCKED')
      url = next
      continue
    }
    const text = response.raw.toString('utf8')
    let body: unknown = null
    if (response.status >= 200 && response.status < 300) {
      try {
        body = text.length === 0 ? null : JSON.parse(text)
      } catch {
        throw new RestHttpError('INVALID_JSON')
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
