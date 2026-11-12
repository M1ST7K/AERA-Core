/**
 * Trust boundary for REST-only Bitrix24 application install callbacks.
 * The public callback is NOT proof of an installation: the supplied tokens,
 * domain and member_id are attacker-controlled until app.info confirms them
 * against the fixed Bitrix24 OAuth authorization server.
 *
 * https://apidocs.bitrix24.ru/settings/app-installation/mass-market-apps/installation-callback.html
 */

export type BitrixInstallEvent = 'ONAPPINSTALL' | 'ONAPPUSERREADY'
export type BitrixInstallGrant = Readonly<{
  accessToken: string
  refreshToken: string
  expiresIn: number
}>
export type BitrixInstallNotification = Readonly<{
  event: BitrixInstallEvent
  memberId: string
  applicationToken: string
  domain: string
  installerAccessToken: string
  grant: BitrixInstallGrant | null
}>

const MEMBER_ID = /^[a-z0-9]{32}$/i
const APPLICATION_TOKEN = /^[A-Za-z0-9_-]{16,256}$/
const TOKEN = /^[\x21-\x7e]{1,4096}$/
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.bitrix24\.(?:ru|com|by|kz|ua|eu|de|pl|fr|it|es|br|tr|cn|in|jp)$/i

function object(value: unknown): Readonly<Record<string, unknown>> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>> : null
}

function invalid(): never {
  // Never echo a provider-supplied body, token, domain, or caller identity.
  throw new Error('BITRIX_INSTALL_UNTRUSTED')
}

/** Enforces event shape, but DOES NOT claim the callback is authentic. */
export function parseBitrixInstallNotification(payload: unknown): BitrixInstallNotification {
  const root = object(payload)
  const event = root?.['event']
  if (event !== 'ONAPPINSTALL' && event !== 'ONAPPUSERREADY') return invalid()
  const auth = object(root?.['auth'])
  const data = object(root?.['data'])
  const memberId = auth?.['member_id']
  const applicationToken = auth?.['application_token']
  const domain = auth?.['domain']
  const installerAccessToken = auth?.['access_token']
  if (typeof memberId !== 'string' || !MEMBER_ID.test(memberId) ||
      typeof applicationToken !== 'string' || !APPLICATION_TOKEN.test(applicationToken) ||
      typeof domain !== 'string' || !DOMAIN.test(domain) ||
      typeof installerAccessToken !== 'string' || !TOKEN.test(installerAccessToken))
    return invalid()

  // ONAPPINSTALL: installer tokens in auth. ONAPPUSERREADY: system-user tokens in data.
  // Treat absent token pairs as no-op, never overwrite previously encrypted grants.
  const source = event === 'ONAPPINSTALL' ? auth : data
  const access = source?.['access_token']
  const refresh = source?.['refresh_token']
  const expiry = source?.['expires_in']
  const hasAny = access !== undefined || refresh !== undefined || expiry !== undefined
  let grant: BitrixInstallGrant | null = null
  if (hasAny) {
    if (typeof access !== 'string' || !TOKEN.test(access) ||
        typeof refresh !== 'string' || !TOKEN.test(refresh) ||
        (typeof expiry !== 'number' && typeof expiry !== 'string') ||
        !/^[0-9]{1,8}$/.test(String(expiry)) ||
        Number(expiry) < 1 || Number(expiry) > 86_400)
      return invalid()
    grant = { accessToken: access, refreshToken: refresh, expiresIn: Number(expiry) }
  }

  return { event, memberId: memberId.toLowerCase(), applicationToken, domain: domain.toLowerCase(),
    installerAccessToken, grant }
}

/** Only accept an app.info response fetched at https://oauth.bitrix24.tech/rest/ by trusted backend. */
export function verifyBitrixInstallAppInfo(
  event: BitrixInstallNotification,
  expectedClientId: string,
  trustedAppInfo: unknown,
): void {
  const result = object(object(trustedAppInfo)?.['result'])
  const install = object(result?.['install'])
  const issuedClientId = result?.['client_id']
  const issuedMemberId = install?.['member_id']
  if (!expectedClientId || typeof issuedClientId !== 'string' ||
      issuedClientId !== expectedClientId ||
      install?.['installed'] !== true ||
      typeof issuedMemberId !== 'string' ||
      issuedMemberId.toLowerCase() !== event.memberId) return invalid()
}

/**
 * Only an explicit, owner-authorized tenant claim may associate a verified member with an AERA
 * workspace. OAuth install notifications NEVER contain an authoritative AERA workspace ID.
 * Installation and system-user grants must be stored separately by (member_id, event).
 */
export function bitrixGrantSlot(event: BitrixInstallNotification): string {
  return event.memberId + ':' + event.event
}
