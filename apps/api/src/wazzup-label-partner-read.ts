import { resolveWazzupAccountFromChannels } from './wazzup-label-account-identity'
import { WAZZUP_LABEL_CHANNELS_URL } from './wazzup-label-first-read'
import type { WazzupLabelConfig } from './wazzup-label-oauth'

/**
 * Independent customer-account proof for the Wazzup Label grant.
 * Bearer channels are compared with an EXHAUSTIVE partner Basic account scan.
 * No channel => no trusted account id. A future provider-supported account-id
 * introspection must be explicitly verified before that case can be unlocked.
 *
 * https://wazzup24.com/help/api/accounts/
 * https://wazzup24.com/help/api/channels/
 */
const PARTNER_ACCOUNTS = 'https://tech.wazzup24.com/v2/accounts'
const PAGE = 50
const MAX_ACCOUNTS = 5000
const MAX_BYTES = 256 * 1024
const MAX_REQUESTS = MAX_ACCOUNTS / PAGE + 2
const TOKEN = /^[\x21-\x7e]{1,4096}$/
const EMAIL = /^[^\s@:]{1,128}@[^\s@:]{1,128}$/

export type WazzupIdentityHttp = (url: string, init: RequestInit) => Promise<Response>

export class WazzupIdentityHttpError extends Error {
  constructor() {
    super('WAZZUP_LABEL_IDENTITY_UNVERIFIED')
    this.name = 'WazzupIdentityHttpError'
  }
}

async function jsonPage(
  url: string,
  authorization: string,
  transport: WazzupIdentityHttp,
): Promise<unknown> {
  const response = await transport(url, {
    method: 'GET',
    headers: { authorization, accept: 'application/json' },
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(10_000),
  })
  if (response.status !== 200) throw new Error('BAD_STATUS')
  if (!/^application\/json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? ''))
    throw new Error('BAD_TYPE')
  const size = response.headers.get('content-length')
  if (size !== null && (!/^\d+$/.test(size) || Number(size) > MAX_BYTES))
    throw new Error('TOO_LARGE')
  if (!response.body) throw new Error('EMPTY_RESPONSE')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_BYTES) throw new Error('TOO_LARGE')
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  return JSON.parse(
    Buffer.concat(
      chunks.map((value) => Buffer.from(value)),
      bytes,
    ).toString('utf8'),
  ) as unknown
}

function dataArray(body: unknown): unknown[] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('BAD_RESPONSE')
  const data = (body as Record<string, unknown>)['data']
  if (!Array.isArray(data)) throw new Error('BAD_RESPONSE')
  return data
}

/**
 * Never use a browser-supplied account id, webhook id, phone number or channel name
 * to bind a customer workspace. The account returned here is still ONLY an identity
 * candidate: a DB transaction must atomically claim it for exactly one workspace.
 */
export async function wazzupLabelIdentifyAccount(
  config: WazzupLabelConfig,
  customerAccessToken: string,
  transport: WazzupIdentityHttp = fetch,
): Promise<string> {
  if (
    !TOKEN.test(customerAccessToken) ||
    !EMAIL.test(config.partnerEmail) ||
    !config.partnerPassword ||
    config.partnerPassword.length > 512 ||
    /[\r\n\0]/.test(config.partnerPassword)
  )
    throw new WazzupIdentityHttpError()

  const basic =
    'Basic ' + Buffer.from(config.partnerEmail + ':' + config.partnerPassword).toString('base64')
  try {
    const customerChannels = await jsonPage(
      WAZZUP_LABEL_CHANNELS_URL,
      'Bearer ' + customerAccessToken,
      transport,
    )
    const accounts: unknown[] = []
    let complete = false
    for (let page = 0; page < MAX_REQUESTS; page += 1) {
      const offset = page * PAGE
      const url = new URL(PARTNER_ACCOUNTS)
      url.searchParams.set('expand', 'channels')
      url.searchParams.set('limit', String(PAGE))
      url.searchParams.set('offset', String(offset))
      const records = dataArray(await jsonPage(url.toString(), basic, transport))
      if (records.length > PAGE || accounts.length + records.length > MAX_ACCOUNTS)
        throw new Error('ACCOUNT_LIMIT')
      accounts.push(...records)
      if (records.length < PAGE) {
        complete = true
        break
      }
    }
    // Do not accept a page count or end offset from a provider response as proof
    // that an account scan is complete: only a short final page verifies the end.
    return resolveWazzupAccountFromChannels(customerChannels, { data: accounts }, complete)
  } catch {
    // An error response might contain account identities or customer tokens.
    // Callers receive only the stable code, never a raw response or URL.
    throw new WazzupIdentityHttpError()
  }
}
