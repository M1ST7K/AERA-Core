import { createHash } from 'node:crypto'
import type { AutomationRepository, OutboxRow, RunRow, StepRow } from '@aera/db'
import { findAction } from '@aera/domain'

export type AutomationEmailTransport = (input: {
  workspaceId: string
  to: string
  subject: string
  text: string
}) => Promise<{ acceptanceId: string }>

export type AutomationEmailAudit = (input: {
  workspaceId: string
  outboxId: string
  at: string
  status: 'succeeded' | 'failed'
  code?: string
  acceptanceId?: string
}) => Promise<void>

export type AutomationEmailDeliveryOptions = {
  repository: AutomationRepository
  listWorkspaceIds: () => Promise<string[]>
  mail: AutomationEmailTransport
  audit?: AutomationEmailAudit
  now?: () => Date
  intervalMs?: number
  deliveryLeaseMs?: number
}

const BATCH = 100
const DEFAULT_DELIVERY_LEASE_MS = 5 * 60_000

const bodyHash = (payload: string) => createHash('sha256').update(payload).digest('hex')

function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return 'provider rejected delivery'
  return error.message.replace(/[\r\n\0]/g, ' ').slice(0, 500) || 'provider rejected delivery'
}

function leaseExpired(row: OutboxRow, at: string, leaseMs: number): boolean {
  const updated = Date.parse(row.updatedAt)
  const now = Date.parse(at)
  return Number.isFinite(updated) && Number.isFinite(now) && now - updated >= leaseMs
}

function queuedSubject(row: OutboxRow): string | null {
  if (bodyHash(row.payload) !== row.bodyHash) return null
  try {
    const value: unknown = JSON.parse(row.payload)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const record = value as Record<string, unknown>
    if (record['delivered'] !== false || typeof record['subject'] !== 'string') return null
    return record['subject']
  } catch {
    return null
  }
}

async function recordAudit(
  audit: AutomationEmailAudit | undefined,
  input: Parameters<AutomationEmailAudit>[0],
): Promise<void> {
  if (!audit) return
  try {
    await audit(input)
  } catch (error) {
    console.error(
      '[automation-email] audit write failed:',
      error instanceof Error ? error.message : 'unknown error',
    )
  }
}

async function claimPending(
  repo: AutomationRepository,
  workspaceId: string,
  outboxId: string,
  at: string,
): Promise<OutboxRow | null> {
  return repo.lock(workspaceId, async () => {
    const row = await repo.getOutbox(workspaceId, outboxId)
    if (!row || row.kind !== 'email' || row.status !== 'pending') return null
    const claimed = { ...row, status: 'retrying' as const, updatedAt: at }
    await repo.updateOutbox(claimed)
    return claimed
  })
}

async function failDelivery(
  repo: AutomationRepository,
  row: OutboxRow,
  run: RunRow | null,
  step: StepRow | null,
  code: string,
  error: string,
  at: string,
  audit?: AutomationEmailAudit,
): Promise<void> {
  let recorded = false
  await repo.lock(row.workspaceId, async () => {
    const current = await repo.getOutbox(row.workspaceId, row.id)
    if (!current || current.status !== 'retrying') return
    await repo.updateOutbox({
      ...current,
      status: 'failed',
      attempts: [
        ...current.attempts,
        { at, outcome: 'failed', statusCode: null, error: `${code}: ${error}`.slice(0, 600) },
      ],
      updatedAt: at,
    })
    if (step) {
      await repo.updateStep({
        ...step,
        status: 'failed',
        failureReason: code,
        finishedAt: at,
      })
    }
    if (run) {
      await repo.updateRun({
        ...run,
        status: 'failed',
        failureReason: code,
        finishedAt: at,
      })
    }
    recorded = true
  })
  if (recorded) {
    await recordAudit(audit, {
      workspaceId: row.workspaceId,
      outboxId: row.id,
      at,
      status: 'failed',
      code,
    })
  }
}

async function contextOf(repo: AutomationRepository, row: OutboxRow) {
  const run = row.runId ? await repo.getRun(row.workspaceId, row.runId) : null
  const step =
    run && row.stepId
      ? ((await repo.listSteps(run.id)).find((item) => item.id === row.stepId) ?? null)
      : null
  return { run, step }
}

async function acceptDelivery(
  repo: AutomationRepository,
  row: OutboxRow,
  step: StepRow,
  input: { to: string; subject: string; text: string },
  acceptanceId: string,
  at: string,
  audit?: AutomationEmailAudit,
): Promise<void> {
  let recorded = false
  await repo.lock(row.workspaceId, async () => {
    const current = await repo.getOutbox(row.workspaceId, row.id)
    if (!current || current.status !== 'retrying') return
    const payload = JSON.stringify({
      to: input.to,
      subject: input.subject,
      body: input.text,
      delivered: true,
      acceptanceId,
    })
    await repo.updateOutbox({
      ...current,
      status: 'succeeded',
      target: input.to,
      bodyHash: bodyHash(payload),
      payload,
      attempts: [
        ...current.attempts,
        {
          at,
          outcome: `accepted:${acceptanceId}`.slice(0, 300),
          statusCode: null,
          error: null,
        },
      ],
      updatedAt: at,
    })
    await repo.updateStep({
      ...step,
      status: 'succeeded',
      failureReason: null,
      finishedAt: at,
    })
    recorded = true
  })
  if (recorded) {
    await recordAudit(audit, {
      workspaceId: row.workspaceId,
      outboxId: row.id,
      at,
      status: 'succeeded',
      acceptanceId,
    })
  }
}

