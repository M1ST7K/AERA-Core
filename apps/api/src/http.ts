import { createHmac, timingSafeEqual } from 'node:crypto'
import type { AuthError, AuthRequestContext } from '@aera/auth'
import { type AuthErrorCode } from '@aera/auth'
import type { Context } from 'hono'

export type Env = { Variables: { requestId: string; userId: string } }

export type HttpStatus = 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 502 | 503

export class HttpError extends Error {
  constructor(
    readonly status: HttpStatus,
    readonly code: string,
    readonly messageKey: string,
    /** Field-level problems, e.g. `{ baseUrl: 'EGRESS_BLOCKED' }`. Never contains secrets. */
    readonly fields?: Record<string, string>,
  ) {
    super(code)
  }
}

const AUTH_STATUS: Record<AuthErrorCode, HttpStatus> = {
  INVALID_CREDENTIALS: 401,
  EMAIL_TAKEN: 400,
  INVALID_EMAIL: 400,
  WEAK_PASSWORD: 400,
  INVALID_DISPLAY_NAME: 400,
  UNAUTHENTICATED: 401,
  ACCESS_TOKEN_EXPIRED: 401,
  SESSION_EXPIRED: 401,
  SESSION_REVOKED: 401,
  REFRESH_TOKEN_REUSED: 401,
  REFRESH_CONFLICT: 401,
  REGISTRATION_CLOSED: 403,
  ACCOUNT_DISABLED: 401,
  EMAIL_NOT_VERIFIED: 403,
  EMAIL_VERIFICATION_INVALID: 400,
  PASSWORD_RESET_INVALID: 400,
  EMAIL_CHANGE_INVALID: 400,
  SESSION_NOT_FOUND: 404,
}

export function httpErrorFromAuth(error: AuthError): HttpError {
  // A public registration response must not reveal whether an address already exists.
  if (error.code === 'EMAIL_TAKEN')
    return new HttpError(400, 'REGISTRATION_FAILED', 'errors.auth.REGISTRATION_FAILED')
  return new HttpError(AUTH_STATUS[error.code], error.code, `errors.auth.${error.code}`)
}

export function bearer(header: string | undefined): string | undefined {
  if (!header?.startsWith('Bearer ')) return undefined
  return header.slice('Bearer '.length).trim() || undefined
}

/** Parses a JSON object body; anything else is a 400 with no detail echoed back. */
export async function jsonObject(c: Context): Promise<Record<string, unknown>> {
  const body: unknown = await c.req.json().catch(() => undefined)
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new HttpError(400, 'INVALID_BODY', 'errors.invalidBody')
  return body as Record<string, unknown>
}

export function stringField(
  body: Record<string, unknown>,
  key: string,
  options: { max?: number; optional?: boolean } = {},
): string | undefined {
  const value = body[key]
  if (value === undefined && options.optional) return undefined
  if (typeof value !== 'string' || value.length > (options.max ?? 1_000))
    throw new HttpError(400, 'INVALID_BODY', 'errors.invalidBody', { [key]: 'INVALID' })
  return value
}

/** Client label stored on the session, e.g. `desktop/0.1.0`. Never trusted for authorization. */
export function clientLabel(c: Context): string {
  const raw = c.req.header('x-aera-client') ?? 'unknown'
  return raw.replace(/[^\w./ -]/g, '').slice(0, 64) || 'unknown'
}

function proxyContextError(): HttpError {
  return new HttpError(403, 'INVALID_PROXY_CONTEXT', 'errors.forbidden')
}

function verifiedWebContext(
  c: Context<Env>,
  key: Uint8Array,
  now: () => Date,
): { address: string; userAgent: string; deviceId: string } {
  const address = c.req.header('x-aera-web-ip')?.trim()
  const userAgent = c.req.header('x-aera-web-user-agent')?.slice(0, 512)
  const deviceId = c.req.header('x-aera-device-id')?.slice(0, 160)
  const timestamp = c.req.header('x-aera-web-timestamp')?.trim()
  const signature = c.req.header('x-aera-web-signature')?.trim()

  if (!address || address.length > 64 || !userAgent || !deviceId || !timestamp || !signature)
    throw proxyContextError()

  const seconds = Number(timestamp)
  const current = Math.floor(now().getTime() / 1_000)
  if (!Number.isSafeInteger(seconds) || Math.abs(current - seconds) > 120) throw proxyContextError()

  const expected = createHmac('sha256', key)
    .update(`${timestamp}\n${address}\n${userAgent}\n${deviceId}`)
    .digest()
  const supplied = /^[0-9a-f]{64}$/i.test(signature)
    ? Buffer.from(signature, 'hex')
    : Buffer.alloc(0)
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
    throw proxyContextError()

  return { address, userAgent, deviceId }
}

/** Metadata safe to persist with an AERA session. Raw IP addresses are never stored here. */
export function authRequestContext(
  c: Context<Env>,
  hashIdentifier?: (value: string) => string,
  webProxyKey?: Uint8Array,
  now: () => Date = () => new Date(),
): AuthRequestContext {
  const client = clientLabel(c)
  const web =
    client.startsWith('web/') && webProxyKey ? verifiedWebContext(c, webProxyKey, now) : null
  // Production binds the API to loopback behind a trusted reverse proxy which overwrites
  // x-real-ip. Web BFF requests use the separately signed original browser context above.
  const address =
    web?.address ?? (client.startsWith('web/') ? undefined : c.req.header('x-real-ip')?.trim())

  return {
    client,
    deviceId: web?.deviceId ?? c.req.header('x-aera-device-id')?.slice(0, 160),
    userAgent: web?.userAgent ?? c.req.header('user-agent')?.slice(0, 512),
    ipHash: address && hashIdentifier ? hashIdentifier(address) : null,
    requestId: c.get('requestId'),
  }
}
