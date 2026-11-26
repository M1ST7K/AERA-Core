import { quickDeviceHash } from './quick-device'
import type { AuthError, AuthSessionContext } from '@aera/auth'
import { type AuthErrorCode } from '@aera/auth'
import type { Context } from 'hono'

/**
 * Set only by Ask's in-process loopback call (`app.request(url, init, env)`) when the person
 * confirmed a pending action. Never read from a header or body, so no client can claim it.
 */
export type AskOriginBinding = { proposalId: string; actorId: string }

export type Env = {
  Variables: { requestId: string; userId: string }
  Bindings: { askOrigin?: AskOriginBinding }
}

/** The confirmed Ask proposal behind this request, when it is the same person's. */
export function askOriginOf(c: { env: unknown }, userId: string): AskOriginBinding | null {
  const binding = (c.env as { askOrigin?: unknown } | undefined)?.askOrigin as
    AskOriginBinding | undefined
  return binding && binding.actorId === userId && typeof binding.proposalId === 'string'
    ? binding
    : null
}

export type HttpStatus = 400 | 401 | 403 | 404 | 409 | 410 | 413 | 422 | 423 | 429 | 500 | 502 | 503

export class HttpError extends Error {
  constructor(
    readonly status: HttpStatus,
    readonly code: string,
    readonly messageKey: string,
    /** Field-level problems, e.g. `{ baseUrl: 'EGRESS_BLOCKED' }`. Never contains secrets. */
    readonly fields?: Record<string, string>,
    /** Machine permission the caller lacked. It does not grant access. */
    readonly requiredPermission?: string,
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
  EMAIL_NOT_VERIFIED: 403,
  INVALID_VERIFICATION_TOKEN: 400,
  PASSWORD_RESET_INVALID: 400,
  EMAIL_DELIVERY_FAILED: 502,
  UNAUTHENTICATED: 401,
  ACCESS_TOKEN_EXPIRED: 401,
  SESSION_EXPIRED: 401,
  SESSION_REVOKED: 401,
  SESSION_NOT_FOUND: 404,
  REFRESH_TOKEN_REUSED: 401,
  REFRESH_CONFLICT: 401,
  REGISTRATION_CLOSED: 403,
  ACCOUNT_DISABLED: 401,
  TWO_FACTOR_REQUIRED: 401,
  INVALID_TWO_FACTOR_CODE: 401,
  PIN_SETUP_REQUIRED: 423,
  PIN_LOCKED: 423,
  PIN_REAUTH_REQUIRED: 423,
}

export function httpErrorFromAuth(error: AuthError): HttpError {
  // A public registration response must not reveal whether an address already exists.
  if (error.code === 'EMAIL_TAKEN')
    return new HttpError(400, 'REGISTRATION_FAILED', 'errors.auth.REGISTRATION_FAILED')
  // Session ids are private opaque identifiers; use the generic message so another account can
  // never learn whether the requested id exists through wording or localization differences.
  if (error.code === 'SESSION_NOT_FOUND')
    return new HttpError(404, 'SESSION_NOT_FOUND', 'errors.notFound')
  // A reset token is secret input; the response deliberately gives no extra token-state detail.
  if (error.code === 'PASSWORD_RESET_INVALID')
    return new HttpError(400, 'PASSWORD_RESET_INVALID', 'errors.invalidBody')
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

/**
 * Safe display metadata captured when a session is created. It is never used for authorization;
 * the opaque session/token remains the sole security credential. Device ids are server-generated
 * except an opaque digest of the verified website BFF's persistent random device cookie.
 */
export function clientLabel(c: Context): AuthSessionContext {
  const rawClient = c.req.header('x-aera-client') ?? 'unknown'
  const client = rawClient.replace(/[^\w./ -]/g, '').slice(0, 64) || 'unknown'
  const userAgent = [...(c.req.header('user-agent') ?? '')]
    .filter((character) => {
      const code = character.charCodeAt(0)
      return code >= 32 && code !== 127
    })
    .join('')
    .trim()
    .slice(0, 512)
  const deviceId =
    client === 'website' ? quickDeviceHash(c.req.header('x-aera-device-proof')) : null
  return { client, ...(userAgent ? { userAgent } : {}), ...(deviceId ? { deviceId } : {}) }
}