async function deliverOne(
  options: AutomationEmailDeliveryOptions,
  row: OutboxRow,
  at: string,
): Promise<void> {
  const repo = options.repository
  const { run, step } = await contextOf(repo, row)
  if (!run || !step) {
    await failDelivery(
      repo,
      row,
      run,
      step,
      'AUTOMATION_DELIVERY_CONTEXT_MISSING',
      'run or step is unavailable',
      at,
      options.audit,
    )
    return
  }
  const queued = queuedSubject(row)
  if (queued === null) {
    await failDelivery(
      repo,
      row,
      run,
      step,
      'AUTOMATION_EMAIL_OUTBOX_INTEGRITY',
      'queued email payload is invalid',
      at,
      options.audit,
    )
    return
  }
  const workflow = await repo.getWorkflow(row.workspaceId, run.workflowId)
  const action = workflow ? findAction(workflow.definition, step.actionId) : null
  if (!workflow || !action || action.type !== 'send_email') {
    await failDelivery(
      repo,
      row,
      run,
      step,
      'AUTOMATION_EMAIL_ACTION_MISSING',
      'email action is unavailable',
      at,
      options.audit,
    )
    return
  }
  if (workflow.updatedAt > row.createdAt || action.subject !== queued) {
    await failDelivery(
      repo,
      row,
      run,
      step,
      'AUTOMATION_EMAIL_ACTION_CHANGED',
      'workflow changed after the email was queued; manual retry required',
      at,
      options.audit,
    )
    return
  }
  const body = (action as { body?: unknown }).body
  if (typeof body !== 'string' || !body.trim()) {
    await failDelivery(
      repo,
      row,
      run,
      step,
      'AUTOMATION_EMAIL_BODY_MISSING',
      'email body is unavailable',
      at,
      options.audit,
    )
    return
  }
  if (run.subjectType !== 'lead') {
    await failDelivery(
      repo,
      row,
      run,
      step,
      'AUTOMATION_EMAIL_RECIPIENT_MISSING',
      'workflow subject is not a lead',
      at,
      options.audit,
    )
    return
  }
  const lead = await repo.getLead(row.workspaceId, run.subjectId)
  const to = lead?.email?.trim() ?? ''
  if (!to) {
    await failDelivery(
      repo,
      row,
      run,
      step,
      'AUTOMATION_EMAIL_RECIPIENT_MISSING',
      'lead email is unavailable',
      at,
      options.audit,
    )
    return
  }

  try {
    const accepted = await options.mail({
      workspaceId: row.workspaceId,
      to,
      subject: action.subject,
      text: body,
    })
    if (!accepted.acceptanceId.trim()) throw new Error('provider returned no acceptance id')
    await acceptDelivery(
      repo,
      row,
      step,
      { to, subject: action.subject, text: body },
      accepted.acceptanceId,
      at,
      options.audit,
    )
  } catch (error) {
    await failDelivery(
      repo,
      row,
      run,
      step,
      'AUTOMATION_EMAIL_PROVIDER_REJECTED',
      errorMessage(error),
      at,
      options.audit,
    )
  }
}

async function failUncertainDelivery(
  options: AutomationEmailDeliveryOptions,
  row: OutboxRow,
  at: string,
): Promise<void> {
  const { run, step } = await contextOf(options.repository, row)
  await failDelivery(
    options.repository,
    row,
    run,
    step,
    'AUTOMATION_EMAIL_DELIVERY_UNCERTAIN',
    'provider outcome is unknown after an interrupted delivery; manual retry required',
    at,
    options.audit,
  )
}

export async function runAutomationEmailSweep(
  options: AutomationEmailDeliveryOptions,
  at = (options.now ?? (() => new Date()))(),
): Promise<void> {
  const atIso = at.toISOString()
  const deliveryLeaseMs = options.deliveryLeaseMs ?? DEFAULT_DELIVERY_LEASE_MS
  for (const workspaceId of await options.listWorkspaceIds()) {
    const settings = await options.repository.readSettings(workspaceId)
    if (!settings?.enabled) continue
    let offset = 0
    let total = 0
    do {
      const page = await options.repository.listOutbox(workspaceId, {
        limit: BATCH,
        offset,
        direction: 'asc',
      })
      total = page.total
      for (const candidate of page.items) {
        if (candidate.kind !== 'email') continue
        if (candidate.status === 'retrying') {
          if (leaseExpired(candidate, atIso, deliveryLeaseMs)) {
            await failUncertainDelivery(options, candidate, atIso)
          }
          continue
        }
        if (candidate.status !== 'pending') continue
        const row = await claimPending(options.repository, workspaceId, candidate.id, atIso)
        if (row) await deliverOne(options, row, atIso)
      }
      offset += page.items.length
    } while (offset < total && offset > 0)
  }
}

export function startAutomationEmailScheduler(
  options: AutomationEmailDeliveryOptions,
): () => void {
  let running = false
  const sweep = async () => {
    if (running) return
    running = true
    try {
      await runAutomationEmailSweep(options)
    } catch (error) {
      console.error(
        '[automation-email] sweep failed:',
        error instanceof Error ? error.message : 'unknown error',
      )
    } finally {
      running = false
    }
  }
  const first = setTimeout(() => void sweep(), 1_000)
  first.unref()
  const timer = setInterval(() => void sweep(), options.intervalMs ?? 15_000)
  timer.unref()
  return () => {
    clearTimeout(first)
    clearInterval(timer)
  }
}
