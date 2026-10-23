import { randomUUID } from 'node:crypto'
import {
  automationTrigger,
  evaluateConditions,
  nextWindowStart,
  validateWorkflowDefinition,
  WORKFLOW_LIMITS,
  WORKFLOW_RETRY_BACKOFF_SECONDS,
  type AutomationEvent,
  type AutomationScalar,
  type WorkflowDefinition,
  type WorkflowRunStatus,
  type WorkflowStep,
  type WorkflowStepStatus,
  type WorkflowValidationIssue,
} from '@aera/domain'

/**
 * The workflow runtime. Events start runs; runs walk the workflow graph one step at a time and
 * every step lands in the run journal. Action implementations register by type, so other modules
 * (sequences, tickets) add their own without touching this file.
 */

export type JsonRecord = Record<string, AutomationScalar>

export type Workflow = {
  id: string
  workspaceId: string
  name: string
  description: string
  enabled: boolean
  version: number
  definition: WorkflowDefinition
  createdBy: string
  updatedBy: string
  createdAt: string
  updatedAt: string
}

export type RunError = { code: string; message: string; retryable: boolean }

export type WorkflowRun = {
  id: string
  workspaceId: string
  workflowId: string
  workflowVersion: number
  /** The definition this run follows; later edits of the workflow do not change it. */
  definition: WorkflowDefinition
  eventId: string
  event: AutomationEvent
  status: WorkflowRunStatus
  currentStepId: string | null
  /** What a `waiting` run waits for. */
  waitingFor: 'start' | 'delay' | 'retry' | null
  wakeAt: string | null
  attempt: number
  error: RunError | null
  startedAt: string
  updatedAt: string
  finishedAt: string | null
}

export type WorkflowRunStep = {
  id: string
  workspaceId: string
  runId: string
  stepId: string
  kind: WorkflowStep['kind']
  actionType: string | null
  status: WorkflowStepStatus
  attempt: number
  input: JsonRecord
  output: JsonRecord
  error: RunError | null
  at: string
}

export interface WorkflowRunStore {
  listEnabledWorkflows(workspaceId: string, triggerType: string): Promise<Workflow[]>
  /** False when this workflow already has a run for this event (idempotent dispatch). */
  createRun(run: WorkflowRun): Promise<boolean>
  saveRun(run: WorkflowRun): Promise<void>
  appendRunStep(step: WorkflowRunStep): Promise<void>
  /** Marks due waiting runs as running and returns them; each run goes to one caller only. */
  claimDueRuns(at: string, limit: number): Promise<WorkflowRun[]>
}

export type ActionContext = {
  workspaceId: string
  subject: { type: string; id: string }
  event: AutomationEvent
  config: Record<string, unknown>
  run: { id: string; workflowId: string; correlationId: string; depth: number }
  attempt: number
  now: Date
}

export class ActionError extends Error {
  constructor(
    readonly code: string,
    readonly retryable: boolean,
    message = code,
  ) {
    super(message)
  }
}

export type ActionHandler = {
  type: string
  /** Subject types this action works on; empty means any subject. */
  subjectTypes: readonly string[]
  /** Problems in `config`; paths are relative to the config object. */
  validate(config: Record<string, unknown>): WorkflowValidationIssue[]
  /** A short human-readable line for previews and the run journal. Never includes secrets. */
  describe(config: Record<string, unknown>): JsonRecord
  execute(context: ActionContext): Promise<JsonRecord>
}

/** Current field values of a subject (e.g. a lead) for branch conditions; null when it is gone. */
export type SubjectReader = (
  workspaceId: string,
  subject: { type: string; id: string },
) => Promise<JsonRecord | null>

export class ActionRegistry {
  private readonly handlers = new Map<string, ActionHandler>()

  register(handler: ActionHandler): this {
    if (this.handlers.has(handler.type)) throw new Error(`Duplicate action ${handler.type}`)
    this.handlers.set(handler.type, handler)
    return this
  }

  get(type: string): ActionHandler | undefined {
    return this.handlers.get(type)
  }

  types(): ReadonlySet<string> {
    return new Set(this.handlers.keys())
  }

  list(): ActionHandler[] {
    return [...this.handlers.values()]
  }
}

/** Structural and per-action validation of a definition. */
export function validateWorkflow(
  definition: WorkflowDefinition,
  registry: ActionRegistry,
): WorkflowValidationIssue[] {
  const issues = validateWorkflowDefinition(definition, registry.types())
  if (issues.length) return issues
  const subjectType = automationTrigger(definition.trigger.type)?.subjectType
  definition.steps.forEach((step, index) => {
    if (step.kind !== 'action') return
    const handler = registry.get(step.action.type)!
    if (handler.subjectTypes.length && subjectType && !handler.subjectTypes.includes(subjectType))
      issues.push({ path: `steps[${index}].action.type`, code: 'WRONG_SUBJECT' })
    for (const issue of handler.validate(step.action.config))
      issues.push({ path: `steps[${index}].action.config.${issue.path}`, code: issue.code })
  })
  return issues
}

