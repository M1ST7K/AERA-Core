import type { AutomationAudit, AutomationService, UnattendedResume } from '@aera/db'

export type AutomationResumeSchedulerOptions = {
  service: AutomationService
  /** Active, non-deleted workspace. Anything else is left untouched. */
  isWorkspaceActive: (workspaceId: string) => Promise<boolean>
  /** Billing or product freeze: waiting runs stay waiting until the workspace is unfrozen. */
  isFrozen?: (workspaceId: string) => Promise<boolean>
  writeAudits: (workspaceId: string, audits: readonly AutomationAudit[]) => Promise<void>
  now?: () => Date
  intervalMs?: number
  workspaceLimit?: number
  runLimit?: number
  /** A skipped (frozen or inactive) workspace is not re-checked for this long. */
  skipMs?: number
  log?: (entry: Record<string, unknown>) => void
}

export type ResumeSweepReport = {
  workspaces: number
  resumed: number
  failed: number
  refused: number
  busy: number
  skipped: number
  errors: number
  durationMs: number
}

const DEFAULTS = { intervalMs: 30_000, workspaceLimit: 50, runLimit: 20, skipMs: 5 * 60_000 }

function defaultLog(entry: Record<string, unknown>) {
  process.stdout.write(`${JSON.stringify(entry)}\n`)
}

function safeMessage(error: unknown) {
  return (error instanceof Error ? error.message : 'unknown error')
    .replace(/[\r\n\0]/g, ' ')
    .slice(0, 300)
}

export function createAutomationResumeSweep(options: AutomationResumeSchedulerOptions) {
  const now = options.now ?? (() => new Date())
  const log = options.log ?? defaultLog
  const skipUntil = new Map<string, number>()

  return async function sweep(): Promise<ResumeSweepReport> {
    const started = now().getTime()
    const report: ResumeSweepReport = {
      workspaces: 0,
      resumed: 0,
      failed: 0,
      refused: 0,
      busy: 0,
      skipped: 0,
      errors: 0,
      durationMs: 0,
    }
    for (const [workspaceId, until] of skipUntil)
      if (until <= started) skipUntil.delete(workspaceId)
    const workspaces = await options.service.dueWorkspaces(
      options.workspaceLimit ?? DEFAULTS.workspaceLimit,
      [...skipUntil.keys()],
    )
    for (const workspaceId of workspaces) {
      report.workspaces += 1
      try {
        const active = await options.isWorkspaceActive(workspaceId)
        const frozen = active && options.isFrozen ? await options.isFrozen(workspaceId) : false
        if (!active || frozen) {
          report.skipped += 1
          skipUntil.set(workspaceId, started + (options.skipMs ?? DEFAULTS.skipMs))
          log({
            event: 'automation.resume.skipped',
            workspaceId,
            reason: active ? 'frozen' : 'inactive',
          })
          continue
        }
        const result: UnattendedResume = await options.service.resumeDueUnattended(
          workspaceId,
          options.runLimit ?? DEFAULTS.runLimit,
        )
        if (result.audits.length > 0) await options.writeAudits(workspaceId, result.audits)
        report.resumed += result.resumed.length
        report.failed += result.failed.length
        report.refused += result.refused.length
        if (result.busy) report.busy += 1
        for (const failure of result.failed)
          log({ event: 'automation.resume.run_failed', workspaceId, ...failure })
      } catch (error) {
        report.errors += 1
        log({ event: 'automation.resume.workspace_error', workspaceId, error: safeMessage(error) })
      }
    }
    report.durationMs = now().getTime() - started
    if (report.workspaces > 0) log({ event: 'automation.resume.sweep', ...report })
    return report
  }
}

/**
 * Autonomous resume of due runs (delays, time windows, interrupted runs). Safe with several API
 * replicas: every run executes under a non-blocking PostgreSQL advisory lock for its workspace,
 * which PostgreSQL releases when the holder's transaction or connection ends.
 */
export function startAutomationResumeScheduler(options: AutomationResumeSchedulerOptions): {
  stop: () => Promise<void>
} {
  const sweep = createAutomationResumeSweep(options)
  const log = options.log ?? defaultLog
  let inFlight: Promise<unknown> | null = null
  let stopped = false
  const tick = () => {
    if (stopped || inFlight) return
    inFlight = sweep()
      .catch((error: unknown) =>
        log({ event: 'automation.resume.sweep_error', error: safeMessage(error) }),
      )
      .finally(() => {
        inFlight = null
      })
  }
  const first = setTimeout(tick, 2_000)
  first.unref()
  const timer = setInterval(tick, options.intervalMs ?? DEFAULTS.intervalMs)
  timer.unref()
  return {
    stop: async () => {
      stopped = true
      clearTimeout(first)
      clearInterval(timer)
      if (inFlight) await inFlight
    },
  }
}
