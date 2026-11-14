import type { MoyskladVendorConfig } from './moysklad-vendor-auth'

/**
 * A provider-signed install grants a Vendor token scoped to a single account.
 * The owner-claim route independently verifies the app identity and performs
 * a real first data GET, but activation still waits for durable initial sync.
 *
 * Official: GET /context/application for Vendor tokens (NOT /context/employee).
 * https://dev.moysklad.ru/doc/api/remap/1.2/
 */
export const MOYSKLAD_VENDOR_APP_PROOF_URL =
  'https://api.moysklad.ru/api/remap/1.2/context/application'
export const MOYSKLAD_VENDOR_FIRST_ORDER_URL =
  'https://api.moysklad.ru/api/remap/1.2/entity/customerorder?limit=1'

const TOKEN = /^[\x21-\x7e]{1,4096}$/
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const MAX_RESPONSE_BYTES = 64 * 1024

export class MoyskladVendorReadError extends Error {
  constructor() {
    super('MOYSKLAD_VENDOR_FIRST_READ_FAILED')
    this.name = 'MoyskladVendorReadError'
  }
}
function fail(): never { throw new MoyskladVendorReadError() }
function obj(value: unknown): Readonly<Record<string, unknown>> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>> : null
}
async function readJson(response: Response): Promise<unknown> {
  if (response.status !== 200 ||
      !/^application\/json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? ''))
    return fail()
  const size = response.headers.get('content-length')
  if (size && (!/^\d+$/.test(size) || Number(size) > MAX_RESPONSE_BYTES))
    return fail()
  if (!response.body) return fail()
  const reader = response.body.getReader()
  let total = 0
  const chunks: Buffer[] = []
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_RESPONSE_BYTES) return fail()
      chunks.push(Buffer.from(value))
    }
  } catch { return fail() }
  finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  try { return JSON.parse(Buffer.concat(chunks, total).toString('utf8')) as unknown }
  catch { return fail() }
}

export async function probeMoyskladVendorRead(
  accessToken: string,
  accountId: string,
  config: MoyskladVendorConfig,
  fetcher: typeof fetch = fetch,
): Promise<Readonly<{ applicationId: string; rowsSampled: number; initialSyncCompleted: false }>> {
  if (!TOKEN.test(accessToken) || !UUID.test(accountId)) return fail()
  const get = async (url: string) => {
    // Every URL is a hard-coded exact official MoySklad endpoint. Never use
    // iframe input, provider metadata.href or a redirect as a fetch target.
    let response: Response
    try {
      response = await fetcher(url, {
        method: 'GET',
        headers: {
          authorization: 'Bearer ' + accessToken,
          accept: 'application/json;charset=utf-8',
        },
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      })
      return await readJson(response)
    } catch { return fail() }
  }
  const app = obj(await get(MOYSKLAD_VENDOR_APP_PROOF_URL))
  const uid = app?.['appUid']
  const appInstanceId = app?.['id']
  const meta = obj(app?.['meta'])
  if (typeof uid !== 'string' ||
      !(uid === config.appUid || uid.startsWith(config.appUid + '@')) ||
      !UUID.test(String(appInstanceId)) || meta?.['type'] !== 'application')
    return fail()
  const orders = obj(await get(MOYSKLAD_VENDOR_FIRST_ORDER_URL))
  const rows = orders?.['rows']
  const ordersMeta = obj(orders?.['meta'])
  if (!Array.isArray(rows) || rows.length > 1 ||
      typeof ordersMeta?.['size'] !== 'number' ||
      !Number.isSafeInteger(ordersMeta['size']) || (ordersMeta['size'] as number) < 0)
    return fail()
  for (const row of rows) {
    const order = obj(row)
    if (!order || !UUID.test(String(order['id'])) ||
        typeof order['accountId'] !== 'string' ||
        order['accountId'].toLowerCase() !== accountId.toLowerCase())
      return fail()
  }
  return {
    applicationId: appInstanceId as string,
    rowsSampled: rows.length,
    initialSyncCompleted: false,
  }
}