export type PreviewStep = {
  stepId: string
  kind: WorkflowStep['kind']
  outcome: 'would_run' | 'would_wait' | 'branch' | 'end'
  detail: JsonRecord
}

export type Preview = {
  matchesTrigger: boolean
  subjectFound: boolean
  steps: PreviewStep[]
}

const MAX_STEPS_PER_PASS = 100

function sanitize(value: Record<string, unknown>): JsonRecord {
  const out: JsonRecord = {}
  for (const [key, item] of Object.entries(value)) {
    if (/secret|token|password|key$/i.test(key)) continue
    if (item === null || ['string', 'number', 'boolean'].includes(typeof item))
      out[key] = item as AutomationScalar
    else if (Array.isArray(item)) out[key] = item.length
  }
  return out
}

function errorOf(error: unknown): RunError {
  if (error instanceof ActionError)
    return { code: error.code, message: error.message.slice(0, 500), retryable: error.retryable }
  return { code: 'ACTION_FAILED', message: 'Unexpected error', retryable: true }
}

export class WorkflowEngine {
  private kicked: ReturnType<typeof setTimeout> | null = null
  private ticking: Promise<number> | null = null

  constructor(
    private readonly store: WorkflowRunStore,
    readonly registry: ActionRegistry,
    private readonly subjects: Record<string, SubjectReader>,
    private readonly now: () => Date = () => new Date(),
    private readonly onError: (error: unknown) => void = () => {},
  ) {}

  /**
   * Starts one run per matching enabled workflow. Runs execute in the background through `tick`,
   * never inside the request that raised the event.
   */
  async dispatch(event: AutomationEvent): Promise<string[]> {
    if ((event.depth ?? 0) >= WORKFLOW_LIMITS.maxDepth) return []
    const workflows = await this.store.listEnabledWorkflows(event.workspaceId, event.type)
    const started: string[] = []
    for (const workflow of workflows) {
      if (event.causedByWorkflowId === workflow.id) continue
      if (!evaluateConditions(workflow.definition.trigger.filters, event.data)) continue
      const at = this.now().toISOString()
      const run: WorkflowRun = {
        id: `wfr_${randomUUID()}`,
        workspaceId: event.workspaceId,
        workflowId: workflow.id,
        workflowVersion: workflow.version,
        definition: workflow.definition,
        eventId: event.id,
        event,
        status: 'waiting',
        currentStepId: workflow.definition.entryStepId,
        waitingFor: 'start',
        wakeAt: at,
        attempt: 1,
        error: null,
        startedAt: at,
        updatedAt: at,
        finishedAt: null,
      }
      if (await this.store.createRun(run)) started.push(run.id)
    }
    if (started.length) this.kick()
    return started
  }

  /** Runs due work soon, outside the caller's request. */
  kick(): void {
    if (this.kicked) return
    this.kicked = setTimeout(() => {
      this.kicked = null
      void this.tick().catch(this.onError)
    }, 0)
    this.kicked.unref?.()
  }

  /** Claims and advances due runs; returns how many were advanced. One pass at a time. */
  tick(limit = 20): Promise<number> {
    this.ticking ??= (async () => {
      try {
        let total = 0
        for (let pass = 0; pass < 10; pass += 1) {
          const runs = await this.store.claimDueRuns(this.now().toISOString(), limit)
          for (const run of runs) {
            try {
              await this.advance(run)
            } catch (error) {
              this.onError(error)
              await this.finish(run, 'failed', {
                code: 'ENGINE_ERROR',
                message: 'Run stopped by an internal error',
                retryable: false,
              })
            }
          }
          total += runs.length
          if (runs.length < limit) break
        }
        return total
      } finally {
        this.ticking = null
      }
    })()
    return this.ticking
  }

  /** Re-runs the failed step of a failed run, as a new attempt. */
  async retry(run: WorkflowRun): Promise<WorkflowRun> {
    if (run.status !== 'failed' || !run.currentStepId) return run
    const at = this.now().toISOString()
    const next: WorkflowRun = {
      ...run,
      status: 'waiting',
      waitingFor: 'retry',
      wakeAt: at,
      attempt: run.attempt + 1,
      error: null,
      updatedAt: at,
      finishedAt: null,
    }
    await this.store.saveRun(next)
    this.kick()
    return next
  }

