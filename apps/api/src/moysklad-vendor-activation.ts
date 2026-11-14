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
    return response.status === 200 || response.status === 204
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
