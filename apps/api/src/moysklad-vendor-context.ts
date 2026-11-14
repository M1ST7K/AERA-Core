import { createHmac, randomBytes } from 'node:crypto'
import type { MoyskladVendorConfig } from './moysklad-vendor-auth'

/**
 * MoySklad's authoritative iframe user-context exchange.
 * Reference implementation: moysklad/node-js-demo-app/src/lib/integrations/vendor-api.ts.
 * The one-time SDK token is never logged, persisted or echoed to AERA clients.
 *
 * A genuine admin context proves that the user is authorised on the specific
 * MoySklad account where the application was installed. It does not, by itself,
 * prove that the user owns an AERA workspace.
 */
export const MOYSKLAD_VENDOR_USER_CONTEXT_URL =
  'https://apps-api.moysklad.ru/api/vendor/1.0/context/user'

export type MoyskladVendorAdminContext = Readonly<{
  accountId: string
  userUid: string
  role: 'admin'
}>

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
// The official Widget SDK token is explicitly opaque; do not guess a base64url
// alphabet or minimum random-byte encoding. A genuine token is validated by
// the fixed-host vendor exchange below, not by a locally invented regex.
export const isMoyskladSdkToken = (value: unknown): value is string =>
  typeof value === 'string' && value.length >= 16 && value.length <= 4096 &&
  !/[^\x21-\x7e]/.test(value)
const MAX_RESPONSE_BYTES = 16 * 1024

export class MoyskladVendorContextError extends Error {
  constructor() {
    super('MOYSKLAD_VENDOR_CONTEXT_UNVERIFIED')
    this.name = 'MoyskladVendorContextError'
  }
}

function fail(): never { throw new MoyskladVendorContextError() }
function obj(value: unknown): Readonly<Record<string, unknown>> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>> : null
}

/** Provider service JWT, NOT the incoming signed install JWT. */
export function moyskladVendorServiceJwt(
  config: MoyskladVendorConfig,
  now = new Date(),
): string {
  if (!Number.isFinite(now.getTime())) return fail()
  const sec = Math.floor(now.getTime() / 1000)
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify({
    sub: config.appUid, iat: sec, exp: sec + 300, jti: randomBytes(32).toString('hex'),
  })).toString('base64url')
  const message = header + '.' + payload
  return message + '.' + createHmac('sha256', config.secretKey)
    .update(message).digest('base64url')
}

export async function moyskladAdminFromUserContext(
  oneTimeSdkToken: string,
  config: MoyskladVendorConfig,
  fetcher: typeof fetch = fetch,
  now = new Date(),
): Promise<MoyskladVendorAdminContext> {
  if (!isMoyskladSdkToken(oneTimeSdkToken)) return fail()
  let response: Response
  try {
    response = await fetcher(MOYSKLAD_VENDOR_USER_CONTEXT_URL, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + moyskladVendorServiceJwt(config, now),
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ token: oneTimeSdkToken }),
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(8_000),
    })
  } catch { return fail() }
  if (response.status !== 200 ||
      !/^application\/json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? ''))
    return fail()
  const declared = response.headers.get('content-length')
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > MAX_RESPONSE_BYTES))
    return fail()
  if (!response.body) return fail()
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let length = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > MAX_RESPONSE_BYTES) return fail()
      chunks.push(Buffer.from(value))
    }
  } catch { return fail() }
  finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  let body: Readonly<Record<string, unknown>> | null
  try {
    body = obj(JSON.parse(Buffer.concat(chunks, length).toString('utf8')) as unknown)
  } catch { return fail() }
  if (!body || !UUID.test(String(body['accountId'])) || body['role'] !== 'admin' ||
      typeof body['userUid'] !== 'string' || body['userUid'].length < 1 ||
      body['userUid'].length > 256) return fail()
  return {
    accountId: (body['accountId'] as string).toLowerCase(),
    userUid: body['userUid'] as string,
    role: 'admin',
  }
}