  async cancel(run: WorkflowRun, code: string, message: string): Promise<WorkflowRun> {
    if (run.status !== 'waiting' && run.status !== 'running') return run
    return this.finish(run, 'cancelled', { code, message, retryable: false })
  }

  /** Dry run: walks the graph against real subject data; executes nothing and writes nothing. */
  async preview(definition: WorkflowDefinition, event: AutomationEvent): Promise<Preview> {
    const matchesTrigger = evaluateConditions(definition.trigger.filters, event.data)
    const data = await this.subjectData(event)
    const steps: PreviewStep[] = []
    const byId = new Map(definition.steps.map((step) => [step.id, step]))
    let current = matchesTrigger ? definition.entryStepId : null
    while (current && steps.length < MAX_STEPS_PER_PASS) {
      const step = byId.get(current)
      if (!step) break
      if (step.kind === 'action') {
        const handler = this.registry.get(step.action.type)
        steps.push({
          stepId: step.id,
          kind: step.kind,
          outcome: 'would_run',
          detail: {
            action: step.action.type,
            ...(handler ? handler.describe(step.action.config) : {}),
          },
        })
        current = step.next
      } else if (step.kind === 'delay') {
        steps.push({
          stepId: step.id,
          kind: step.kind,
          outcome: 'would_wait',
          detail: { seconds: step.delay.seconds, window: Boolean(step.window) },
        })
        current = step.next
      } else {
        const index = step.branches.findIndex((branch) =>
          evaluateConditions(branch.conditions, data ?? event.data),
        )
        steps.push({
          stepId: step.id,
          kind: step.kind,
          outcome: 'branch',
          detail: { branch: index === -1 ? 'otherwise' : index },
        })
        current = index === -1 ? step.otherwise : (step.branches[index]?.next ?? null)
      }
    }
    if (matchesTrigger) steps.push({ stepId: '', kind: 'action', outcome: 'end', detail: {} })
    return { matchesTrigger, subjectFound: data !== null, steps }
  }

  private async subjectData(event: AutomationEvent): Promise<JsonRecord | null> {
    const reader = this.subjects[event.subject.type]
    if (!reader) return event.data
    const current = await reader(event.workspaceId, event.subject)
    // Event-only fields (previousStatus, formId) stay; the subject's current values win.
    return current ? { ...event.data, ...current } : null
  }

  private async record(
    run: WorkflowRun,
    step: WorkflowStep,
    status: WorkflowStepStatus,
    extra: Partial<Pick<WorkflowRunStep, 'input' | 'output' | 'error' | 'attempt'>> = {},
  ) {
    await this.store.appendRunStep({
      id: `wfs_${randomUUID()}`,
      workspaceId: run.workspaceId,
      runId: run.id,
      stepId: step.id,
      kind: step.kind,
      actionType: step.kind === 'action' ? step.action.type : null,
      status,
      attempt: extra.attempt ?? 1,
      input: extra.input ?? {},
      output: extra.output ?? {},
      error: extra.error ?? null,
      at: this.now().toISOString(),
    })
  }

  private async finish(
    run: WorkflowRun,
    status: 'succeeded' | 'failed' | 'cancelled',
    error: RunError | null,
  ) {
    const at = this.now().toISOString()
    const done: WorkflowRun = {
      ...run,
      status,
      waitingFor: null,
      wakeAt: null,
      error,
      updatedAt: at,
      finishedAt: at,
    }
    await this.store.saveRun(done)
    return done
  }

