import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * Vendor API authentication only. This module intentionally does not accept or store the
 * customer's JSON API access_token; that token belongs to the separate, encrypted
 * installation/tenant lifecycle store.
 *
 * Official contract: https://dev.moysklad.ru/doc/api/vendor/1.0/
 */
export interface MoyskladVendorConfig {
  appId: string
  appUid: string
  secretKey: string
}

export type VendorConfigEnv = Readonly<Record<string, string | undefined>>

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const APP_UID = /^[a-z0-9][a-z0-9_-]*\.[a-z0-9][a-z0-9_-]*$/i
const MAX_JWT_LENGTH = 8192
const MAX_JWT_LIFETIME_SECONDS = 300
const MAX_FUTURE_IAT_SKEW_SECONDS = 60

export function loadMoyskladVendorConfig(env: VendorConfigEnv): MoyskladVendorConfig | undefined {
  const appId = env['AERA_MOYSKLAD_VENDOR_APP_ID']?.trim()
  const appUid = env['AERA_MOYSKLAD_VENDOR_APP_UID']?.trim()
  const secretKey = env['AERA_MOYSKLAD_VENDOR_SECRET_KEY']
  if (!appId && !appUid && !secretKey) return undefined
  if (!appId || !UUID.test(appId))
    throw new Error('AERA_MOYSKLAD_VENDOR_APP_ID must be a UUID')
  if (!appUid || !APP_UID.test(appUid))
    throw new Error('AERA_MOYSKLAD_VENDOR_APP_UID is invalid')
  // Never include the raw secret in exceptions or diagnostic output.
  if (!secretKey || secretKey.length < 32 || secretKey.length > 512 || /[\r\n\0]/.test(secretKey))
    throw new Error('AERA_MOYSKLAD_VENDOR_SECRET_KEY is missing or invalid')
  return { appId: appId.toLowerCase(), appUid, secretKey }
}

/**
 * Must be backed by an atomic, durable uniqueness constraint in PostgreSQL for every
 * production instance. An in-memory Set is unsafe across API workers and restarts.
 * Retain each JTI at least through validUntil (Unix seconds).
 */
export interface MoyskladVendorReplayStore {
  consumeUniqueJti(jti: string, validUntil: number): Promise<boolean>
}

export class MoyskladVendorAuthError extends Error {
  constructor(readonly code: 'INVALID_VENDOR_JWT' | 'VENDOR_JWT_REPLAY') {
    super(code)
    this.name = 'MoyskladVendorAuthError'
  }
}

type JwtJson = Record<string, unknown>

function invalid(): never {
  throw new MoyskladVendorAuthError('INVALID_VENDOR_JWT')
}

function jwtJson(segment: string): JwtJson {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) return invalid()
  const bytes = Buffer.from(segment, 'base64url')
  if (bytes.toString('base64url') !== segment || bytes.length > 4096) return invalid()
  let obj: unknown
  try {
    obj = JSON.parse(bytes.toString('utf8'))
  } catch {
    return invalid()
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return invalid()
  return obj as JwtJson
}

function unixSeconds(now: Date): number {
  return Math.floor(now.getTime() / 1000)
}

/**
 * Verify a one-time signed request from MoySklad before parsing provider payloads
 * or making any changes to an installation.
 */
export async function verifyMoyskladVendorJwt(
  authorization: string | undefined,
  config: MoyskladVendorConfig,
  replay: MoyskladVendorReplayStore,
  now = new Date(),
): Promise<{ jti: string; issuedAt: number; expiresAt: number }> {
  if (!authorization || authorization.length > MAX_JWT_LENGTH ||
      !/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(authorization))
    return invalid()

  const token = authorization.slice(7)
  const parts = token.split('.')
  if (parts.length !== 3) return invalid()
  const [head, body, signature] = parts as [string, string, string]
  const header = jwtJson(head)
  if (header['alg'] !== 'HS256' || header['typ'] !== 'JWT') return invalid()

  const actual = Buffer.from(signature, 'base64url')
  if (actual.toString('base64url') !== signature) return invalid()
  const expected = createHmac('sha256', config.secretKey).update(head + '.' + body).digest()
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return invalid()

  const payload = jwtJson(body)
  const iat = payload['iat']
  const exp = payload['exp']
  const jti = payload['jti']
  if (typeof iat !== 'number' || !Number.isSafeInteger(iat) ||
      (exp !== undefined && (typeof exp !== 'number' || !Number.isSafeInteger(exp))) ||
      typeof jti !== 'string' || !/^[A-Za-z0-9_\-]{1,128}$/.test(jti))
    return invalid()

  const issuedAt = iat as number
  const expiresAt = Math.min(exp === undefined ? issuedAt + MAX_JWT_LIFETIME_SECONDS : exp as number,
    issuedAt + MAX_JWT_LIFETIME_SECONDS)
  const nowSeconds = unixSeconds(now)
  if (issuedAt > nowSeconds + MAX_FUTURE_IAT_SKEW_SECONDS ||
      expiresAt <= nowSeconds || expiresAt <= issuedAt)
    return invalid()

  if (!await replay.consumeUniqueJti(jti as string, expiresAt + MAX_FUTURE_IAT_SKEW_SECONDS))
    throw new MoyskladVendorAuthError('VENDOR_JWT_REPLAY')

  return { jti: jti as string, issuedAt, expiresAt }
}

export function isExpectedMoyskladAppId(candidate: string, config: MoyskladVendorConfig): boolean {
  return UUID.test(candidate) && candidate.toLowerCase() === config.appId
}
