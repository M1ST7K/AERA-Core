import { PresetError } from './compile'

/** Fixed, officially documented Intercom OAuth and REST regions (no user-supplied hostname). */
const REGIONS = {
  us: { authorizeUrl: 'https://app.intercom.com/oauth', apiOrigin: 'https://api.intercom.io' },
  eu: { authorizeUrl: 'https://app.eu.intercom.com/oauth', apiOrigin: 'https://api.eu.intercom.io' },
  au: { authorizeUrl: 'https://app.au.intercom.com/oauth', apiOrigin: 'https://api.au.intercom.io' },
} as const

export type IntercomRegion = keyof typeof REGIONS

export function intercomApiOrigin(raw: string | undefined): string {
  const region = raw && Object.hasOwn(REGIONS, raw) ? (raw as IntercomRegion) : null
  if (!region) throw new PresetError({ region: 'INVALID_INTERCOM_REGION' })
  return REGIONS[region].apiOrigin
}

export function intercomOAuthAccount(
  values: Readonly<Record<string, string>>,
): { values: Record<string, string>; authorizeUrl: string; tokenUrl: string } | null {
  const region = values['region']
  if (!region || !Object.hasOwn(REGIONS, region)) return null
  return {
    values: { region },
    authorizeUrl: REGIONS[region as IntercomRegion].authorizeUrl,
    tokenUrl: 'https://api.intercom.io/auth/eagle/token',
  }
}

/** Public read-only OAuth: app-side permissions, not a scope query parameter.
 * Code exchange: POST form { code, client_id, client_secret }, no refresh or expiry.
 * GET /me workspace identity also requires the "Read admins" permission.
 */
export const INTERCOM_OAUTH_APPLICATION = {
  id: 'intercom',
  provider: {
    prefix: 'INTERCOM',
    authorizeUrl: REGIONS.us.authorizeUrl,
    tokenUrl: 'https://api.intercom.io/auth/eagle/token',
    tokenRequest: 'form',
    clientAuth: 'body',
    needsPortal: false,
    resolveAccount: intercomOAuthAccount,
  },
} as const
