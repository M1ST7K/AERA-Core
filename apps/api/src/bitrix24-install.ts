import { timingSafeEqual } from 'node:crypto'

/**
 * The REST-only Bitrix24 vendor install callback is NOT an OAuth browser callback.
 * https://apidocs.bitrix24.ru/settings/app-installation/mass-market-apps/installation-callback.html
 *
 * Installation and system-user grants arrive separately. Never create a source or
 * bind a workspace from event.auth.member_id alone. The API must persist verified
 * provider grants in its encrypted store and require an owner-initiated claim.
 */
const PORTAL =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.bitrix24\.(?:ru|by|kz|ua|com|de|es|eu|fr|it|pl|uk|in|jp|cn|vn|id|mx|co|com\.br|com\.tr)$/
const MEMBER = /^[A-Za-z0-9_-]{8,128}$/
const TOKEN = /^[\x21-\x7e]{8,8192}$/
const APPLICATION_TOKEN = /^[\x21-\x7e]{8,512}$/

export type BitrixInstallEvent = 'ONAPPINSTALL' | 'ONAPPUSERREADY'
export type BitrixInstallGrant = Readonly<{
  event: BitrixInstallEvent
  portal: string
  memberId: string
  applicationToken: string
  /** Installer token is optional for system-user callbacks once application_token is trusted. */
  installerAccessToken: string | null
  kind: 'installer' | 'system'
  /** No new grant means no credential update; Bitrix may send a token-less event. */
  accessToken: string | null
  refreshToken: string | null
  expiresIn: number | null
  scope: readonly string[]
}>

export class BitrixInstallError extends Error {
  constructor(
    readonly code:
      'BITRIX_INSTALL_INVALID' | 'BITRIX_INSTALL_UNVERIFIED' | 'BITRIX_INSTALL_TOKEN_MISMATCH',
  ) {
    super(code)
    this.name = 'BitrixInstallError'
  }
}

function object(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}
function invalid(): never {
  throw new BitrixInstallError('BITRIX_INSTALL_INVALID')
}

function normalizeHost(v: unknown): string {
  if (typeof v !== 'string' || !PORTAL.test(v) || v !== v.toLowerCase()) return invalid()
  return v
}

/**
 * Bitrix REST-only callbacks arrive as application/x-www-form-urlencoded:
 * auth[member_id]=...&auth[application_token]=...&data[access_token]=...
 * Never pass raw URLSearchParams or untrusted nested structures into a store.
 * Caller must enforce a 32 KiB HTTP body limit before constructing this form.
 */
export function parseBitrixInstallForm(
  form: URLSearchParams,
  expectedPortal: string,
): BitrixInstallGrant {
  if ([...form.keys()].length > 80) return invalid()
  const auth: Record<string, string> = Object.create(null) as Record<string, string>
  const data: Record<string, string> = Object.create(null) as Record<string, string>
  const permitted = new Set([
    'auth[domain]',
    'auth[member_id]',
    'auth[application_token]',
    'auth[access_token]',
    'auth[refresh_token]',
    'auth[expires_in]',
    'auth[scope]',
    'data[access_token]',
    'data[refresh_token]',
    'data[expires_in]',
    'data[scope]',
    'data[member_id]',
    'data[client_endpoint]',
  ])
  let event: string | null = null
  const seen = new Set<string>()
  for (const [key, value] of form) {
    if (key === 'event') {
      if (event !== null || value.length > 64) return invalid()
      event = value
      continue
    }
    if (!permitted.has(key)) continue
    if (seen.has(key) || value.length > 8192) return invalid()
    seen.add(key)
    const match = /^(auth|data)\[([a-z_]+)\]$/.exec(key)
    if (!match) return invalid()
    const name = match[2]!
    if (match[1] === 'auth') auth[name] = value
    else data[name] = value
  }
  return parseBitrixInstallEvent({ event, auth, data }, expectedPortal)
}

