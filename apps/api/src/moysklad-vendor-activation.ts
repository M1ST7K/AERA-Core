import type { DrizzleMoyskladVendorStore } from '@aera/db'
import {
  moyskladVendorServiceJwt,
} from './moysklad-vendor-context'
import type { MoyskladVendorConfig } from './moysklad-vendor-auth'

export const MOYSKLAD_VENDOR_STATUS_ORIGIN = 'https://apps-api.moysklad.ru'
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

/** Official Vendor API status endpoint; the target and service JWT never come from user input. */
export async function notifyMoyskladVendorActivated(
  config: MoyskladVendorConfig,
  appId: string,
  accountId: string,
  fetcher: typeof fetch = fetch,
  now = new Date(),
): Promise<boolean> {
  if (appId !== config.appId || !UUID.test(appId) || !UUID.test(accountId))
    return false
  try {
    const response = await fetcher(
      `${MOYSKLAD_VENDOR_STATUS_ORIGIN}/api/vendor/1.0/apps/${appId}/${accountId}/status`,
      {
        method: 'PUT',
        headers: {
          authorization: 'Bearer ' + moyskladVendorServiceJwt(config, now),
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ status: 'Activated' }),
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(8_000),
      },
    )
    if (response.status === 204) return true
    if (response.status !== 200 ||
        !/^application\\/json(?:\\s*;|\\s*$)/i.test(response.headers.get('content-type') ?? ''))
      return false
    // The official Vendor API response is {status:'Activated'}. HTTP 200
    // with SettingsRequired is NOT an activation acknowledgment.
    const lengthHeader = response.headers.get('content-length')
    if (lengthHeader !== null && (!/^\\d+$/.test(lengthHeader) || Number(lengthHeader) > 2_048))
      return false
    if (!response.body) return false
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > 2_048) return false
        chunks.push(value)
      }
    } finally {
      await reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    const payload: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    return payload !== null && typeof payload === 'object' &&
      !Array.isArray(payload) && 'status' in payload &&
      payload.status === 'Activated'
  } catch {
    // Only a stable boolean goes to the scheduler: never log signed service JWTs.
    return false
  }
}

/**
 * API-only reconciler. Existing durable initial sync runs in the worker, but its
 * job result is read in PostgreSQL; the worker must never have the Vendor secret.
 * A failed provider request remains pending and retries after 60 seconds.
 */
export function startMoyskladVendorActivation(
  store: DrizzleMoyskladVendorStore,
  config: MoyskladVendorConfig,
): () => void {
  let stopped = false
  let inFlight = false
  const tick = async () => {
    if (stopped || inFlight) return
    inFlight = true
    try {
      await store.acknowledgeSyncedActivations(config.appId,
        (appId, accountId) => notifyMoyskladVendorActivated(config, appId, accountId))
    } catch {
      console.warn('[moysklad-vendor] activation acknowledgment unavailable; retry scheduled')
    } finally {
      inFlight = false
    }
  }
  const interval = setInterval(() => { void tick() }, 30_000)
  interval.unref()
  void tick()
  return () => { stopped = true; clearInterval(interval) }
}
