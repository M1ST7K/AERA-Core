import type { AuthError } from '@aera/auth'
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
  INVALID_PHONE: 400,
  WEAK_PASSWORD: 400,
  INVALID_DISPLAY_NAME: 400,
  EMAIL_NOT_VERIFIED: 403,
  VERIFICATION_REQUIRED: 403,
  INVALID_VERIFICATION_TOKEN: 400,
  INVALID_PHONE_CODE: 400,
  EMAIL_DELIVERY_FAILED: 502,
  PHONE_DELIVERY_FAILED: 502,
  PHONE_VERIFICATION_UNAVAILABLE: 503,
  UNAUTHENTICATED: 401,
  ACCESS_TOKEN_EXPIRED: 401,
  SESSION_EXPIRED: 401,
  SESSION_REVOKED: 401,
  REFRESH_TOKEN_REUSED: 401,
  REFRESH_CONFLICT: 401,
  REGISTRATION_CLOSED: 403,
  ACCOUNT_DISABLED: 401,
}

export function httpErrorFromAuth(error: AuthError): HttpError {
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
