/**
 * Identity boundary after Wazzup Label OAuth (NOT a login route).
 *
 * A client Bearer GET /v2/channels returns channel_id, while the partner's
 * separate Basic GET /v2/accounts?expand=channels returns each 8-digit
 * account id and channels[].id. Exact channel overlap can identify the
 * end-customer account only when the partner listing is exhaustive.
 *
 * Official contracts:
 * https://wazzup24.com/help/api/channels/
 * https://wazzup24.com/help/api/accounts/
 *
 * Empty channels, a partial list, ambiguous accounts, or malformed provider
 * data NEVER authorize a connection. Do not infer tenant identity from name,
 * phone, browser input, or OAuth client_id. The owner must separately bind
 * this verified provider account to exactly one AERA workspace in Postgres.
 */
const CHANNEL = /^[a-zA-Z0-9_-]{10,128}$/
const ACCOUNT = /^[1-9][0-9]{7}$/
const MAX_CLIENT_CHANNELS = 500
const MAX_PARTNER_ACCOUNTS = 5000

function item(value: unknown): Readonly<Record<string, unknown>> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : null
}

export class WazzupAccountIdentityError extends Error {
  constructor(readonly code:
    'WAZZUP_ACCOUNT_UNVERIFIED' | 'WAZZUP_ACCOUNT_AMBIGUOUS' | 'WAZZUP_ACCOUNT_DATA_INVALID') {
    super(code)
    this.name = 'WazzupAccountIdentityError'
  }
}

export function resolveWazzupAccountFromChannels(
  clientChannelResponse: unknown,
  partnerAccountsResponse: unknown,
  /** Server-verified exhaustion of all partner pages; never supplied by browser. */
  completePartnerScan: boolean,
): string {
  const fail = (code: WazzupAccountIdentityError['code']): never => {
    throw new WazzupAccountIdentityError(code)
  }
  if (completePartnerScan !== true) return fail('WAZZUP_ACCOUNT_UNVERIFIED')

  const client = item(clientChannelResponse)?.['data']
  const partners = item(partnerAccountsResponse)?.['data']
  if (!Array.isArray(client) || !Array.isArray(partners) ||
      client.length > MAX_CLIENT_CHANNELS || partners.length > MAX_PARTNER_ACCOUNTS)
    return fail('WAZZUP_ACCOUNT_DATA_INVALID')
  // A newly registered Wazzup account may have zero channels. OAuth alone does
  // not bind it to a specific partner-owned customer account.
  if (client.length === 0) return fail('WAZZUP_ACCOUNT_UNVERIFIED')

  const clientIds = new Set<string>()
  for (const raw of client) {
    const channel = item(raw)
    const id = channel?.['channel_id']
    if (typeof id !== 'string' || !CHANNEL.test(id) || clientIds.has(id))
      return fail('WAZZUP_ACCOUNT_DATA_INVALID')
    clientIds.add(id)
  }

  const partnerIds = new Set<string>()
  const accountByChannel = new Map<string, string>()
  for (const raw of partners) {
    const partner = item(raw)
    const accountId = partner?.['id']
    const channels = partner?.['channels']
    if (!Number.isSafeInteger(accountId) ||
        !ACCOUNT.test(String(accountId)) || partnerIds.has(String(accountId)) ||
        !Array.isArray(channels) || channels.length > MAX_CLIENT_CHANNELS)
      return fail('WAZZUP_ACCOUNT_DATA_INVALID')
    const id = String(accountId)
    partnerIds.add(id)
    const accountChannels = new Set<string>()
    for (const entry of channels) {
      const channel = item(entry)
      const channelId = channel?.['id']
      if (typeof channelId !== 'string' ||
          !CHANNEL.test(channelId) || accountChannels.has(channelId))
        return fail('WAZZUP_ACCOUNT_DATA_INVALID')
      accountChannels.add(channelId)
      const other = accountByChannel.get(channelId)
      if (other && other !== id) return fail('WAZZUP_ACCOUNT_AMBIGUOUS')
      accountByChannel.set(channelId, id)
    }
  }

  let ownerAccountId: string | null = null
  for (const channelId of clientIds) {
    const id = accountByChannel.get(channelId)
    if (!id) return fail('WAZZUP_ACCOUNT_UNVERIFIED')
    if (ownerAccountId && ownerAccountId !== id)
      return fail('WAZZUP_ACCOUNT_AMBIGUOUS')
    ownerAccountId = id
  }
  if (!ownerAccountId) return fail('WAZZUP_ACCOUNT_UNVERIFIED')
  return ownerAccountId
}