  private async advance(claimed: WorkflowRun): Promise<WorkflowRun> {
    let run: WorkflowRun = { ...claimed, status: 'running' }
    const resumed = run.waitingFor
    run.waitingFor = null
    const byId = new Map(run.definition.steps.map((step) => [step.id, step]))
    const depth = (run.event.depth ?? 0) + 1
    for (let count = 0; count < MAX_STEPS_PER_PASS; count += 1) {
      if (!run.currentStepId) return this.finish(run, 'succeeded', null)
      const step = byId.get(run.currentStepId)
      if (!step)
        return this.finish(run, 'failed', {
          code: 'STEP_MISSING',
          message: 'Step not found',
          retryable: false,
        })
      const data = await this.subjectData(run.event)
      if (data === null) {
        await this.record(run, step, 'skipped', {
          error: { code: 'SUBJECT_GONE', message: 'Record no longer exists', retryable: false },
        })
        return this.finish(run, 'cancelled', {
          code: 'SUBJECT_GONE',
          message: 'Record no longer exists',
          retryable: false,
        })
      }

      if (step.kind === 'delay') {
        if (count === 0 && resumed === 'delay') {
          await this.record(run, step, 'succeeded', { output: { waitedUntil: run.wakeAt } })
          run = { ...run, currentStepId: step.next, wakeAt: null }
          continue
        }
        const now = this.now()
        let wake = new Date(now.getTime() + step.delay.seconds * 1000)
        if (step.window) wake = nextWindowStart(wake, step.window)
        if (wake.getTime() <= now.getTime()) {
          await this.record(run, step, 'succeeded', { output: { waitedUntil: null } })
          run = { ...run, currentStepId: step.next }
          continue
        }
        await this.record(run, step, 'waiting', { output: { wakeAt: wake.toISOString() } })
        run = {
          ...run,
          status: 'waiting',
          waitingFor: 'delay',
          wakeAt: wake.toISOString(),
          updatedAt: now.toISOString(),
        }
        await this.store.saveRun(run)
        return run
      }

      if (step.kind === 'branch') {
        const index = step.branches.findIndex((branch) =>
          evaluateConditions(branch.conditions, data),
        )
        await this.record(run, step, 'succeeded', {
          output: { branch: index === -1 ? 'otherwise' : index },
        })
        run = {
          ...run,
          currentStepId: index === -1 ? step.otherwise : (step.branches[index]?.next ?? null),
        }
        continue
      }

      const handler = this.registry.get(step.action.type)
      const input = sanitize(step.action.config)
      if (!handler) {
        const error = { code: 'UNKNOWN_ACTION', message: step.action.type, retryable: false }
        await this.record(run, step, 'failed', { input, error, attempt: run.attempt })
        return this.finish(run, 'failed', error)
      }
      try {
        const output = await handler.execute({
          workspaceId: run.workspaceId,
          subject: run.event.subject,
          event: run.event,
          config: step.action.config,
          run: {
            id: run.id,
            workflowId: run.workflowId,
            correlationId: run.event.correlationId,
            depth,
          },
          attempt: run.attempt,
          now: this.now(),
        })
        await this.record(run, step, 'succeeded', { input, output, attempt: run.attempt })
        run = { ...run, currentStepId: step.next, attempt: 1 }
      } catch (caught) {
        const error = errorOf(caught)
        await this.record(run, step, 'failed', { input, error, attempt: run.attempt })
        if (error.retryable && run.attempt < WORKFLOW_LIMITS.maxAttempts) {
          const backoff = WORKFLOW_RETRY_BACKOFF_SECONDS[run.attempt - 1] ?? 1800
          const now = this.now()
          run = {
            ...run,
            status: 'waiting',
            waitingFor: 'retry',
            wakeAt: new Date(now.getTime() + backoff * 1000).toISOString(),
            attempt: run.attempt + 1,
            error,
            updatedAt: now.toISOString(),
          }
          await this.store.saveRun(run)
          return run
        }
        return this.finish(run, 'failed', error)
      }
    }
    return this.finish(run, 'failed', {
      code: 'STEP_LIMIT',
      message: 'Too many steps in one pass',
      retryable: false,
    })
  }
}

/** In-memory store for the demo API and tests. */
export class MemoryWorkflowRunStore implements WorkflowRunStore {
  readonly workflows = new Map<string, Workflow>()
  readonly runs = new Map<string, WorkflowRun>()
  readonly steps: WorkflowRunStep[] = []

  async listEnabledWorkflows(workspaceId: string, triggerType: string) {
    return [...this.workflows.values()].filter(
      (workflow) =>
        workflow.workspaceId === workspaceId &&
        workflow.enabled &&
        workflow.definition.trigger.type === triggerType,
    )
  }

  async createRun(run: WorkflowRun) {
    for (const existing of this.runs.values())
      if (existing.workflowId === run.workflowId && existing.eventId === run.eventId) return false
    this.runs.set(run.id, structuredClone(run))
    return true
  }

  async saveRun(run: WorkflowRun) {
    this.runs.set(run.id, structuredClone(run))
  }

  async appendRunStep(step: WorkflowRunStep) {
    this.steps.push(structuredClone(step))
  }

  async claimDueRuns(at: string, limit: number) {
    const due = [...this.runs.values()]
      .filter((run) => run.status === 'waiting' && run.wakeAt !== null && run.wakeAt <= at)
      .sort((a, b) => (a.wakeAt ?? '').localeCompare(b.wakeAt ?? ''))
      .slice(0, limit)
    for (const run of due) this.runs.set(run.id, { ...run, status: 'running', updatedAt: at })
    return due.map((run) => structuredClone(run))
  }
}

export function startWorkflowScheduler(engine: WorkflowEngine, intervalMs = 15_000): () => void {
  const timer = setInterval(() => engine.kick(), intervalMs)
  timer.unref()
  return () => clearInterval(timer)
}