/** Parsed only after HTTP request size limit and provider URL path allowlist. */
export function parseBitrixInstallEvent(raw: unknown, expectedPortal: string): BitrixInstallGrant {
  const value = object(raw)
  const event = value?.['event']
  const auth = object(value?.['auth'])
  const data = object(value?.['data'])
  if (event !== 'ONAPPINSTALL' && event !== 'ONAPPUSERREADY') return invalid()
  const portal = normalizeHost(auth?.['domain'])
  if (portal !== normalizeHost(expectedPortal)) return invalid()
  const memberId = auth?.['member_id']
  const applicationToken = auth?.['application_token']
  const installerAccessToken = auth?.['access_token']
  if (
    typeof memberId !== 'string' ||
    !MEMBER.test(memberId) ||
    typeof applicationToken !== 'string' ||
    !APPLICATION_TOKEN.test(applicationToken) ||
    (installerAccessToken !== undefined &&
      (typeof installerAccessToken !== 'string' || !TOKEN.test(installerAccessToken)))
  )
    return invalid()
  // ONAPPUSERREADY: system-user tokens are in data; auth contains installer grant.
  const source = event === 'ONAPPUSERREADY' ? data : auth
  const accessToken = source?.['access_token']
  const refreshToken = source?.['refresh_token']
  const expiresRaw = source?.['expires_in']
  const scopes = source?.['scope']
  const hasAny =
    accessToken !== undefined ||
    refreshToken !== undefined ||
    expiresRaw !== undefined ||
    scopes !== undefined
  // Official REST-only install callbacks can carry no grant. Do not clear or
  // replace existing encrypted credentials just because a provider omitted them.
  let normalizedAccess: string | null = null
  let normalizedRefresh: string | null = null
  let normalizedExpiry: number | null = null
  let scope: string[] = []
  if (hasAny) {
    const expiresIn =
      typeof expiresRaw === 'string' && /^[1-9]\d{1,5}$/.test(expiresRaw)
        ? Number(expiresRaw)
        : expiresRaw
    if (
      typeof accessToken !== 'string' ||
      !TOKEN.test(accessToken) ||
      typeof refreshToken !== 'string' ||
      !TOKEN.test(refreshToken) ||
      !Number.isSafeInteger(expiresIn) ||
      (expiresIn as number) < 60 ||
      (expiresIn as number) > 172800 ||
      typeof scopes !== 'string' ||
      scopes.length > 1024
    )
      return invalid()
    scope = scopes
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean)
    if (!scope.length || !scope.every((x) => /^[a-z0-9_.-]{1,64}$/.test(x))) return invalid()
    normalizedAccess = accessToken
    normalizedRefresh = refreshToken
    normalizedExpiry = expiresIn as number
  }
  // ONAPPUSERREADY names the actual system-user tenant separately. The app may
  // not claim a different customer when auth.member_id and data.member_id differ.
  if (event === 'ONAPPUSERREADY') {
    if (data?.['member_id'] !== memberId || data?.['client_endpoint'] !== `https://${portal}/rest/`)
      return invalid()
  }
  return {
    event,
    portal,
    memberId,
    applicationToken,
    installerAccessToken: typeof installerAccessToken === 'string' ? installerAccessToken : null,
    kind: event === 'ONAPPUSERREADY' ? 'system' : 'installer',
    accessToken: normalizedAccess,
    refreshToken: normalizedRefresh,
    expiresIn: normalizedExpiry,
    scope,
  }
}

export type BitrixInstallProof = Readonly<{
  portal: string
  memberId: string
  applicationToken: string
  installerAccessToken: string | null
}>

export type BitrixInstallVerifier = (request: Request) => Promise<Response>

function sameSecret(a: string, b: string): boolean {
  const first = Buffer.from(a)
  const second = Buffer.from(b)
  return first.length === second.length && timingSafeEqual(first, second)
}

/** app.info may be chunked; Content-Length alone is not a response size limit. */
async function readBoundedAppInfo(response: Response): Promise<unknown> {
  const maxBytes = 32_768
  const size = response.headers.get('content-length')
  if (size !== null && (!/^\d+$/.test(size) || Number(size) > maxBytes))
    throw new Error('BITRIX_INSTALL_RESPONSE_INVALID')
  if (!response.body) throw new Error('BITRIX_INSTALL_RESPONSE_INVALID')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) throw new Error('BITRIX_INSTALL_RESPONSE_INVALID')
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown
}

/**
 * Official installation attestation:
 * https://apidocs.bitrix24.ru/settings/app-installation/mass-market-apps/installation-callback.html
 * Existing application_token equality is sufficient; a missing or CHANGED token
 * (e.g. reinstall/update) requires the auth-server app.info attestation.
 * The auth-server response binds BOTH expected client_id and event member_id.
 * NEVER call an auth/client_endpoint supplied by the callback.
 *
 * The caller must derive expectedClientId from its own protected server config and
 * atomically store (memberId, applicationToken, grants) after successful attestation.
 * A successful app.info does not authorize any AERA workspace by itself.
 */
export async function attestBitrixInstall(
  input: BitrixInstallProof,
  expectedClientId: string,
  savedApplicationToken: string | null,
  verifier: BitrixInstallVerifier = fetch,
): Promise<void> {
  normalizeHost(input.portal)
  if (
    !MEMBER.test(input.memberId) ||
    !APPLICATION_TOKEN.test(input.applicationToken) ||
    (input.installerAccessToken !== null && !TOKEN.test(input.installerAccessToken)) ||
    !/^[A-Za-z0-9._-]{4,256}$/.test(expectedClientId)
  )
    return invalid()
  if (savedApplicationToken !== null && sameSecret(input.applicationToken, savedApplicationToken))
    return
  if (!input.installerAccessToken) throw new BitrixInstallError('BITRIX_INSTALL_UNVERIFIED')

  let verified = false
  try {
    const response = await verifier(
      new Request('https://oauth.bitrix24.tech/rest/app.info', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: new URLSearchParams({ auth: input.installerAccessToken }).toString(),
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
      }),
    )
    if (response.status === 200) {
      const raw = await readBoundedAppInfo(response)
      // The OAuth-server app.info has a DIFFERENT shape from the portal
      // REST method: {result:{client_id,install:{installed,member_id}}}.
      // Verify the app AND the member; otherwise a valid token for another
      // portal could attest this callback. Never use a callback-supplied host.
      const result = object(object(raw)?.['result'])
      const install = object(result?.['install'])
      verified =
        result?.['client_id'] === expectedClientId &&
        install?.['installed'] === true &&
        install?.['member_id'] === input.memberId
    }
  } catch {
    // No exception payload, tokens or app identifiers in logs.
  }
  if (!verified) throw new BitrixInstallError('BITRIX_INSTALL_UNVERIFIED')
}
