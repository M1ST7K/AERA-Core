import type { NativeRecordsStore } from '@aera/db'
import type { TenantStore } from '@aera/ingestion'
import { reconcilePendingNativeImports, type NativeImportReplayGuards } from './work-routes'

/**
 * Recover native CRM projections after a crash between Work commit and CRM ACK.
 * The outbox and the native idempotency keys are persisted; the interval is only
 * a wake-up mechanism, never the source of truth.
 */
export function startNativeImportProjectionScheduler(
  store: TenantStore,
  records: NativeRecordsStore,
  guards: NativeImportReplayGuards,
  now: () => Date = () => new Date(),
  intervalMs = 60_000,
): { stop: () => Promise<void> } {
  let closed = false
  let inFlight: Promise<void> | null = null
  const sweep = () => {
    if (closed || inFlight) return
    inFlight = reconcilePendingNativeImports(store, records, now, guards, 20)
      .then(() => undefined)
      .catch((error: unknown) => {
        console.error('[work-import] outbox sweep failed',
          error instanceof Error ? error.name : 'unknown')
      })
      .finally(() => {
        inFlight = null
      })
  }
  const initial = setTimeout(sweep, 5_000)
  initial.unref()
  const interval = setInterval(sweep, intervalMs)
  interval.unref()
  return {
    stop: async () => {
      closed = true
      clearTimeout(initial)
      clearInterval(interval)
      if (inFlight) await inFlight
    },
  }
}
