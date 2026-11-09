import type { NativeRecordsStore } from '@aera/db'
import type { TenantStore } from '@aera/ingestion'
import { reconcilePendingNativeImports } from './work-routes'

/**
 * Recover native CRM projections after a crash between Work commit and CRM ACK.
 * The outbox and the native idempotency keys are persisted; the interval is only
 * a wake-up mechanism, never the source of truth.
 */
export function startNativeImportProjectionScheduler(
  store: TenantStore,
  records: NativeRecordsStore,
  isActorActive: (actorId: string) => Promise<boolean>,
  now: () => Date = () => new Date(),
  intervalMs = 60_000,
  canProcess?: (workspaceId: string) => Promise<boolean>,
): { stop: () => Promise<void> } {
  let closed = false
  let inFlight: Promise<void> | null = null
  const sweep = () => {
    if (closed || inFlight) return
    inFlight = reconcilePendingNativeImports(store, records, now, 20, canProcess, isActorActive)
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
