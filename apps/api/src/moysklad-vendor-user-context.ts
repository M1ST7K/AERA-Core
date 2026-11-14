import { createHmac, randomBytes } from 'node:crypto'
import type { MoyskladVendorConfig } from './moysklad-vendor-auth'

/**
 * Official Vendor API 1.0 context/user exchange. The browser must obtain its
 * one-time token using @moysklad/js-widget-sdk.requestUserContextToken() from
 * an iframe with <uses><user-context/></uses>; no browser accountId or role
 * can authorize a workspace claim.
 *
 * Provider reference:
 * https://github.com/moysklad/node-js-demo-app
 */
export const MOYSKLAD_VENDOR_USER_CONTEXT_URL =
  'https://apps-api.moysklad.ru/api/vendor/1.0/context/user'

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const OPAQUE = /^[A-Za-z0-9._~+\/-]{16,4096}={0,2}$/
const MAX_RESPONSE_BYTES = 16 * 1024

export type MoyskladVerifiedUserContext = Readonly<{
  accountId: string
  userId: string
  userUid: string
  role: 'admin' | 'cashier' | 'worker' | 'individual'
  isAdmin: boolean
}>

export class MoyskladVendorContextError extends Error {
  constructor() {
    super('MOYSKLAD_VENDOR_USER_CONTEXT_UNVERIFIED')
    this.name = 'MoyskladVendorContextError'
  }
}

function fail(): never { throw new MoyskladVendorContextError() }

function obj(value: unknown): Readonly<Record<string, unknown>> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : null
}

/** Short-lived server JWT signed with the Vendor app's protected HS256 secret. */
export function moyskladVendorServiceJwt(
  config: MoyskladVendorConfig,
  at: Date,
): string {
  if (!Number.isFinite(at.getTime()) || config.secretKey.length < 32 ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(config.appUid))
    return fail()
  const iat = Math.floor(at.getTime() / 1000)
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify({
    sub: config.appUid,
    iat,
    exp: iat + 300,
    jti: randomBytes(32).toString('hex'),
  })).toString('base64url')
  const signed = header + '.' + payload
  return signed + '.' + createHmac('sha256', config.secretKey)
    .update(signed).digest('base64url')
}

async function readBoundedBody(response: Response): Promise<unknown> {
  if (response.status !== 200 ||
      !/^application\/json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? ''))
    return fail()
  const declared = response.headers.get('content-length')
  if (declared !== null &&
      (!/^\d{1,6}$/.test(declared) || Number(declared) > MAX_RESPONSE_BYTES))
    return fail()
  if (!response.body) return fail()
  const reader = response.body.getReader()
  const parts: Buffer[] = []
  let total = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      total += value.length
      if (total > MAX_RESPONSE_BYTES) return fail()
      parts.push(Buffer.from(value))
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  try {
    return JSON.parse(Buffer.concat(parts, total).toString('utf8')) as unknown
  } catch {
    return fail()
  }
}

/**
 * STRICT tenant identity: only the official Vendor API may attest accountId
 * and role. "individual", unknown roles and all worker/cashier identities must
 * NEVER mint an owner-claim ticket, even if they have an existing install.
 *
 * No response error includes user-context token, JWT, account name or PII.
 */
export async function exchangeMoyskladVendorUserContext(
  oneTimeToken: string,
  config: MoyskladVendorConfig,
  fetcher: typeof fetch = fetch,
  at = new Date(),
): Promise<MoyskladVerifiedUserContext> {
  if (typeof oneTimeToken !== 'string' || !OPAQUE.test(oneTimeToken) ||
      !Number.isFinite(at.getTime()))
    return fail()
  let raw: unknown
  try {
    const response = await fetcher(MOYSKLAD_VENDOR_USER_CONTEXT_URL, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + moyskladVendorServiceJwt(config, at),
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ token: oneTimeToken }),
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    })
    raw = await readBoundedBody(response)
  } catch {
    return fail()
  }
  const value = obj(raw)
  const accountId = value?.['accountId']
  const userId = value?.['userId']
  const userUid = value?.['userUid']
  const rawRole = value?.['role']
  if (typeof accountId !== 'string' || !UUID.test(accountId) ||
      typeof userId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(userId) ||
      typeof userUid !== 'string' || !/^[A-Za-z0-9._@-]{1,256}$/.test(userUid))
    return fail()
  const role = rawRole === 'admin' || rawRole === 'cashier' ||
    rawRole === 'worker' ? rawRole : 'individual'
  return {
    accountId: accountId.toLowerCase(),
    userId,
    userUid,
    role,
    isAdmin: role === 'admin',
  }
}
