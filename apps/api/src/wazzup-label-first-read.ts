/**
 * Wazzup LABEL first-read capability probe, not provider account introspection.
 *
 * Vendor engineer (2026-11-13) confirms /v2/accounts and the /v2/channels
 * management API belong to White Label, NOT Label. The official contacts API
 * documents OAuth-issued customer Bearer tokens for GET /v2/contacts.
 *
 * Reading a contact (or an empty list) verifies only that this one bearer is
 * accepted for this read. It does NOT prove the provider account ID or a
 * completed data import, and must never by itself mark AERA Connected.
 *
 * https://wazzup24.com/help/api/contacts/
 */
export const WAZZUP_LABEL_CONTACTS_URL = 'https://tech.wazzup24.com/v2/contacts?offset=0&limit=1'

type ReadRequest = Readonly<{
  url: typeof WAZZUP_LABEL_CONTACTS_URL
  headers: Readonly<Record<string, string>>
}>
export type WazzupReadTransport = (
  request: ReadRequest,
) => Promise<Readonly<{ status: number; body: unknown }>>

export type WazzupReadProbe = Readonly<{
  /** Number of returned contact records, never names, phones, or chat IDs. */
  contactsSampled: number
  /** A valid OAuth exchange does not expose an independently attested account ID. */
  accountIdentityVerified: false
  /** A bounded probe is not durable initial import. */
  initialSyncVerified: false
}>

const SAFE_BEARER = /^[\x21-\x7e]{1,4096}$/

type ProbeError =
  'WAZZUP_AUTH_REJECTED' | 'WAZZUP_SCOPE_DENIED' | 'WAZZUP_READ_FAILED' | 'WAZZUP_RESPONSE_INVALID'

function fail(code: ProbeError): never {
  // Never forward vendor body/PII/tokens to public errors.
  throw new Error(code)
}

function record(value: unknown): Readonly<Record<string, unknown>> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null
}

export async function wazzupLabelReadOnlyProbe(
  accessToken: string,
  transport: WazzupReadTransport,
): Promise<WazzupReadProbe> {
  if (!SAFE_BEARER.test(accessToken)) fail('WAZZUP_AUTH_REJECTED')

  let response: Readonly<{ status: number; body: unknown }>
  try {
    response = await transport({
      // No callback/body-controlled URL or redirect.
      url: WAZZUP_LABEL_CONTACTS_URL,
      headers: { authorization: 'Bearer ' + accessToken, accept: 'application/json' },
    })
  } catch {
    return fail('WAZZUP_READ_FAILED')
  }
  if (response.status === 401) return fail('WAZZUP_AUTH_REJECTED')
  if (response.status === 403) return fail('WAZZUP_SCOPE_DENIED')
  if (response.status !== 200) return fail('WAZZUP_READ_FAILED')

  const data = record(response.body)?.['data']
  if (
    !Array.isArray(data) ||
    data.length > 1 ||
    data.some((item) => {
      const contact = record(item)
      return (
        !contact ||
        typeof contact['id'] !== 'string' ||
        contact['id'].length === 0 ||
        contact['id'].length > 256
      )
    })
  )
    return fail('WAZZUP_RESPONSE_INVALID')

  return {
    contactsSampled: data.length,
    accountIdentityVerified: false,
    initialSyncVerified: false,
  }
}
