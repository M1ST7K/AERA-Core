/**
 * Bounded read-only probe following a Wazzup Label consent.
 * It does NOT claim tenant identity or prove import completeness. A connection may only be
 * activated after independent provider-account binding and a durable first sync.
 * https://wazzup24.com/help/api/channels/
 * https://wazzup24.com/help/api/contacts/
 */

export const WAZZUP_LABEL_CHANNELS_URL = 'https://tech.wazzup24.com/v2/channels'
export const WAZZUP_LABEL_CONTACTS_URL = 'https://tech.wazzup24.com/v2/contacts?offset=0&limit=1'

type ReadRequest = Readonly<{ url: string; headers: Readonly<Record<string, string>> }>
export type WazzupReadTransport = (request: ReadRequest) => Promise<Readonly<{
  status: number
  body: unknown
}>>

export type WazzupReadProbe = Readonly<{
  channelsSeen: number
  contactsSampled: number
  /** A successful read is never proof that a grant belongs to an expected tenant. */
  accountIdentityVerified: false
  /** False until durable import with provider provenance is accepted. */
  initialSyncVerified: false
}>

const SAFE_BEARER = /^[\x21-\x7e]{1,4096}$/

function failure(code: 'WAZZUP_AUTH_REJECTED' | 'WAZZUP_SCOPE_DENIED' |
  'WAZZUP_READ_FAILED' | 'WAZZUP_RESPONSE_INVALID'): never {
  throw new Error(code)
}
function record(value: unknown): Readonly<Record<string, unknown>> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>> : null
}

async function fetchRecords(
  transport: WazzupReadTransport,
  url: string,
  token: string,
): Promise<readonly unknown[]> {
  let response: Readonly<{ status: number; body: unknown }>
  try {
    response = await transport({
      url,
      headers: { authorization: 'Bearer ' + token, accept: 'application/json' },
    })
  } catch {
    return failure('WAZZUP_READ_FAILED')
  }
  if (response.status === 401) return failure('WAZZUP_AUTH_REJECTED')
  if (response.status === 403) return failure('WAZZUP_SCOPE_DENIED')
  if (response.status !== 200) return failure('WAZZUP_READ_FAILED')
  const data = record(response.body)?.['data']
  if (!Array.isArray(data) || data.length > 1000) return failure('WAZZUP_RESPONSE_INVALID')
  return data
}

export async function wazzupLabelReadOnlyProbe(
  accessToken: string,
  transport: WazzupReadTransport,
): Promise<WazzupReadProbe> {
  if (!SAFE_BEARER.test(accessToken)) return failure('WAZZUP_AUTH_REJECTED')
  // Use only fixed vendor hosts. Never follow provider/body-controlled pagination URLs.
  const channels = await fetchRecords(transport, WAZZUP_LABEL_CHANNELS_URL, accessToken)
  const contacts = await fetchRecords(transport, WAZZUP_LABEL_CONTACTS_URL, accessToken)
  if (contacts.length > 1 ||
      channels.some((v) => typeof record(v)?.['channel_id'] !== 'string') ||
      contacts.some((v) => typeof record(v)?.['id'] !== 'string'))
    return failure('WAZZUP_RESPONSE_INVALID')
  return {
    channelsSeen: channels.length,
    contactsSampled: contacts.length,
    accountIdentityVerified: false,
    initialSyncVerified: false,
  }
}
